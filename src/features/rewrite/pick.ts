/** Cherry-pick 与 Revert：按仓库分组逐个执行，冲突解决并提交后继续剩余的提交。 */
import { rpc, toRpcError } from '@/api/client';
import type { CommitDetails, Hash, HistoryResult, Root, SequenceProgress } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { notify, notifyError } from '@/state/notifications';
import { currentProject, getRepo } from '@/state/project';
import { getSettings } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { showUntrackedConflict } from '../branches/smartOperation';
import { openCommitIn } from '../sync/common';
import { abortOperation } from './abort';
import { asConflicts, clearOp, compact, exclusive, inRepo, opKey, OP_ZH, opOfState, pendingMessage, reportRestore, resolveConflicts, short, showFiles, stateOf, viewSaved } from './common';
import { awaitCommit, forgetPick } from './pickQueue';
import { showFailure } from './rewriteCheck';

type Kind = 'cherry-pick' | 'revert';
type Result = HistoryResult & Partial<SequenceProgress>;
type Commits = { root: Root; hash: Hash }[];

/** 一次操作在一个仓库内的累计进度；重试与继续之间共用。 */
interface Session {
  project: string;
  kind: Kind;
  root: Root;
  subjects: Map<Hash, string>;
  /** 之前各轮已完成的（后端只记录本轮）。 */
  applied: Hash[];
  skipped: Hash[];
  /** 由菜单继续，此前的提交不在本次会话中。 */
  resumed?: boolean;
  /** 本仓库完成后继续后面的仓库。 */
  then?: () => Promise<void>;
}

const cap = (k: Kind) => (k === 'cherry-pick' ? 'Cherry-pick' : 'Revert');
const doneWord = (k: Kind) => (k === 'cherry-pick' ? tr('applied', '应用') : tr('reverted', '还原'));

/** 日志按新 → 旧给出选中的提交，拣选须反过来；已是旧 → 新时保持原样。 */
export function oldestFirst<T extends { commitTime: number }>(list: readonly T[]): T[] {
  return list.length > 1 && list[0].commitTime < list[list.length - 1].commitTime ? [...list] : [...list].reverse();
}

const lines = (s: Session, hashes: readonly Hash[]) => hashes.map((h) => `${short(h)} ${s.subjects.get(h) ?? ''}`.trim()).join('\n');

function progress(s: Session, r: Result) {
  return { applied: [...new Set([...s.applied, ...(r.applied ?? [])])], skipped: [...new Set([...s.skipped, ...(r.skipped ?? [])])] };
}

function notifyDone(s: Session, applied: Hash[], skipped: Hash[]) {
  const { kind } = s;
  const zh = OP_ZH[kind];
  const list = skipped.map(short).join(', ');
  const skippedText = tr(`${list} ${skipped.length === 1 ? 'was' : 'were'} skipped, because all changes have already been ${doneWord(kind)}.`, `已跳过 ${list}，因为所有更改都已${doneWord(kind)}。`);
  if (!applied.length)
    notify({ type: 'warning', title: tr(`Nothing to ${kind}`, `没有可${zh}的内容`), content: tr(`All changes from ${list} have already been ${doneWord(kind)}`, `${list} 中的所有更改都已${doneWord(kind)}`) });
  else if (skipped.length) {
    const word = kind === 'cherry-pick' ? 'Applied' : 'Reverted';
    const total = applied.length + skipped.length;
    notify({ title: tr(`${word} ${applied.length} ${applied.length === 1 ? 'commit' : 'commits'} from ${total}`, `已${doneWord(kind)} ${total} 个提交中的 ${applied.length} 个`), content: `${lines(s, applied)}\n${skippedText}` });
  } else notify({ title: (s.resumed ? tr(`${cap(kind)} continue successful`, `继续${zh}成功`) : tr(`${cap(kind)} successful`, `${zh}成功`)) + inRepo(s.root), content: lines(s, applied) });
}

/** 失败、停下时附上已经成功的提交。 */
function succeededText(s: Session, applied: Hash[]) {
  if (!applied.length) return '';
  return `\n${tr(`However, ${s.kind} succeeded for the following ${applied.length === 1 ? 'commit' : 'commits'}:`, `但以下提交已${OP_ZH[s.kind]}成功：`)}\n${lines(s, applied)}`;
}

/** 冲突解决后的收尾：按 IDEA 的做法打开提交界面，由用户确认消息；提交后自动继续。 */
const resumeSession = (s: Session) => drive(s, 'continue', (taskId) => rpc('pick.continue', { root: s.root, taskId }));

async function commitResolved(s: Session) {
  const resume = () => resumeSession(s);
  // 命令行已经收尾，或没有提交界面可用时直接继续。
  if (!hasService('openCommit')) return resume();
  const state = await stateOf(s.root);
  if (state !== 'cherryPicking' && state !== 'reverting') return resume();
  awaitCommit(s.root, { head: (await rpc('repo.info', { root: s.root })).head, resume });
  const message = await pendingMessage(s.project, s.root).catch(() => '');
  openCommitIn(s.project, message);
}

function notifyConflicts(s: Session, r: Result, applied: Hash[]) {
  const zh = OP_ZH[s.kind];
  const at = r.remaining?.[0];
  notify({
    type: 'warning',
    key: opKey(s.root),
    title: tr(`${cap(s.kind)} was performed with conflicts`, `${zh}时发生冲突`) + inRepo(s.root),
    content: [at && lines(s, [at]), tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。')].filter(Boolean).join('\n') + succeededText(s, applied),
    sticky: true,
    actions: compact([
      {
        text: tr('Resolve…', '解决…'),
        keepOpen: true,
        run: async () => {
          if (await resolveConflicts(s.root)) await commitResolved(s);
        },
      },
      { text: tr(`Abort ${cap(s.kind)}`, `中止${zh}`), keepOpen: true, run: () => abortOperation(s.root) },
      viewSaved(r.savedChanges),
    ]),
  });
}

async function drive(s: Session, step: 'start' | 'continue' | 'skip', run: (taskId: string) => Promise<Result>, count = 1): Promise<void> {
  const { kind, root } = s;
  const zh = OP_ZH[kind];
  clearOp(root);
  forgetPick(root);
  const title =
    step === 'start'
      ? kind === 'revert'
        ? tr(`Reverting ${count} ${count === 1 ? 'commit' : 'commits'}`, `正在还原 ${count} 个提交`)
        : tr('Cherry-picking…', '正在拣选…')
      : tr(`Continuing ${kind}…`, `正在继续${zh}…`);
  let r: Result;
  try {
    const out = await exclusive([root], () => asConflicts(() => runTask(title, run)));
    if (!out) return;
    r = out;
  } catch (e) {
    const err = toRpcError(e);
    if (err.canceled) {
      notify({ type: 'warning', title: tr(`${cap(kind)} canceled`, `${zh}已取消`) });
      return;
    }
    const failedTitle = step === 'start' ? tr(`${cap(kind)} failed`, `${zh}失败`) : tr(`Continue ${kind} failed`, `继续${zh}失败`);
    // 停下后由监听自动继续，而操作已在命令行里中止或收尾。
    if (err.code === 'noOperation' && step === 'continue' && !s.resumed)
      notify({ type: 'warning', title: tr(`${cap(kind)} was ended outside of the application`, `${zh}已在应用之外结束`) + inRepo(root), content: tr('The remaining commits, if any, were not applied.', '剩余的提交（如有）没有应用。') });
    else if (err.code === 'noOperation') notify({ type: 'error', title: failedTitle, content: tr(`There is no ${kind} in progress`, `没有进行中的${zh}`) });
    else notifyError(failedTitle + inRepo(root), e);
    return;
  }
  const { applied, skipped } = progress(s, r);
  const next: Session = { ...s, applied, skipped };
  switch (r.kind) {
    case 'success':
    case 'empty':
      notifyDone(s, applied, r.kind === 'empty' && !skipped.length ? [r.commit] : skipped);
      await reportRestore(kind, zh, r.restoreConflicts);
      await s.then?.();
      return;
    case 'conflicts':
      if (await resolveConflicts(root)) await commitResolved(s);
      else if (opOfState(await stateOf(root))) notifyConflicts(s, r, applied);
      return;
    case 'untracked':
      showUntrackedConflict({ operation: kind, files: [{ root, files: r.files }] });
      return;
    case 'localChanges': {
      const stash = getSettings().git.saveChangesPolicy === 'stash' || getSettings().git.stagingAreaEnabled;
      const rest = r.remaining ?? [];
      const failedTitle = tr(`${cap(kind)} failed`, `${zh}失败`) + inRepo(root);
      notify({
        type: 'error',
        key: opKey(root),
        title: failedTitle,
        content:
          (stash
            ? tr(`Your local changes will be overwritten by ${kind}.\nCommit, stash, or revert them to proceed.`, `本地更改会被${zh}覆盖。\n请先提交、贮藏或还原它们。`)
            : tr(`Your local changes will be overwritten by ${kind}.\nCommit, shelve, or revert them to proceed.`, `本地更改会被${zh}覆盖。\n请先提交、搁置或还原它们。`)) + succeededText(s, applied),
        actions: compact([
          showFiles(root, r.files, failedTitle, tr('Show Files', '显示文件')),
          rest.length > 0 && {
            text: stash ? tr('Stash Changes and Retry', '贮藏更改并重试') : tr('Shelve Changes and Retry', '搁置更改并重试'),
            run: () => start(next, rest, true),
          },
        ]),
      });
      return;
    }
    case 'error': {
      const at = r.remaining?.[0];
      notify({
        type: 'error',
        key: opKey(root),
        title: (step === 'start' ? tr(`${cap(kind)} failed`, `${zh}失败`) : tr(`Continue ${kind} failed`, `继续${zh}失败`)) + inRepo(root),
        content: [at && lines(s, [at]), r.message.trim()].filter(Boolean).join('\n') + succeededText(s, applied),
        actions: compact([viewSaved(r.savedChanges)]),
      });
      await reportRestore(kind, zh, r.restoreConflicts);
      // 签名、钩子失败时改动已暂存：用户自行提交之后接着做剩余的。
      if (opOfState(await stateOf(root))) awaitCommit(root, { head: (await rpc('repo.info', { root })).head, resume: () => resumeSession(s) });
      return;
    }
    case 'pendingCommit':
      openCommitIn(s.project, r.message);
      return;
    case 'stoppedForEdit':
      return;
  }
}

function start(s: Session, commits: Hash[], saveChanges: boolean): Promise<void> {
  const args = { root: s.root, commits, saveChanges };
  return drive(s, 'start', (taskId) => (s.kind === 'cherry-pick' ? rpc('pick.start', { ...args, taskId }) : rpc('revert.start', { ...args, taskId })), commits.length);
}

async function begin(kind: Kind, commits: Commits): Promise<void> {
  if (!commits.length) return;
  const project = currentProject().id;
  let details: CommitDetails[];
  try {
    details = await rpc('log.details', { commits });
  } catch (e) {
    notifyError(tr(`${cap(kind)} failed`, `${OP_ZH[kind]}失败`), e);
    return;
  }
  if (kind === 'revert' && details.some((d) => d.parents.length > 1)) {
    await showFailure(tr('Revert failed', '还原失败'), tr('Reverting merge commits is not allowed', '不允许还原合并提交'));
    return;
  }
  const by = new Map(details.map((d) => [`${d.root}\0${d.hash}`, d]));
  const roots = [...new Set(commits.map((c) => c.root))];
  // 前一个仓库停下时，后面的仓库等它收尾后再执行。
  const runFrom = async (i: number): Promise<void> => {
    if (i >= roots.length) return;
    const root = roots[i];
    const list = oldestFirst(commits.filter((c) => c.root === root).flatMap((c) => by.get(`${root}\0${c.hash}`) ?? []));
    await start({ project, kind, root, subjects: new Map(list.map((d) => [d.hash, d.subject])), applied: [], skipped: [], then: () => runFrom(i + 1) }, list.map((d) => d.hash), false);
  };
  await runFrom(0);
}

export const cherryPick = (commits: Commits) => begin('cherry-pick', commits);
export const revertCommits = (commits: Commits) => begin('revert', commits);

/** 菜单里的“继续拣选”、跳过；提交主题在需要时现查。 */
export async function resumePick(root: Root, step: 'continue' | 'skip'): Promise<void> {
  const kind: Kind = getRepo(root)?.state === 'reverting' ? 'revert' : 'cherry-pick';
  const s: Session = { project: currentProject().id, kind, root, subjects: new Map(), applied: [], skipped: [], resumed: true };
  await drive(s, step, async (taskId) => {
    const r = await rpc(step === 'skip' ? 'pick.skip' : 'pick.continue', { root, taskId });
    const hashes = [...r.applied, ...r.remaining, ...(r.skipped ?? [])];
    if (hashes.length) for (const d of await rpc('log.details', { commits: hashes.map((hash) => ({ root, hash })) }).catch(() => [])) s.subjects.set(d.hash, d.subject);
    return r;
  });
}

/** 接手其他入口得到的结果。 */
export async function adoptPick(root: Root, kind: Kind, r: Result): Promise<boolean> {
  await drive({ project: currentProject().id, kind, root, subjects: new Map(), applied: [], skipped: [] }, 'continue', async () => r);
  return opOfState(await stateOf(root)) === null;
}
