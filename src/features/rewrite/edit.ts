/** 日志中的单步历史改写：改写消息、压缩、丢弃、撤销提交、fixup、拆分提交的改动。 */
import { rpc, toRpcError } from '@/api/client';
import type { CommitDetails, FileChange, Hash, HistoryResult, LogCommit, RewriteActionKind, Root, UndoToken } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { reloadChanges, useChanges } from '@/state/changes';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { currentProject, getRepo } from '@/state/project';
import { getSettings } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { showUntrackedConflict } from '../branches/smartOperation';
import { openCommitIn } from '../sync/common';
import { branchOf, exclusive, reportRestore, resolveConflicts, short } from './common';
import { MessageDialog } from './MessageDialog';
import { oldestFirst } from './pick';
import { adoptRebase, interactiveRebaseFrom } from './rebase';
import { blockedText, checkEditable, showFailure } from './rewriteCheck';
import { prettySquash } from './squashMessage';
import { notifyWithUndo } from './undo';
import type { UndoTexts } from './undo';

type Result = HistoryResult & { undo?: UndoToken };

const selectInLog = (root: Root, hash: Hash) => hasService('showInLog') && services.showInLog(root, hash);

async function details(root: Root, commits: readonly LogCommit[], failure: string): Promise<CommitDetails[] | null> {
  try {
    return await rpc('log.details', { commits: commits.map((c) => ({ root, hash: c.hash })) });
  } catch (e) {
    notifyError(failure, e);
    return null;
  }
}

interface Rewrite {
  root: Root;
  progress: string;
  /** 后端拒绝或出错时的标题。 */
  failure: string;
  action: RewriteActionKind;
  run: (taskId: string) => Promise<Result>;
  title: string;
  content?: string;
  texts: UndoTexts;
  actions?: (r: Result & { kind: 'success' }) => NotificationAction[];
}

/** 执行一次改写；内存方式不成功时后端改用常规变基，可能停在冲突处，此后与普通变基相同。 */
async function rewrite(o: Rewrite): Promise<(Result & { kind: 'success' }) | null> {
  let r: Result | undefined;
  try {
    r = await exclusive([o.root], () => runTask(o.progress, o.run));
  } catch (e) {
    const err = toRpcError(e);
    if (err.code === 'rewriteBlocked') await showFailure(o.failure, blockedText(o.root, err.details, o.action));
    else if (err.code === 'unsupportedSplit') notify({ type: 'error', title: o.failure, content: tr('Selected changes cannot be extracted', '无法提取所选更改') });
    else if (err.code === 'headMoved') notify({ type: 'error', title: o.failure, content: tr('HEAD moved during the commit editing operation', '编辑提交期间 HEAD 发生了变化') });
    else notifyError(o.failure, e);
    return null;
  }
  if (!r) return null;
  switch (r.kind) {
    case 'success':
      notifyWithUndo({ title: o.title, content: o.content, undo: r.undo, texts: o.texts, actions: o.actions?.(r) });
      await reportRestore('rebase', '变基', r.restoreConflicts);
      return r;
    case 'conflicts':
    case 'stoppedForEdit':
      // 由变基流程接手：解决冲突后继续，或留下“继续/中止”通知。
      await adoptRebase(o.root, r);
      return null;
    case 'untracked':
      showUntrackedConflict({ operation: 'rebase', files: [{ root: o.root, files: r.files }] });
      return null;
    default:
      notify({ type: 'error', title: o.failure, content: r.kind === 'error' ? r.message.trim() : r.kind === 'localChanges' ? r.files.join('\n') : undefined });
      await reportRestore('rebase', '变基', r.restoreConflicts);
      return null;
  }
}

export async function reword(c: LogCommit): Promise<void> {
  const { root } = c;
  const failure = tr('Could not Edit Commit Message', '无法编辑提交消息');
  if (!(await checkEditable(root, [c], 'reword', failure))) return;
  const d = (await details(root, [c], failure))?.[0];
  if (!d) return;
  const original = d.message.trimEnd();
  const before = getRepo(root)?.head;
  const message = await openDialog(MessageDialog, { title: tr('Edit Commit Message', '编辑提交消息'), label: tr(`Edit message for commit ${short(c.hash)} by ${d.author.name}`, `编辑 ${d.author.name} 的提交 ${short(c.hash)} 的消息`), message: original, sameIsNoop: true });
  if (message === undefined) return;
  // 对话框打开期间仓库可能变化：提交仍可改写就继续，否则说明原因。
  if (getRepo(root)?.head !== before) {
    const again = await rpc('rewrite.check', { root, commits: [c.hash], action: 'reword' }).catch(() => null);
    if (!again || again.blocked) {
      await showFailure(
        failure,
        again?.blocked === 'pushedToProtected'
          ? tr(`Cannot edit selected commit: commit ${short(c.hash)} was pushed to protected branch '${again.protectedBranch ?? ''}'`, `无法编辑所选提交：提交 ${short(c.hash)} 已推送到受保护分支“${again.protectedBranch ?? ''}”`)
          : tr('Cannot edit selected commit: repository state was changed', '无法编辑所选提交：仓库状态已改变'),
      );
      return;
    }
  }
  const depth = await distance(root, c.hash);
  const r = await rewrite({
    root,
    action: 'reword',
    failure,
    progress: tr('Rewording…', '正在改写…'),
    run: (taskId) => rpc('rewrite.reword', { root, commit: c.hash, message, taskId }),
    title: tr('Commit Message Changed', '提交消息已更改'),
    texts: { progress: tr('Undoing reword…', '正在撤销改写…'), impossible: tr('Cannot Undo Commit Message Edit', '无法撤销提交消息的编辑'), failed: tr('Undo Commit Message Edit Failed', '撤销提交消息的编辑失败') },
    actions: () => [
      {
        text: tr('Edit Again', '再次编辑'),
        run: async () => {
          const hash = await at(root, depth);
          const next = hash && (await details(root, [{ ...c, hash }], failure))?.[0];
          if (next) await reword(next);
        },
      },
    ],
  });
  if (r) await reveal(root, depth);
}

/** 提交到 HEAD 的距离。改写不改变其后提交的数量，据此找到改写后的新提交。 */
async function distance(root: Root, hash: Hash): Promise<number | null> {
  try {
    const r = await rpc('branch.compare', { root, a: 'HEAD', b: hash });
    return r.onlyInB === 0 ? r.onlyInA : null;
  } catch {
    return null;
  }
}
const at = (root: Root, depth: number | null) => (depth === null ? Promise.resolve(null) : rpc('repo.resolve', { root, rev: `HEAD~${depth}` }).catch(() => null));
async function reveal(root: Root, depth: number | null) {
  const hash = await at(root, depth);
  if (hash) selectInLog(root, hash);
}

function sameRoot(commits: readonly LogCommit[], failure: string): Root | null {
  const root = commits[0]?.root;
  if (root && commits.every((c) => c.root === root)) return root;
  if (root) void showFailure(failure, tr('Selected commits are from different repositories', '所选提交来自不同的仓库'));
  return null;
}

export async function squashCommits(commits: LogCommit[]): Promise<void> {
  const failure = tr('Could not Squash Commits', '无法压缩提交');
  const root = sameRoot(commits, failure);
  if (!root || commits.length < 2) return;
  if (!(await checkEditable(root, commits, 'squash', failure))) return;
  const list = await details(root, commits, failure);
  if (!list) return;
  const ordered = oldestFirst(list);
  const message = await openDialog(MessageDialog, { title: tr('Squashed Commit Message', '压缩后的提交消息'), label: tr('Edit message for squashed commit', '编辑压缩后提交的消息'), message: prettySquash(ordered.map((d) => d.message.trimEnd())) });
  if (message === undefined) return;
  // 压缩后的提交落在最旧提交的位置；距离要减去被并掉的提交。
  const oldest = await distance(root, ordered[0].hash);
  const depth = oldest === null ? null : oldest - (commits.length - 1);
  const r = await rewrite({
    root,
    action: 'squash',
    failure,
    progress: tr('Squashing…', '正在压缩…'),
    run: (taskId) => rpc('rewrite.squash', { root, commits: commits.map((c) => c.hash), message, taskId }),
    title: tr('Commits Squashed', '提交已压缩'),
    texts: { progress: tr('Undoing squash…', '正在撤销压缩…'), impossible: tr('Cannot Undo Squash', '无法撤销压缩'), failed: tr('Undo Squash Failed', '撤销压缩失败') },
  });
  if (r) await reveal(root, depth);
}

export async function dropCommits(commits: LogCommit[]): Promise<void> {
  const failure = tr('Could not Drop Commits', '无法丢弃提交');
  const root = sameRoot(commits, failure);
  if (!root) return;
  if (!(await checkEditable(root, commits, 'drop', failure))) return;
  const n = commits.length;
  const noun = n === 1 ? 'commit' : 'commits';
  const branch = branchOf(root);
  const ok = await confirm({
    title: tr(n === 1 ? 'Drop Commit' : 'Drop Commits', '丢弃提交'),
    message: branch
      ? tr(`Do you want to drop ${n} ${noun} from the ${branch} branch?`, `要从 ${branch} 分支丢弃 ${n} 个提交吗？`)
      : tr(`The repository is in the detached HEAD state. Do you want to drop ${n} ${noun}?`, `仓库处于游离 HEAD 状态。要丢弃 ${n} 个提交吗？`),
    okText: tr('Drop', '丢弃'),
    doNotAsk: { key: 'rewrite.drop' },
  });
  if (!ok) return;
  const subjects = commits.slice(0, 10).map((c) => c.subject);
  await rewrite({
    root,
    action: 'drop',
    failure,
    progress: tr(`Dropping ${noun}…`, '正在丢弃提交…'),
    run: (taskId) => rpc('rewrite.drop', { root, commits: commits.map((c) => c.hash), taskId }),
    title: tr(`Dropped ${n} ${noun}`, `已丢弃 ${n} 个提交`),
    content: [...subjects, ...(n > 10 ? ['...'] : [])].join('\n'),
    texts: { progress: tr('Undoing drop…', '正在撤销丢弃…'), impossible: tr('Cannot undo drop', '无法撤销丢弃'), failed: tr('Undo drop failed', '撤销丢弃失败') },
  });
}

const useChangelists = () => getSettings().changes.changelistsEnabled && !getSettings().git.stagingAreaEnabled && hasService('chooseChangelist');

/** 选择目标变更列表；未启用变更列表时返回 null，用户取消返回 undefined。 */
const targetList = async (name: string): Promise<string | null | undefined> =>
  useChangelists() ? services.chooseChangelist(tr('Select Target Changelist', '选择目标变更列表'), name) : null;

/** 操作本身已完成，只是改动没能归入所选的变更列表。 */
function warnUnassigned(message: string | undefined) {
  if (message)
    notify({ type: 'warning', title: tr('Changes were not moved to the selected changelist', '更改未能归入所选的变更列表'), content: `${tr('The operation itself was completed.', '操作本身已完成。')}\n${message}` });
}

export async function undoCommit(c: LogCommit): Promise<void> {
  const { root } = c;
  const project = currentProject().id;
  const failure = tr('Undo commit failed', '撤销提交失败');
  if (getRepo(root)?.head !== c.hash) {
    await showFailure(tr('Cannot Undo Commit', '无法撤销提交'), tr('The selected commit is not the last in the current branch', '所选提交不是当前分支的最后一个提交'));
    return;
  }
  if (!(await checkEditable(root, [c], 'undoCommit', tr('Cannot Undo Commit', '无法撤销提交')))) return;
  const list = await targetList(c.subject);
  if (list === undefined) return;
  try {
    const r = await exclusive([root], () => runTask(tr('Undoing Last Commit…', '正在撤销最后一个提交…'), () => rpc('rewrite.undoCommit', { root, commit: c.hash, ...(list ? { changelist: list } : null) }), { cancellable: false }));
    if (!r) return;
    warnUnassigned(r.changelistError);
    notifyWithUndo({
      title: tr('Undo commit successful', '撤销提交成功'),
      undo: r.undo,
      texts: { progress: tr('Restoring commit…', '正在恢复提交…'), impossible: tr('Cannot restore the commit', '无法恢复该提交'), failed: tr('Could not restore the commit', '恢复提交失败') },
    });
    openCommitIn(project, r.message.trimEnd());
  } catch (e) {
    const err = toRpcError(e);
    if (err.code === 'rewriteBlocked') await showFailure(failure, blockedText(root, err.details, 'undoCommit', c));
    else notifyError(failure, e);
  }
}

/** 本仓库是否有可提交的本地改动。 */
const hasLocalChanges = (root: Root) => (useChanges.getState().snapshot?.changelists ?? []).some((l) => l.changes.some((x) => x.root === root));

async function autosquashCommit(c: LogCommit, prefix: 'fixup' | 'squash'): Promise<void> {
  const failure = prefix === 'fixup' ? tr('Cannot Create Fixup Commit', '无法创建 fixup 提交') : tr('Cannot Create Squash Commit', '无法创建 squash 提交');
  if (!(await checkEditable(c.root, [c], 'interactive', failure))) return;
  if (!hasLocalChanges(c.root)) {
    await showFailure(failure, tr('Nothing to commit', '没有可提交的内容'));
    return;
  }
  const message = `${prefix}! ${c.subject}`;
  awaiting.set(c.root, { message, target: c.hash });
  services.openCommit({ message });
}

/** 正在等用户提交的 fixup!/squash!；提交后提供一键整理的入口。 */
const awaiting = new Map<Root, { message: string; target: Hash }>();

/** 提交窗口自己接着变基时取走目标，不再提示整理。 */
export function takeAutosquash(root: Root, message: string): Hash | undefined {
  const w = awaiting.get(root);
  if (!w || w.message !== message.split('\n')[0].trim()) return undefined;
  awaiting.delete(root);
  return w.target;
}

/** HEAD 移动后由仓库监听调用。 */
export async function offerAutosquash(root: Root, head: Hash | null): Promise<void> {
  const w = awaiting.get(root);
  if (!w || !head) return;
  awaiting.delete(root);
  const [d] = await rpc('log.details', { commits: [{ root, hash: head }] }).catch(() => []);
  // 用户改掉了消息或做了别的操作，不再是要整理的提交。
  if (d?.subject !== w.message) return;
  notify({
    title: tr('Rebase to apply the commit', '变基以应用该提交'),
    content: d.subject,
    actions: [{ text: tr('Rebase…', '变基…'), run: () => interactiveRebaseFrom(root, w.target, { autosquash: true }) }],
  });
}
export const fixup = (c: LogCommit) => autosquashCommit(c, 'fixup');
export const squashInto = (c: LogCommit) => autosquashCommit(c, 'squash');

type ChangesAction = 'revert' | 'cherryPick' | 'drop' | 'extract' | 'getFromRevision';

/** 改动涉及的路径，重命名时含旧路径。 */
const pathsOf = (files: readonly FileChange[]) => [...new Set(files.flatMap((f) => (f.oldPath && f.status === 'renamed' ? [f.path, f.oldPath] : [f.path])))];

export async function commitChangesAction(kind: ChangesAction, root: Root, commit: Hash, files: FileChange[], parent?: Hash): Promise<void> {
  if (!files.length) return;
  if (kind === 'getFromRevision') return getFromRevision(root, commit, files);
  if (kind === 'revert' || kind === 'cherryPick') return applySelected(root, commit, files, kind === 'revert', parent);
  await splitChanges(root, commit, files, kind === 'extract');
}

async function splitChanges(root: Root, commit: Hash, files: FileChange[], extract: boolean) {
  const failure = extract ? tr('Could Not Extract Selected Changes', '无法提取所选更改') : tr('Could Not Drop Selected Changes', '无法丢弃所选更改');
  if (!(await checkEditable(root, [commit], 'splitChanges', failure))) return;
  let d: CommitDetails | undefined;
  let total: number;
  try {
    const [list, all] = await Promise.all([rpc('log.details', { commits: [{ root, hash: commit }] }), rpc('log.files', { commits: [{ root, hash: commit }] })]);
    d = list[0];
    total = all[0]?.groups[0]?.changes.length ?? 0;
  } catch (e) {
    notifyError(failure, e);
    return;
  }
  const everything = extract ? tr('Unable to extract all changes from the commit', '不能提取提交中的全部更改') : tr('Unable to drop all changes from the commit', '不能丢弃提交中的全部更改');
  if (files.length >= total) {
    await showFailure(failure, everything);
    return;
  }
  let message: string | undefined;
  if (extract) {
    message = await openDialog(MessageDialog, { title: tr('New Commit Message', '新提交消息'), label: tr(`Changes extracted from commit ${short(commit)} by ${d.author.name}`, `从 ${d.author.name} 的提交 ${short(commit)} 提取的更改`), message: d.message.trimEnd() });
    if (message === undefined) return;
  }
  const depth = await distance(root, commit);
  const r = await rewrite({
    root,
    action: 'splitChanges',
    failure: extract ? tr('Failed to extract selected changes', '提取所选更改失败') : tr('Failed to drop selected changes', '丢弃所选更改失败'),
    progress: extract ? tr('Extracting changes…', '正在提取更改…') : tr('Dropping changes…', '正在丢弃更改…'),
    run: (taskId) => rpc('rewrite.splitChanges', { root, commit, paths: pathsOf(files), extract, message, taskId }),
    title: extract ? tr('Changes extracted', '更改已提取') : tr('Changes dropped', '更改已丢弃'),
    texts: extract
      ? { progress: tr('Undoing extract changes…', '正在撤销提取…'), impossible: tr('Cannot undo extract changes', '无法撤销提取'), failed: tr('Undo extract changes failed', '撤销提取失败') }
      : { progress: tr('Undoing drop changes…', '正在撤销丢弃…'), impossible: tr('Cannot undo drop changes', '无法撤销丢弃'), failed: tr('Undo drop changes failed', '撤销丢弃失败') },
  });
  // 提取出的新提交紧跟在原提交之后，距离 HEAD 与原提交原来的距离相同。
  if (r) await reveal(root, depth);
}

/** 把历史提交中所选文件的改动应用（或反向应用）到工作区。 */
async function applySelected(root: Root, commit: Hash, files: FileChange[], reverse: boolean, parent?: Hash) {
  const failure = reverse ? tr('Could not revert selected changes', '无法还原所选更改') : tr('Could not cherry-pick selected changes', '无法拣选所选更改');
  try {
    const [d] = await rpc('log.details', { commits: [{ root, hash: commit }] });
    const subject = d?.subject ?? short(commit);
    const list = await targetList(reverse ? `Revert "${subject}"` : subject);
    if (list === undefined) return;
    const r = await exclusive([root], () =>
      runTask(reverse ? tr('Reverting selected changes…', '正在还原所选更改…') : tr('Applying selected changes…', '正在应用所选更改…'), (taskId) =>
        rpc('rewrite.applyChanges', { root, commit, parent, paths: pathsOf(files), reverse, ...(list ? { changelist: list } : null), taskId }),
      ),
    );
    if (!r) return;
    warnUnassigned(r.changelistError);
    const title = reverse ? tr('Selected changes reverted', '所选更改已还原') : tr('Selected changes applied', '所选更改已应用');
    if (r.kind === 'success') notify({ title });
    else if (r.kind === 'conflicts') {
      if (await resolveConflicts(root)) notify({ title });
    } else if (r.kind === 'untracked') showUntrackedConflict({ operation: reverse ? 'revert' : 'cherry-pick', files: [{ root, files: r.files }] });
    else
      notify({
        type: 'error',
        title: failure,
        content: r.kind === 'localChanges' ? tr('Your local changes to the following files would be overwritten:', '以下文件的本地更改会被覆盖：') + `\n${r.files.join('\n')}` : r.kind === 'error' ? r.message.trim() : undefined,
      });
  } catch (e) {
    notifyError(failure, e);
  }
}

/** 覆盖后就找不回来的路径：尚未提交、未跟踪、被忽略以及正在解决冲突的文件。改动信息读不到时无从判断，全部算上。 */
async function wouldLose(root: Root, paths: string[]): Promise<string[]> {
  if (!useChanges.getState().snapshot) await reloadChanges().catch(() => {});
  const s = useChanges.getState().snapshot;
  if (!s) return paths;
  const local = [...s.changelists.flatMap((l) => l.changes), ...s.conflicts, ...s.unversioned, ...s.ignored].filter((c) => c.root === root).map((c) => c.path);
  const files = new Set(local);
  const dirs = local.filter((p) => p.endsWith('/'));
  return paths.filter((p) => files.has(p) || dirs.some((d) => p.startsWith(d)));
}

const confirmOverwrite = (files: string[]) =>
  confirm({
    title: tr('Get from Revision', '从修订获取'),
    message: tr(`Local changes in the following files will be overwritten:\n${files.slice(0, 10).join('\n')}${files.length > 10 ? '\n...' : ''}`, `以下文件的本地更改将被覆盖：\n${files.slice(0, 10).join('\n')}${files.length > 10 ? '\n…' : ''}`),
    okText: tr('Overwrite', '覆盖'),
    type: 'warning',
  });

async function getFromRevision(root: Root, rev: Hash, files: FileChange[]) {
  const paths = files.map((f) => f.path);
  const lost = await wouldLose(root, paths);
  if (lost.length && !(await confirmOverwrite(lost))) return;
  const get = (overwrite?: boolean) =>
    exclusive([root], () => runTask(tr('Getting files from revision…', '正在从修订获取文件…'), (taskId) => rpc('rewrite.getFromRevision', { root, rev, paths, overwrite, taskId })));
  try {
    let r;
    try {
      r = await get();
    } catch (e) {
      // 界面可能不知道某些文件存在（忽略的文件默认不列出），由后端按磁盘内容核对。
      const err = toRpcError(e);
      if (err.code !== 'wouldOverwrite') throw e;
      const more = ((err.details?.files ?? []) as string[]).filter((f) => !lost.includes(f));
      if (more.length && !(await confirmOverwrite(more))) return;
      r = await get(true);
    }
    if (r === undefined) return;
    notify({ title: tr(`${paths.length} ${paths.length === 1 ? 'file' : 'files'} updated to ${short(rev)}`, `已将 ${paths.length} 个文件更新到 ${short(rev)}`) });
  } catch (e) {
    notifyError(tr('Could not get files from revision', '无法从修订获取文件'), e);
  }
}
