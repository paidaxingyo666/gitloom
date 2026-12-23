/** 贮藏的各项操作。命令都用提交哈希定位，stash@{n} 只用于显示。 */
import { rpc, toRpcError } from '@/api/client';
import type { CommitItem, FileChange, RepoPath, Root, StashEntry } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { showUntrackedConflict } from '@/features/branches/smartOperation';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useChanges } from '@/state/changes';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { BlockedDialog, blockedText } from './BlockedDialog';
import { reportApplied, settle } from './settle';
import { showSaved } from './shelfOps';
import { projectId, reloadStashes, useReveal, useStashes } from './store';

export const repoName = (root: Root) => getRepo(root)?.name ?? root;
const isMulti = () => useProject.getState().repos.length > 1;
export const stashRef = (e: Pick<StashEntry, 'index'>) => `stash@{${e.index}}`;

// ── 创建 ──

export interface PushOptions {
  message?: string;
  keepIndex?: boolean;
  includeUntracked?: boolean;
  paths?: Map<Root, RepoPath[]>;
}

const viewStashes = (): NotificationAction => ({ text: tr('View Git stashes', '查看 Git 贮藏'), run: () => showSaved('stash') });

export async function pushStash(roots: readonly Root[], o: PushOptions = {}): Promise<boolean> {
  const title = o.paths ? tr('Stashing Files', '正在贮藏文件') : tr('Stashing changes…', '正在贮藏更改…');
  const done: Root[] = [];
  const failed: { root: Root; message: string }[] = [];
  const alsoStaged = o.paths ? await otherStaged(o.paths) : [];
  await runTask(title, async (taskId) => {
    for (const root of roots) {
      try {
        const r = await rpc('stash.push', { root, message: o.message || undefined, keepIndex: o.keepIndex, includeUntracked: o.includeUntracked, paths: o.paths?.get(root), taskId });
        if (r.created) done.push(root);
      } catch (e) {
        const err = toRpcError(e);
        if (err.canceled) break;
        const lost = () => `${tr('Git would delete these untracked files. Stash untracked files as well, or move them away first:', 'Git 会删除以下未跟踪文件。请同时贮藏未跟踪文件，或先移到别处：')}\n${(err.details?.files ?? []).slice(0, 10).join('\n')}`;
        failed.push({ root, message: err.code === 'unmerged' ? tr('There are unresolved conflicts', '存在未解决的冲突') : err.code === 'pathOccupied' ? lost() : err.message });
      }
    }
  });
  await reloadStashes().catch(() => {});
  if (failed.length) {
    const names = failed.map((f) => repoName(f.root)).join(', ');
    notify({
      type: 'error',
      title: o.paths ? tr('Failed to Stash Files', '贮藏文件失败') : tr(`Failed to stash ${names}`, `贮藏 ${names} 失败`),
      content: failed.map((f) => (isMulti() ? `${repoName(f.root)}: ${f.message}` : f.message)).join('\n'),
    });
  }
  if (done.length) {
    const names = done.map(repoName).join(', ');
    notify({
      key: 'stash.created',
      content: isMulti() ? tr(`Files in ${names} stashed successfully`, `${names} 中的文件已成功贮藏`) : tr('Files stashed successfully', '文件已成功贮藏'),
      actions: [viewStashes()],
      sticky: false,
    });
    const first = useStashes.getState().entries?.find((e) => e.root === done[0]);
    if (first) useReveal.setState({ target: { kind: 'stash', id: first.hash } });
    const mixed = alsoStaged.filter((r) => done.includes(r));
    if (mixed.length && !getSettings().ui[STAGED_KEY])
      notify({
        type: 'warning',
        content: tr(
          `Staging area in ${mixed.map(repoName).join(', ')} contains modifications to other files that were saved to the stash`,
          `${mixed.map(repoName).join(', ')} 的暂存区中还有其他文件的修改，已一并保存到贮藏`,
        ),
        actions: [{ text: tr("Don't show again", '不再显示'), run: () => setUiState(STAGED_KEY, true) }],
      });
  } else if (!failed.length) notify({ content: tr('No local changes to save', '没有要保存的本地更改') });
  return !failed.length && done.length > 0;
}

const STAGED_KEY = 'doNotAsk.stash.stagedWarning';

/** git 会把暂存区整体存入贮藏：找出暂存了所选文件之外内容的仓库。 */
async function otherStaged(paths: Map<Root, RepoPath[]>): Promise<Root[]> {
  if (getSettings().ui[STAGED_KEY]) return [];
  try {
    const st = await rpc('stage.status', { project: projectId() });
    return st.filter((s) => paths.has(s.root) && s.staged.some((c) => !paths.get(s.root)!.includes(c.path))).map((s) => s.root);
  } catch {
    // 只影响一条附加提示。
    return [];
  }
}

export async function stashSelected(items: readonly CommitItem[]): Promise<void> {
  const paths = new Map<Root, RepoPath[]>();
  const add = (root: Root, p: RepoPath) => {
    const v = paths.get(root) ?? [];
    if (!v.includes(p)) v.push(p);
    paths.set(root, v);
  };
  for (const i of items) {
    add(i.root, i.path);
    if (i.oldPath) add(i.root, i.oldPath);
  }
  if (paths.size) await pushStash([...paths.keys()], { paths });
}

/** 所有有改动的仓库；没有改动的仓库 git 会直接返回“没有可保存的内容”，不必调用。 */
export async function stashSilently(): Promise<void> {
  const changed = new Set((useChanges.getState().snapshot?.changelists ?? []).flatMap((l) => l.changes.map((c) => c.root)));
  const roots = useProject.getState().repos.map((r) => r.root);
  await pushStash(changed.size ? roots.filter((r) => changed.has(r)) : roots);
}

// ── 应用 ──

export interface ApplyOptions {
  pop: boolean;
  reinstateIndex?: boolean;
}

const failedTitle = () => tr('Unstash failed', '取消贮藏失败');

async function afterConflicts({ root, index }: StashEntry): Promise<boolean> {
  if (!hasService('resolveConflicts')) return false;
  const ref = stashRef({ index });
  const labels = { description: tr(`Conflicts during unstashing ${ref}`, `取消贮藏 ${ref} 时发生冲突`), left: tr('Local changes', '本地更改'), right: tr('Changes from stash', '来自贮藏的更改') };
  const resolve = () => services.resolveConflicts([root], { labels });
  const key = `unstash.conflicts.${root}`;
  const resolved = await resolve();
  if (!resolved)
    notify({
      type: 'warning',
      key,
      title: tr('Conflicts were not resolved during unstash', '取消贮藏期间的冲突尚未解决'),
      content: tr('Unstash is not complete, you have unresolved merges in your working tree.', '取消贮藏尚未完成，工作树中有未解决的合并。'),
      sticky: true,
      actions: [{ text: tr('Resolve conflicts…', '解决冲突…'), run: async () => void ((await resolve()) && removeNotification(key)), keepOpen: true }],
    });
  return resolved;
}

function applyError(root: Root, e: unknown) {
  const err = toRpcError(e);
  if (err.code === 'indexConflict') notify({ type: 'error', title: tr('Unstash failed due to an index conflict', '由于索引冲突，取消贮藏失败'), content: err.message });
  else if (err.code === 'unmerged')
    notify({
      type: 'error',
      title: tr('Cannot Unstash Changes Now', '现在无法取消贮藏'),
      content: tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。'),
      actions: hasService('resolveConflicts') ? [{ text: tr('Resolve conflicts…', '解决冲突…'), run: async () => void (await services.resolveConflicts([root])) }] : undefined,
    });
  else if (err.code === 'notFound') notify({ type: 'warning', title: failedTitle(), content: tr('The stash no longer exists. The list was refreshed.', '该贮藏已不存在，列表已刷新。') });
  else notifyError(failedTitle(), err);
}

const success = () => notify({ key: 'stash.applied', content: tr('Stash successfully applied', '贮藏已成功应用') });

/** 工作区改动会被覆盖：git 没有改动任何文件，由用户先处理这些改动。 */
function blockedByLocal(root: Root, paths: readonly RepoPath[]) {
  const files = paths.map((path) => ({ root, path }));
  notify({ type: 'error', title: tr('Unstash Failed', '取消贮藏失败'), content: blockedText(), actions: [{ text: tr('View them', '查看更改'), keepOpen: true, run: () => void openDialog(BlockedDialog, { files }) }] });
  return false;
}

export async function applyStash(e: StashEntry, o: ApplyOptions): Promise<boolean> {
  try {
    const r = await runTask(o.pop ? tr(`Popping changes to '${repoName(e.root)}'…`, `正在将更改弹出到 “${repoName(e.root)}”…`) : tr('Unstashing…', '正在取消贮藏…'), (taskId) =>
      rpc('stash.apply', { root: e.root, hash: e.hash, pop: o.pop, reinstateIndex: o.reinstateIndex, taskId }),
    );
    await reloadStashes().catch(() => {});
    if (r.conflicts.length) return await afterConflicts(e);
    if (r.untracked.length) return showUntrackedConflict({ operation: 'unstash', files: [{ root: e.root, files: r.untracked }] }), false;
    if (r.localChanges.length) return blockedByLocal(e.root, r.localChanges);
    success();
    return true;
  } catch (err) {
    applyError(e.root, err);
    await reloadStashes().catch(() => {});
    return false;
  }
}

export async function stashToBranch(e: StashEntry, branch: string): Promise<boolean> {
  try {
    const r = await runTask(tr('Unstashing…', '正在取消贮藏…'), (taskId) => rpc('stash.branch', { root: e.root, hash: e.hash, branch, taskId }));
    await reloadStashes().catch(() => {});
    if (r.conflicts.length) return await afterConflicts(e);
    success();
    return true;
  } catch (err) {
    const x = toRpcError(err);
    const files = x.details?.files as RepoPath[] | undefined;
    if (x.code === 'untracked' && files) showUntrackedConflict({ operation: 'unstash', files: [{ root: e.root, files }] });
    else if (x.code === 'localChanges' && files) blockedByLocal(e.root, files);
    else applyError(e.root, err);
    await reloadStashes().catch(() => {});
    return false;
  }
}

export async function unstashAs(e: StashEntry): Promise<void> {
  const { UnstashDialog } = await import('./UnstashDialog');
  const r = await openDialog(UnstashDialog, { entry: e });
  if (!r) return;
  if (r.branch) await stashToBranch(e, r.branch);
  else await applyStash(e, r);
}

// ── 删除 ──

export async function dropStash(e: StashEntry): Promise<void> {
  const ref = stashRef(e);
  const ok = await confirm({ title: tr(`Remove Stash ${ref}?`, `移除贮藏 ${ref}？`), message: tr(`Do you want to remove ${ref}?\n"${e.message}"`, `要移除 ${ref} 吗？\n“${e.message}”`), okText: tr('Remove', '移除'), type: 'question' });
  if (!ok) return;
  try {
    await runTask(tr(`Removing Stash ${ref}…`, `正在移除贮藏 ${ref}…`), () => rpc('stash.drop', { root: e.root, hash: e.hash }));
  } catch (err) {
    notifyError(tr(`Remove Stash ${ref}?`, `移除贮藏 ${ref}`).replace(/\?$/, ''), err);
  }
  await reloadStashes().catch(() => {});
}

export async function clearStashes(root: Root): Promise<void> {
  const ok = await confirm({ title: tr('Remove All Stashes?', '移除所有贮藏？'), message: tr('Remove all stashes? This cannot be undone.', '移除所有贮藏？此操作无法撤销。') + (isMulti() ? `\n${repoName(root)}` : ''), okText: tr('Remove', '移除'), type: 'warning', danger: true });
  if (!ok) return;
  try {
    await runTask(tr('Clearing stashes…', '正在清除贮藏…'), () => rpc('stash.clear', { root }));
  } catch (err) {
    notifyError(tr('Clearing stashes…', '清除贮藏'), err);
  }
  await reloadStashes().catch(() => {});
}

// ── 应用所选文件 ──

/** “Cherry-Pick Selected Changes”：把贮藏中所选文件的改动应用到工作区，不影响贮藏本身。 */
export async function applyStashFiles(root: Root, hash: string, parent: string | null, files: readonly FileChange[]): Promise<void> {
  const title = tr('Cherry-Pick Selected Changes', '拣选所选更改');
  const project = projectId();
  try {
    const paths = [...new Set(files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])))];
    const { text } = await rpc('patch.create', { project, source: { kind: 'commitFiles', root, hash, parent, paths }, basePath: root });
    const parsed = await rpc('patch.parse', { project, text });
    // 补丁来自本仓库，路径就是仓库内路径，不用按同名文件猜测。
    const targets = parsed.map((f) => ({ index: f.index, target: { root, path: (f.oldPath ?? f.newPath)! }, strip: 0 }));
    const r = await runTask(title, (taskId) => rpc('patch.apply', { project, text, files: targets, taskId }));
    reportApplied(await settle(project, r, title));
  } catch (e) {
    notifyError(title, e);
  }
}
