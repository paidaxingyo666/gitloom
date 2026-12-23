/** 变基的执行循环、继续/跳过与各类通知。 */
import { rpc, toRpcError } from '@/api/client';
import { errorMessage } from '@/api/errorMessage';
import type { Hash, HistoryResult, RebaseEntry, RebaseOptions, Root, UndoToken } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { branchRev } from '../branches/refs';
import { showUntrackedConflict } from '../branches/smartOperation';
import { abortOperation, rollbackRebase } from './abort';
import { asConflicts, branchOf, clearOp, compact, exclusive, inRepo, opKey, reportRestore, repoName, resolveConflicts, showFiles, stateOf, viewSaved } from './common';
import { InteractiveRebaseDialog } from './InteractiveRebaseDialog';
import type { PlanCommit } from './InteractiveRebaseDialog';
import { confirmPublished } from './PublishedDialog';
import { RebaseDialog, rememberedBase } from './RebaseDialog';
import { forgetRebase, rebaseLabel, rememberRebase } from './rebaseGroup';
import type { RebaseGroup, RebaseLabel as Label } from './rebaseGroup';
import { checkEditable } from './rewriteCheck';
import { notifyWithUndo } from './undo';

type Result = HistoryResult & { undo?: UndoToken };
type Resume = 'start' | 'continue' | 'skip';

const PROGRESS: Record<Resume, () => string> = {
  start: () => tr('Rebasing…', '正在变基…'),
  continue: () => tr('Continuing rebase process…', '正在继续变基…'),
  skip: () => tr('Skip commit during rebase…', '正在跳过提交…'),
};
const undoTexts = () => ({
  progress: tr('Undoing interactive rebase…', '正在撤销交互式变基…'),
  impossible: tr('Cannot undo interactive rebase', '无法撤销交互式变基'),
  failed: tr('Undo interactive rebase failed', '撤销交互式变基失败'),
});

function savedText(as: 'stash' | 'shelf' | undefined): string {
  return as === 'stash' ? tr('Local changes were stashed before rebase.', '本地更改在变基前已贮藏。') : as === 'shelf' ? tr('Local changes were shelved before rebase.', '本地更改在变基前已搁置。') : '';
}
const abortAction = (root: Root) => ({ text: tr('Abort', '中止'), keepOpen: true, run: () => abortOperation(root) });
const continueAction = (root: Root, label: Label) => ({ text: tr('Continue', '继续'), run: () => resumeRebase(root, 'continue', label) });

/** 正常情况可以变基则返回 true，否则按仓库状态给出原因。 */
export function rebaseAllowed(root: Root): boolean {
  const r = getRepo(root);
  if (!r) return false;
  const name = repoName(root);
  const busy = (op: string, zh: string, tail: string, tailZh: string) =>
    tr(`There is an unfinished ${op} process in ${name}.\n${tail}`, `${name} 中有未完成的${zh}。\n${tailZh}`);
  const why = r.fresh
    ? tr(`Repository ${name} is empty.`, `仓库 ${name} 是空的。`)
    : r.state === 'merging'
      ? busy('merge', '合并', 'You should complete the merge before starting a rebase.', '请先完成合并，再开始变基。')
      : r.state === 'rebasing'
        ? busy('rebase', '变基', 'You should complete it before starting another rebase.', '请先完成它，再开始新的变基。')
        : r.state === 'cherryPicking'
          ? busy('cherry-pick', '拣选', 'You should finish it before starting a rebase.', '请先完成它，再开始变基。')
          : r.state === 'reverting'
            ? busy('revert', '还原', 'You should finish it before starting a rebase.', '请先完成它，再开始变基。')
            : r.state === 'applying' || r.state === 'bisecting'
              ? tr(`Rebase is not possible in ${name}.`, `无法在 ${name} 中变基。`)
              : null;
  if (why) notify({ type: 'error', key: `rewrite.notAllowed:${root}`, title: tr('Rebase not allowed', '不允许变基'), content: why });
  return !why;
}

function notifyConflicts(root: Root, label: Label, saved: 'stash' | 'shelf' | undefined) {
  notify({
    type: 'warning',
    key: opKey(root),
    title: tr('Rebase stopped due to conflicts', '变基因冲突而停止') + inRepo(root),
    content: savedText(saved),
    sticky: true,
    actions: compact([
      {
        text: tr('Resolve…', '解决…'),
        keepOpen: true,
        run: async () => {
          if (!(await resolveConflicts(root)) || (await stateOf(root)) !== 'rebasing') return;
          const go = await confirm({
            title: tr('Resolve Conflicts', '解决冲突'),
            message: tr('All conflicts have been resolved. Do you want to continue rebase?', '所有冲突均已解决。是否继续变基？'),
            okText: tr('Continue Rebase', '继续变基'),
          });
          if (go) await resumeRebase(root, 'continue', label);
        },
      },
      continueAction(root, label),
      abortAction(root),
      viewSaved(saved),
    ]),
  });
}

function notifyEditing(root: Root, label: Label, saved: 'stash' | 'shelf' | undefined) {
  notify({ key: opKey(root), title: tr('Rebase stopped for editing', '变基停下以供编辑') + inRepo(root), content: savedText(saved), sticky: true, actions: [continueAction(root, label), abortAction(root)] });
}

function notifySuccess(root: Root, label: Label, undo?: UndoToken) {
  const b = label.branch ? ` ${label.branch}` : '';
  const on = label.base ? ` on ${label.base}` : '';
  const zhOn = label.base ? `变基到 ${label.base}` : '变基';
  const content = label.checkedOut
    ? tr(`Checked out${b} and rebased it${on}`, `已检出${b} 并${zhOn}`)
    : tr(`Rebased${b}${on}`, label.branch ? `已将 ${label.branch} ${zhOn}` : `已${zhOn}`);
  notifyWithUndo({ title: tr('Rebase successful', '变基成功') + (label.group ? '' : inRepo(root)), content, undo, texts: undoTexts() });
}

/** 本仓库已结束：还有排在后面的仓库就继续，全部完成才提示成功。 */
async function complete(root: Root, label: Label, r?: Result): Promise<boolean> {
  forgetRebase(root);
  const { group } = label;
  if (!group) {
    if (r) notifySuccess(root, label, 'undo' in r ? r.undo : undefined);
    await reportRestore('rebase', '变基', r?.restoreConflicts);
    return true;
  }
  await reportRestore('rebase', '变基', r?.restoreConflicts);
  const next = group.rest.shift();
  if (next) return group.start(next);
  notifySuccess(root, label);
  return true;
}

/**
 * 跑完一次变基：冲突全部解决后自动继续，直到成功或停下。返回是否最终成功。
 * run 首次执行的命令；其后都是 --continue。
 */
async function drive(root: Root, label: Label, resume: Resume, run: (taskId: string) => Promise<Result>, retry: () => unknown): Promise<boolean> {
  clearOp(root);
  rememberRebase(root, label);
  let step: Resume = resume;
  let next = run;
  for (;;) {
    let r: Result;
    try {
      const out = await exclusive([root], () => asConflicts(() => runTask(PROGRESS[step](), next)));
      if (!out) return false;
      r = out;
    } catch (e) {
      const err = toRpcError(e);
      // 取消可能发生在重放途中，此时仓库仍停在变基状态，必须留下继续与中止的入口。
      const still = (await stateOf(root).catch(() => null)) === 'rebasing';
      if (err.canceled) {
        if (still) notifyEditing(root, label, undefined);
        return false;
      }
      if (err.code === 'todoMismatch' || err.code === 'pushedToProtected') throw e;
      if (err.code === 'noOperation') notify({ type: 'error', title: tr('Cannot continue rebase', '无法继续变基'), content: tr('No rebase in progress', '没有进行中的变基') });
      else failed(root, step, errorMessage(err), still, undefined, retry, err.code === 'saveFailed');
      return false;
    }
    switch (r.kind) {
      case 'success':
      case 'empty':
        if (r.kind === 'success' && label.group) label.group.done.push({ root, before: r.previousHead, after: r.head, rebased: (await rpc('repo.info', { root })).branch, branch: label.initial ?? null });
        return complete(root, label, r);
      case 'conflicts':
        if (await resolveConflicts(root)) {
          // 用户可能在冲突对话框之外用命令行结束了变基。
          if ((await stateOf(root)) !== 'rebasing') return complete(root, label);
          step = 'continue';
          next = (taskId) => rpc('rebase.continue', { root, taskId });
          continue;
        }
        if ((await stateOf(root)) === 'rebasing') notifyConflicts(root, label, r.savedChanges);
        return false;
      case 'stoppedForEdit':
        notifyEditing(root, label, r.savedChanges);
        return false;
      case 'untracked':
        showUntrackedConflict({
          operation: 'rebase',
          files: [{ root, files: r.files }],
          actions: compact([{ text: tr('Retry', '重试'), run: async () => void (await retry()) }, (await stateOf(root)) === 'rebasing' && abortAction(root), viewSaved(r.savedChanges)]),
        });
        return false;
      case 'localChanges':
        if (step === 'start') failed(root, step, r.files.join('\n'), false, r.savedChanges, retry);
        else unstaged(root, label, r.files);
        return false;
      case 'error':
        failed(root, step, r.message, (await stateOf(root)) === 'rebasing', r.savedChanges, retry);
        await reportRestore('rebase', '变基', r.restoreConflicts);
        return false;
      case 'pendingCommit':
        return true;
    }
  }
}

function failed(root: Root, step: Resume, message: string, inProgress: boolean, saved: 'stash' | 'shelf' | undefined, retry: () => unknown, notStarted = false) {
  const group = rebaseLabel(root)?.group;
  const done = group?.done ?? [];
  const names = done.map((d) => repoName(d.root)).join(', ');
  notify({
    type: 'error',
    key: opKey(root),
    title: (notStarted ? tr('Rebase not started', '变基未开始') : step === 'start' ? tr('Rebase failed', '变基失败') : tr('Continue rebase failed', '继续变基失败')) + inRepo(root),
    content: [message.trim(), names && tr(`However, rebase succeeded for: ${names}`, `但以下仓库已变基成功：${names}`), savedText(saved)].filter(Boolean).join('\n'),
    actions: compact([{ text: tr('Retry', '重试'), run: async () => void (await retry()) }, inProgress ? abortAction(root) : done.length > 0 && { text: tr('Abort', '中止'), keepOpen: true, run: () => rollbackRebase(root, done) }, viewSaved(saved)]),
  });
}

function unstaged(root: Root, label: Label, files: string[]) {
  const title = tr('Continue rebase failed', '继续变基失败');
  notify({
    type: 'error',
    key: opKey(root),
    title: title + inRepo(root),
    content: tr('There are unstaged changes in tracked files preventing rebase from continuing', '已跟踪文件中有未暂存的更改，变基无法继续'),
    actions: compact([
      { text: tr('Stage and Retry', '暂存并重试'), run: () => resumeRebase(root, 'continue', label, true) },
      showFiles(root, files, title, tr('Show Files', '显示文件')),
      abortAction(root),
    ]),
  });
}

/** 接手其他入口得到的结果（改写提交退回常规变基、其他功能发起的变基），之后与普通变基相同。 */
export const adoptRebase = (root: Root, r: Result): Promise<boolean> =>
  drive(root, { branch: branchOf(root) ?? undefined }, 'continue', async () => r, () => resumeRebase(root, 'continue'));

export async function resumeRebase(root: Root, step: 'continue' | 'skip', label?: Label, stageAll?: boolean): Promise<void> {
  const info = getRepo(root)?.rebase;
  const l: Label = label ?? rebaseLabel(root) ?? { branch: info?.branch ?? undefined, base: baseName(root, info?.onto) };
  const run = (taskId: string) => (step === 'skip' ? rpc('rebase.skip', { root, taskId }) : rpc('rebase.continue', { root, stageAll, taskId }));
  await drive(root, l, step, run, () => resumeRebase(root, step, l, stageAll));
}

/** 能对应到分支时用分支名，否则用短哈希。 */
function baseName(root: Root, onto?: string | null): string | undefined {
  if (!onto) return undefined;
  if (!/^[0-9a-f]{40,64}$/.test(onto)) return onto.replace(/^refs\/(heads|remotes|tags)\//, '');
  const r = getRepo(root);
  return r?.localBranches.find((b) => b.hash === onto)?.name ?? r?.remoteBranches.find((b) => b.hash === onto)?.name ?? onto.slice(0, 8);
}

const labelOf = (root: Root, o: RebaseOptions): Label => ({ branch: o.branch ?? branchOf(root) ?? undefined, initial: branchOf(root), checkedOut: !!o.branch && o.branch !== branchOf(root), base: baseName(root, o.onto ?? (o.root ? undefined : o.upstream)) });

const plan = (root: Root, options: RebaseOptions) => runTask(tr('Collecting commits to rebase…', '正在收集要变基的提交…'), (taskId) => rpc('rebase.plan', { root, options, taskId }));

/** 涉及受保护分支上的提交时确认一次；无法计算范围时提示并返回 false。 */
async function confirmPlans(all: ReadonlyMap<Root, RebaseOptions>): Promise<boolean> {
  try {
    let published = false;
    for (const [root, options] of all) published = !!(await plan(root, options)).protectedBranch || published;
    return !published || (await confirmPublished());
  } catch (e) {
    notifyError(tr('Rebase failed', '变基失败'), e);
    return false;
  }
}

async function run(root: Root, options: RebaseOptions): Promise<void> {
  if (rebaseAllowed(root) && (await confirmPlans(new Map([[root, options]])))) await start(root, options);
}

const start = (root: Root, options: RebaseOptions, group?: RebaseGroup): Promise<boolean> =>
  drive(root, { ...labelOf(root, options), group }, 'start', (taskId) => rpc('rebase.start', { root, options, saveChanges: true, taskId }), () => start(root, options, group));

/** 取得条目并打开对话框；条目与 git 的列表不一致时可重新获取再来一次。 */
async function runInteractive(root: Root, options: RebaseOptions): Promise<void> {
  if (!rebaseAllowed(root)) return;
  const title = tr('Cannot Start Rebase', '无法开始变基');
  for (;;) {
    let commits: PlanCommit[];
    let entries: RebaseEntry[] | undefined;
    try {
      const p = await plan(root, options);
      if (p.protectedBranch && !(await confirmPublished())) return;
      commits = p.commits;
      entries = p.entries;
    } catch (e) {
      notifyError(title, e);
      return;
    }
    if (!commits.length) {
      const ok = await confirm({
        title: tr('Git Rebase', 'Git 变基'),
        message: tr(
          "There are no commits to rebase because the current branch is directly below the base branch, or they point to the same commit (the 'noop' situation).\nDo you want to continue (this will reset the current branch to the base branch)?",
          '没有要变基的提交：当前分支就在基底分支之下，或两者指向同一个提交（noop）。\n是否继续（会把当前分支重置到基底分支）？',
        ),
      });
      if (ok) await start(root, options);
      return;
    }
    const chosen = await openDialog(InteractiveRebaseDialog, { root, commits, entries });
    if (!chosen) return;
    const exec = (): Promise<boolean> => drive(root, labelOf(root, options), 'start', (taskId) => rpc('rebase.runInteractive', { root, options, entries: chosen, saveChanges: true, taskId }), retry);
    // 重试沿用对话框里的选择，不必重新编辑；此时提交已变化则提示重新开始。
    const retry = async (): Promise<void> => {
      try {
        await exec();
      } catch (e) {
        notifyError(title, e);
      }
    };
    try {
      await exec();
      return;
    } catch (e) {
      if (toRpcError(e).code !== 'todoMismatch') {
        notifyError(title, e);
        return;
      }
      const again = await confirm({
        title,
        type: 'error',
        message: tr(
          "Cannot perform the rebase because the IDE generated an invalid 'git-rebase-todo' file. Do you want to retry the rebase using Git native file generation?",
          "无法执行变基：生成的 'git-rebase-todo' 文件与 Git 计算的提交不一致。是否重新由 Git 生成后再试？",
        ),
        okText: tr('Retry', '重试'),
      });
      if (!again) return;
    }
  }
}

export async function openRebaseDialog(root?: Root): Promise<void> {
  const target = root ?? defaultRoot();
  if (!target) return;
  const choice = await openDialog(RebaseDialog, { root: target, initialBase: await rememberedBase(target) });
  if (!choice) return;
  const repo = getRepo(choice.root);
  const { upstream, onto } = choice.options;
  const options = repo ? { ...choice.options, upstream: branchRev(repo, upstream), ...(onto ? { onto: branchRev(repo, onto) } : null) } : choice.options;
  await (choice.interactive ? runInteractive(choice.root, options) : run(choice.root, options));
}

/** 优先当前仓库；它正在变基时换成第一个空闲的仓库。 */
function defaultRoot(): Root | undefined {
  const { activeRoot, repos } = useProject.getState();
  const active = repos.find((r) => r.root === activeRoot);
  return (active && active.state !== 'rebasing' ? active : (repos.find((r) => r.state !== 'rebasing') ?? repos[0]))?.root;
}

/** branch 为远程分支时先建立（或复用）同名本地分支，即“检出并变基到…”。失败返回 null。 */
async function rebaseOptions(root: Root, onto: string, branch?: string): Promise<RebaseOptions | null> {
  const repo = getRepo(root)!;
  let local = branch;
  const remote = branch && !repo.localBranches.some((b) => b.name === branch) ? repo.remoteBranches.find((b) => b.name === branch) : undefined;
  if (remote) {
    local = remote.shortName;
    if (!repo.localBranches.some((b) => b.name === local)) {
      try {
        const r = await rpc('branch.create', { roots: [root], name: local, start: branchRev(repo, remote.name), checkout: false, track: remote.name, mode: 'normal' });
        if (r.errors.length) throw Object.assign(new Error(r.errors[0].message), { code: 'git' });
      } catch (e) {
        notifyError(tr('Rebase failed', '变基失败'), e);
        return null;
      }
    }
  }
  return { upstream: branchRev(repo, onto), ...(local && local !== repo.branch ? { branch: local } : null) };
}

/** 多个仓库依次执行：前一个停下时后面的等它结束，中止时可一并回滚已完成的。 */
export async function rebaseOnto(where: Root | Root[], onto: string | ((root: Root) => string), branch?: string): Promise<void> {
  const roots = typeof where === 'string' ? [where] : where;
  if (!roots.every(rebaseAllowed)) return;
  const all = new Map<Root, RebaseOptions>();
  for (const root of roots) {
    const o = await rebaseOptions(root, typeof onto === 'string' ? onto : onto(root), branch);
    if (!o) return;
    all.set(root, o);
  }
  if (!(await confirmPlans(all))) return;
  const group: RebaseGroup | undefined = roots.length > 1 ? { done: [], rest: roots.slice(1), start: (root) => start(root, all.get(root)!, group) } : undefined;
  await start(roots[0], all.get(roots[0])!, group);
}

/** 从所选提交（含）开始编辑。 */
export async function interactiveRebaseFrom(root: Root, commit: Hash, opts: { autosquash?: boolean } = {}): Promise<void> {
  const ok = await checkEditable(root, [commit], 'interactive', tr('Cannot Start Rebase', '无法开始变基'));
  if (!ok) return;
  let parent: Hash | null;
  try {
    parent = await rpc('repo.resolve', { root, rev: `${commit}^1` });
  } catch (e) {
    notifyError(tr('Cannot Start Rebase', '无法开始变基'), e);
    return;
  }
  await runInteractive(root, { ...(parent ? { upstream: parent } : { upstream: '', root: true }), ...(opts.autosquash ? { autosquash: true } : null) });
}
