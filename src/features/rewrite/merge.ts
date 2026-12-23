/** 合并：对话框入口与分支菜单入口。 */
import { rpc, toRpcError } from '@/api/client';
import type { Commands, Root, UpdateResult } from '@/api/contract';
import { rootErrorMessage } from '@/api/errorMessage';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { currentProject, getRepo, useProject } from '@/state/project';
import { getSettings } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { forgetNoCommit, openCommitIn, rememberNoCommit, staysUncommitted } from '../sync/common';
import { notifyRollback, notifyUnmerged } from '../branches/execute';
import { askSmartOperation, showUntrackedConflict } from '../branches/smartOperation';
import { abortNow, abortOperation } from './abort';
import { branchText, clearOp, compact, exclusive, inRepo, isMulti, opKey, pendingMessage, reportRestore, repoName, resolveConflicts, restoreSaved, showFiles, stateOf, viewSaved } from './common';
import { MergeDialog } from './MergeDialog';

type MergeResult = Commands['merge.start']['result'];
type MergeArgs = Omit<Commands['merge.start']['args'], 'taskId' | 'mode'>;

/** 用户选了合并后自己提交。 */
const stays = (options?: string[]) => !!options?.some((o) => o === '--no-commit' || o === '--squash');

async function call(args: MergeArgs, mode: 'normal' | 'smart') {
  const r = await exclusive(args.roots, () => runTask(tr(`Merging ${args.ref}…`, `正在合并 ${args.ref}…`), (taskId) => rpc('merge.start', { ...args, mode, taskId })));
  for (const root of r?.conflicts ?? []) await rememberNoCommit(root, stays(args.options));
  return r;
}

const errorText = (r: Pick<MergeResult, 'errors'>) => r.errors.map((e) => (isMulti() ? `${repoName(e.root)}: ` : '') + rootErrorMessage(e)).join('\n');

/** 按暂存区现状提交合并结果，不会带上无关的本地改动。 */
async function commitMerge(project: string, root: Root): Promise<void> {
  // 用户可能已在冲突对话框之外自行提交。
  if ((await stateOf(root)) !== 'merging') return;
  const message = (await pendingMessage(project, root)) || `Merge branch '${getRepo(root)?.branch ?? 'HEAD'}' of ${repoName(root)} with conflicts.`;
  const r = await rpc('stage.commit', { project, roots: [root], message, options: { amend: false, signOff: false, noVerify: !getSettings().git.runHooks } });
  if (r.errors.length) throw Object.assign(new Error(r.errors[0].message), { code: r.errors[0].reason ?? 'git' });
}

function notifyConflicts(project: string, root: Root, title: string, savedAs?: 'stash' | 'shelf') {
  notify({
    type: 'warning',
    key: opKey(root),
    title: title + inRepo(root),
    content: tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。'),
    sticky: true,
    actions: compact([
      { text: tr('Resolve…', '解决…'), keepOpen: true, run: async () => void (await finishConflicts(root, title, project)) },
      { text: tr('Abort Merge', '中止合并'), keepOpen: true, run: () => abortOperation(root) },
      viewSaved(savedAs),
    ]),
  });
}

/** --squash 没有合并状态可供仓库监听清除“不提交”的记录，处理完就清掉，免得留给之后的合并。 */
async function stillMerging(root: Root): Promise<boolean> {
  const merging = (await stateOf(root)) === 'merging';
  if (!merging) forgetNoCommit(root);
  return merging;
}

/** 打开冲突对话框；全部解决则提交合并并放回本地改动，否则留下通知。返回合并是否完成。解决冲突可能很久，期间换了项目也只在 project 中提交。 */
async function finishConflicts(root: Root, title: string, project = currentProject().id): Promise<boolean> {
  if (!(await resolveConflicts(root))) {
    if (await stillMerging(root)) notifyConflicts(project, root, title, (await rpc('rewrite.savedChanges', { root }).catch(() => []))[0]?.savedAs);
    return false;
  }
  clearOp(root);
  if (await staysUncommitted(root)) {
    await stillMerging(root);
    openCommitIn(project);
    return true;
  }
  try {
    const done = await exclusive([root], async () => {
      await commitMerge(project, root);
      await restoreSaved(root, 'merge', '合并');
      return true;
    });
    return !!done;
  } catch (e) {
    notifyError(tr('Git merge failed', 'Git 合并失败') + inRepo(root), e);
    return false;
  }
}

/** 所有仓库都没有新提交、已快进或已合并时的“收到了什么”，格式与更新项目一致。 */
async function showReceived(roots: Root[], before: Map<Root, string>) {
  if (!hasService('showUpdateResult')) {
    notify({ title: tr('Merge successful', '合并成功') });
    return;
  }
  const updated: UpdateResult['updated'] = [];
  for (const root of roots) {
    const from = before.get(root);
    const info = await rpc('repo.info', { root });
    if (!from || !info.head || info.head === from) continue;
    const cmp = await rpc('branch.compare', { root, a: from, b: info.head });
    updated.push({ root, branch: info.branch ?? '', from, to: info.head, commits: cmp.onlyInB, files: cmp.files.length });
  }
  services.showUpdateResult({ updated, upToDate: roots.filter((r) => !updated.some((u) => u.root === r)), skipped: [], conflicts: [], errors: [], restoreConflicts: [] });
}

export async function openMergeDialog(root?: Root): Promise<void> {
  const { repos, activeRoot } = useProject.getState();
  const idle = (r: { state: string }) => r.state === 'normal' || r.state === 'detached';
  const initial = root ?? (repos.find((r) => r.root === activeRoot && idle(r)) ?? repos.find(idle) ?? repos[0])?.root;
  if (!initial) return;
  const project = currentProject().id;
  const c = await openDialog(MergeDialog, { root: initial });
  if (!c) return;
  const failed = tr('Git merge failed', 'Git 合并失败') + inRepo(c.root);
  const head = getRepo(c.root)?.head;
  const before = new Map(head ? [[c.root, head]] : []);
  try {
    const r = await call({ roots: [c.root], ref: c.ref, options: c.options, message: c.message }, 'normal');
    if (!r) return;
    if (r.localChanges.length) {
      const title = tr('Git Merge Failed', 'Git 合并失败') + inRepo(c.root);
      const files = r.localChanges[0].files;
      const stash = getSettings().git.saveChangesPolicy === 'stash';
      notify({
        type: 'error',
        title,
        content: tr(
          `Your local changes will be overwritten by merge.\nCommit, ${stash ? 'stash' : 'shelve'}, or revert them to proceed.`,
          `本地更改会被合并覆盖。\n请先提交、${stash ? '贮藏' : '搁置'}或还原它们。`,
        ),
        actions: compact([showFiles(c.root, files, title, tr('View them', '查看'))]),
      });
    } else if (r.untracked.length) showUntrackedConflict({ operation: 'merge', files: r.untracked });
    else if (r.unmerged.length) notifyUnmerged('merge', r.unmerged);
    else if (r.conflicts.length) {
      // 等用户提交的合并还没有新提交，不能报告为“已是最新”。
      if ((await finishConflicts(c.root, tr('Pending Unresolved conflicts', '存在未解决的冲突'), project)) && !stays(c.options))
        await showReceived([c.root], before);
    } else if (r.errors.length) notify({ type: 'error', title: failed, content: errorText(r) });
    else if (r.pendingCommit.length) {
      const message = await pendingMessage(project, c.root).catch(() => '');
      if (hasService('openCommit')) openCommitIn(project, message);
      else notify({ title: tr('The merge result is staged and waiting to be committed', '合并结果已暂存，等待提交') });
    } else await showReceived([c.root], before);
  } catch (e) {
    notifyError(failed, e);
  }
}

/** 未受保护的本地分支合并后可以顺手删除。 */
function deleteAction(roots: Root[], ref: string) {
  const local = roots.every((root) => getRepo(root)?.localBranches.some((b) => b.name === ref) && getRepo(root)?.branch !== ref);
  if (!local || isProtected(ref)) return false;
  return {
    text: tr(`Delete ${ref}`, `删除 ${ref}`),
    run: async () => {
      const failedTitle = tr(`Branch ${ref} was not deleted`, `未删除分支 ${ref}`);
      try {
        const r = await rpc('branch.delete', { roots, name: ref, force: false });
        if (r.errors.length) notify({ type: 'error', title: failedTitle, content: errorText(r) });
        if (r.deleted.length)
          notify({
            title: tr(`Deleted Branch: ${ref}`, `已删除分支：${ref}`),
            actions: [
              {
                text: tr('Restore', '恢复'),
                run: async () => {
                  try {
                    await rpc('branch.restore', { items: r.deleted.map((d) => ({ root: d.root, name: ref, hash: d.hash, upstream: d.upstream })) });
                  } catch (e) {
                    notifyError(tr(`Could not restore branch ${ref}`, `无法恢复分支 ${ref}`), e);
                  }
                },
              },
            ],
          });
      } catch (e) {
        notifyError(failedTitle, e);
      }
    },
  };
}

function isProtected(branch: string): boolean {
  return getSettings().git.protectedBranches.some((p) => {
    try {
      return new RegExp(`^(?:${p})$`).test(branch);
    } catch {
      return p === branch;
    }
  });
}

/** 分支菜单的 “Merge {0} into {1}”：直接执行，可跨仓库，支持智能合并与失败回滚。 */
export async function mergeBranch(roots: Root[], ref: string): Promise<void> {
  const failed = tr(`Could Not Merge ${ref}`, `无法合并 ${ref}`);
  const project = currentProject().id;
  const into = [...new Set(roots.map(branchText))].join(', ');
  const succeeded: Root[] = [];
  const upToDate: Root[] = [];
  const conflicts = new Set<Root>();
  const previous = new Map<Root, string>();
  const after = new Map<Root, { head: string | null; branch: string | null }>();
  let left = roots;
  let mode: 'normal' | 'smart' = 'normal';
  try {
    for (;;) {
      const r = await call({ roots: left, ref }, mode);
      if (!r) return;
      succeeded.push(...r.succeeded);
      upToDate.push(...r.upToDate);
      r.conflicts.forEach((c) => conflicts.add(c));
      for (const p of r.previous) if (p.hash && !previous.has(p.root)) previous.set(p.root, p.hash);
      // 询问是否回滚时用户可能切换分支或新增提交，记下此刻的位置供后端核对。
      for (const root of r.succeeded) after.set(root, await rpc('repo.info', { root }).catch(() => ({ head: null, branch: null })));
      await reportRestore('merge', '合并', r.restoreConflicts);
      const done = new Set([...succeeded, ...upToDate, ...conflicts, ...r.skipped]);
      left = left.filter((x) => !done.has(x));
      if (r.localChanges.length) {
        // 只有用户同意保存本地改动才重试；拒绝时走失败回滚。
        const choice = await askSmartOperation({ operation: 'merge', files: r.localChanges, allowForce: false });
        if (choice === 'smart') {
          mode = 'smart';
          continue;
        }
        await offerRollback(project, succeeded, conflicts, upToDate, previous, after, null);
        return;
      }
      if (r.untracked.length) {
        showUntrackedConflict({ operation: 'merge', files: r.untracked });
        await offerRollback(project, succeeded, conflicts, upToDate, previous, after, null);
        return;
      }
      if (r.unmerged.length) {
        notifyUnmerged('merge', r.unmerged);
        await offerRollback(project, succeeded, conflicts, upToDate, previous, after, null);
        return;
      }
      if (r.errors.length) {
        const text = errorText(r);
        if (!(await offerRollback(project, succeeded, conflicts, upToDate, previous, after, { title: failed, text }))) notify({ type: 'error', title: failed, content: text });
        return;
      }
      break;
    }
  } catch (e) {
    if (!toRpcError(e).canceled) notifyError(failed, e);
    return;
  }
  let complete = true;
  for (const root of conflicts) if (!(await finishConflicts(root, tr(`${ref} Merged with Conflicts`, `${ref} 已合并但存在冲突`), project))) complete = false;
  if (!complete) return;
  if (succeeded.every((r) => upToDate.includes(r)) && !conflicts.size) notify({ title: tr('Already up to date', '已是最新') });
  else notify({ title: tr(`Merged ${ref} to ${into}`, `已将 ${ref} 合并到 ${into}`), actions: compact([deleteAction(roots, ref)]) });
}

/** 部分仓库已合并而后面的失败：询问是否回到合并前。没有可回滚的仓库时返回 false。 */
async function offerRollback(project: string, succeeded: Root[], conflicts: Set<Root>, upToDate: Root[], previous: Map<Root, string>, after: Map<Root, { head: string | null; branch: string | null }>, error: { title: string; text: string } | null): Promise<boolean> {
  const merged = succeeded.filter((r) => !upToDate.includes(r));
  const all = [...merged, ...conflicts];
  if (!all.length) return false;
  const names = all.map(repoName).join('\n');
  const ok = await confirm({
    title: error?.title ?? tr('Merge Was Not Completed', '合并未完成'),
    message:
      (error ? `${error.text}\n\n` : '') +
      tr(
        `${error ? 'However, the' : 'The'} merge has succeeded for the following repositories:\n${names}\nYou may rollback (reset to the commit before merging) not to let branches diverge.`,
        `${error ? '但' : ''}以下仓库已合并：\n${names}\n可以回滚（重置到合并前的提交），避免各仓库的分支分叉。`,
      ),
    okText: tr('Rollback', '回滚'),
    cancelText: tr('Do Not Rollback', '不回滚'),
    type: 'warning',
  });
  if (!ok) {
    for (const root of conflicts) await finishConflicts(root, tr('Pending Unresolved conflicts', '存在未解决的冲突'), project);
    return true;
  }
  for (const root of conflicts) await abortNow(root, 'merge');
  // keep 模式：合并之后若又改动过文件，回滚不会丢掉这些改动。
  const items = merged.flatMap((root) => {
    const [target, now] = [previous.get(root), after.get(root)];
    return target && now?.head ? [{ root, target, expectedHead: now.head, expectedBranch: now.branch }] : [];
  });
  if (!merged.length) return true;
  try {
    const r = await exclusive(merged, () => rpc('rewrite.reset', { items, mode: 'keep', saveChanges: true }));
    if (r) {
      await reportRestore('rollback', '回滚', r.restoreConflicts);
      notifyRollback(merged, r, merged.map(repoName).join('\n'));
    }
  } catch (e) {
    notifyError(tr('Error during rollback', '回滚时出错'), e);
  }
  return true;
}

/** 继续一次停在冲突处的合并：解决剩余冲突并提交。 */
export const finishMergeOf = (root: Root): Promise<boolean> => finishConflicts(root, tr('Pending Unresolved conflicts', '存在未解决的冲突'));
