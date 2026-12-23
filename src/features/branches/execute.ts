/** 多仓库写操作的公共流程：智能处理、致命错误、部分成功后的回滚。 */
import { rpc } from '@/api/client';
import type { FileId, MultiRootResult, RepoPath, Root, RootError } from '@/api/contract';
import { rootErrorMessage } from '@/api/errorMessage';
import { hasService } from '@/app/serviceUtil';
import { type Written, errorLines, rollback, skippedText } from '@/features/shelf/settle';
import { showSaved } from '@/features/shelf/shelfOps';
import { reportIndexOnly, restoredWithConflicts } from '@/features/sync/savedChanges';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey } from '@/state/changes';
import { notify, notifyError } from '@/state/notifications';
import { currentProject, getRepo, reloadRepos, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { askSmartOperation, askUntrackedRollback, operationZh, showUntrackedConflict } from './smartOperation';

export type RetryMode = 'smart' | 'force';

export interface SettleOptions {
  /** 发起操作的项目；缺省为当前项目。询问期间可能换项目，搁置只能从原项目取回。 */
  project?: string;
  /** 小写英文操作名，用于对话框文案。 */
  operation: string;
  errorTitle: string;
  allowForce?: boolean;
  /** 已有仓库成功、后面的失败时，询问回滚的说明与做法；不给则不询问。 */
  rollback?: { proposal: string; run: (r: MultiRootResult) => Promise<void> };
}

/** 重试后的合并：成功与回滚依据累积，问题列表以最后一次为准。 */
export function mergeResults(a: MultiRootResult, b: MultiRootResult): MultiRootResult {
  const known = new Set(a.previous.map((p) => p.root));
  return {
    ...b,
    succeeded: [...new Set([...a.succeeded, ...b.succeeded])],
    skipped: [...new Set([...a.skipped, ...b.skipped])],
    conflicts: [...new Set([...a.conflicts, ...b.conflicts])],
    restoreConflicts: [...a.restoreConflicts, ...b.restoreConflicts],
    previous: [...a.previous, ...b.previous.filter((p) => !known.has(p.root))],
  };
}

const nameOf = (root: Root) => getRepo(root)?.name ?? root;

/** 多仓库时每条错误前标出仓库名。 */
export function errorText(errors: RootError[]): string {
  const multi = useProject.getState().repos.length > 1;
  return errors.map((e) => (multi ? `${nameOf(e.root)}: ${rootErrorMessage(e)}` : rootErrorMessage(e))).join('\n');
}

/** 需要用户决定是否回滚的失败；没有仓库成功时只是普通错误通知。 */
async function fatal(o: SettleOptions, r: MultiRootResult, message: string) {
  if (!r.succeeded.length || !o.rollback) {
    notify({ type: 'error', title: o.errorTitle, content: message });
    return;
  }
  const multiple = r.succeeded.length > 1;
  const done = tr(
    `However, ${o.operation} has succeeded for the following ${multiple ? 'repositories' : 'repository'}:`,
    `但是，以下仓库已${operationZh(o.operation)}成功：`,
  );
  const ok = await confirm({
    type: 'error',
    title: o.errorTitle,
    message: [message, done, r.succeeded.map(nameOf).join('\n'), o.rollback.proposal].filter(Boolean).join('\n\n'),
    okText: tr('Rollback', '回滚'),
    cancelText: tr("Don't Rollback", '不回滚'),
  });
  if (ok) await o.rollback.run(r);
}

export function notifyUnmerged(operation: string, roots: Root[]) {
  const zh = operationZh(operation);
  notify({
    type: 'error',
    title: tr(`Cannot ${operation} because of unmerged files`, `因存在未合并文件而无法${zh}`),
    content: tr(
      `You need to resolve all merge conflicts before ${operation}.\nAfter resolving conflicts do not forget to commit your files to the current branch before switching to another branch.`,
      `${zh}前必须解决所有合并冲突。\n解决后请先把文件提交到当前分支，再切换到其他分支。`,
    ),
    actions: hasService('resolveConflicts') ? [{ text: tr('Resolve conflicts…', '解决冲突…'), run: async () => void (await services.resolveConflicts(roots)) }] : undefined,
  });
}

/** 取回智能操作搁置的更改，返回是否全部恢复；跳过或失败的文件留在搁置中，撤回时整份保留。 */
async function unshelveSaved(project: string, id: string): Promise<boolean> {
  const r = await runTask(tr('Restoring local changes…', '正在恢复本地更改…'), (taskId) => rpc('shelf.unshelve', { project, id, removeApplied: false, taskId }));
  const errors = r.errors.filter((e) => e.reason !== 'index' && e.reason !== 'changelist');
  // 内容已经放回，只是归属或暂存区没有更新：不算失败，但要让用户知道。
  const soft = r.errors.filter((e) => !errors.includes(e));
  if (soft.length) {
    const kept = soft.some((e) => e.reason === 'index') && tr('Staged content that differs from the working tree is kept in a separate shelf whose name ends with “(index)”.', '与工作树不同的暂存内容已另存为名称以“(index)”结尾的搁置。');
    notify({ type: 'warning', title: tr('Local changes were not fully restored', '本地更改未完全恢复'), content: [errorLines(soft), kept].filter(Boolean).join('\n'), actions: kept ? [{ text: tr('View saved changes…', '查看已保存的更改…'), run: () => showSaved('shelf') }] : undefined });
  }
  const left = new Set([...r.conflicts, ...errors.flatMap((e) => (e.files ?? []).map((path) => ({ root: e.root, path })))].map(fileKey));
  const written: Written[] = [];
  const titles = { left: tr('Current version', '当前版本'), right: tr('Uncommitted changes from the shelf', '搁置中的未提交更改') };
  const merged = r.conflicts.length ? await services.resolvePatchConflicts(r.conflicts, titles, (c, hash) => {
    left.delete(fileKey(c));
    written.push({ root: c.root, path: c.path, hash });
  }) : 'resolved';
  const kept = (skipped: FileId[]) => void (skipped.length && notify({ type: 'warning', title: tr('Some files were not rolled back', '部分文件未回滚'), content: skippedText(skipped) }));
  if (merged === 'rollback' && (await rollback(project, r.snapshot, written, kept))) return false;
  if (!left.size && !errors.length) {
    await rpc('shelf.markApplied', { project, id });
    return true;
  }
  const shelf = (await rpc('shelf.list', { project })).find((s) => s.id === id);
  const files = (shelf?.changes ?? []).map(({ root, path }) => ({ root, path })).filter((f) => !left.has(fileKey(f)));
  if (files.length) await rpc('shelf.markApplied', { project, id, files });
  return false;
}

/** 智能操作结束时本地更改与新内容冲突：先引导合并，仍未恢复则留下入口。 */
export async function settleRestoreConflicts(project: string, items: MultiRootResult['restoreConflicts']) {
  for (const c of reportIndexOnly(items)) {
    let done = false;
    const stash = c.savedAs === 'stash';
    const conflicted = await restoredWithConflicts(c);
    try {
      if (stash) done = conflicted && hasService('resolveConflicts') && (await services.resolveConflicts([c.root], { reversed: true }));
      else if (c.shelfId && hasService('resolvePatchConflicts')) {
        done = await unshelveSaved(project, c.shelfId);
      }
    } catch (e) {
      notifyError(tr('Could not restore local changes', '无法恢复本地更改'), e);
    }
    if (done && !stash) continue;
    notify({
      type: 'warning',
      title: done ? tr('Local changes were restored', '本地更改已恢复') : tr('Local changes were not restored', '本地更改未恢复'),
      content: done
        ? tr('The stash was kept because of conflicts. You can drop it now.', '由于发生过冲突，贮藏仍然保留，现在可以将其删除。')
        : conflicted
          ? tr('Your uncommitted changes were saved to stash.\nUnstash is not complete, you have unresolved merges in your working tree\nResolve conflicts and drop the stash.', '未提交的更改已保存到贮藏。\n取消贮藏尚未完成，工作树中还有未解决的合并。\n请解决冲突后删除该贮藏。')
          : stash
            ? tr('Your uncommitted changes were saved to stash.', '未提交的更改已保存到贮藏。')
            : tr('Your uncommitted changes were saved to shelf.', '未提交的更改已保存到搁置。'),
      actions: [{ text: tr('View saved changes…', '查看已保存的更改…'), run: () => showSaved(c.savedAs) }],
    });
  }
}

const describeFiles = (list: { root: Root; files: RepoPath[] }[]) => list.flatMap((l) => l.files).slice(0, 20).join('\n');

/**
 * 处理一次多仓库执行的结果；需要时经用户同意后用 retry 重试。retry 只应处理尚未成功且未跳过的仓库。
 * 返回累计结果，ok 表示全部仓库都完成（可能有跳过）。
 */
export async function settle(first: MultiRootResult, retry: ((mode: RetryMode) => Promise<MultiRootResult>) | undefined, o: SettleOptions): Promise<{ ok: boolean; result: MultiRootResult }> {
  let r = first;
  const project = o.project ?? currentProject().id;
  const end = async (ok: boolean) => {
    await settleRestoreConflicts(project, r.restoreConflicts);
    return { ok, result: r };
  };
  while (retry && r.localChanges.length) {
    const mode = await askSmartOperation({ operation: o.operation, files: r.localChanges, allowForce: o.allowForce ?? false });
    if (!mode) {
      // 单仓库取消不产生任何通知。
      if (r.succeeded.length) await fatal(o, r, '');
      return end(false);
    }
    r = mergeResults(r, await retry(mode));
  }
  if (r.localChanges.length) {
    await fatal(o, r, `${tr('Your local changes to the following files would be overwritten:', '以下文件的本地更改将被覆盖：')}\n${describeFiles(r.localChanges)}`);
    return end(false);
  }
  if (r.unmerged.length) {
    if (r.succeeded.length && o.rollback) await fatal(o, r, tr(`Cannot ${o.operation} because of unmerged files`, `因存在未合并文件而无法${operationZh(o.operation)}`));
    else notifyUnmerged(o.operation, r.unmerged);
    return end(false);
  }
  if (r.untracked.length) {
    if (r.succeeded.length && o.rollback) {
      if (await askUntrackedRollback({ operation: o.operation, files: r.untracked, proposal: o.rollback.proposal })) await o.rollback.run(r);
    } else showUntrackedConflict({ operation: o.operation, files: r.untracked });
    return end(false);
  }
  const done = new Set(r.succeeded);
  const side = r.errors.filter((e) => done.has(e.root));
  const failed = r.errors.filter((e) => !done.has(e.root));
  if (side.length) notify({ type: 'warning', title: tr('Completed with problems', '已完成，但有问题'), content: errorText(side) });
  if (failed.length) {
    if (!failed.every((e) => e.reason === 'canceled') || r.succeeded.length) await fatal(o, r, errorText(failed));
    return end(false);
  }
  if (r.conflicts.length) return end(hasService('resolveConflicts') ? await services.resolveConflicts(r.conflicts) : false);
  return end(true);
}

/** 执行并处理结果。run 收到的 roots 已去掉完成与跳过的仓库。 */
export async function runMulti(
  roots: Root[],
  progress: string,
  run: (roots: Root[], mode: 'normal' | RetryMode, taskId: string) => Promise<MultiRootResult>,
  o: SettleOptions,
): Promise<{ ok: boolean; result: MultiRootResult } | null> {
  const project = currentProject().id;
  const finished = new Set<Root>();
  const step = async (mode: 'normal' | RetryMode) => {
    const left = roots.filter((r) => !finished.has(r));
    const r = await runTask(progress, (taskId) => run(left, mode, taskId));
    [...r.succeeded, ...r.skipped].forEach((x) => finished.add(x));
    // 后续步骤与通知要用到最新的分支信息，不等文件监听。
    if (r.succeeded.length) await reloadRepos();
    return r;
  };
  try {
    return await settle(await step('normal'), step, { project, ...o });
  } catch (e) {
    notifyError(o.errorTitle, e);
    return null;
  }
}

/** 仓库没有完成（或完成但有问题）的原因；失败可能记在任何一个列表里，只有 succeeded 可靠。没有问题返回空串。 */
export function problemOf(root: Root, r: MultiRootResult): string {
  const files = (list: { root: Root; files: RepoPath[] }[]) => list.filter((x) => x.root === root).flatMap((x) => x.files);
  const listed = (text: string, all: RepoPath[]) => all.length > 0 && [text, ...all.slice(0, 20), ...(all.length > 20 ? ['…'] : [])].join('\n');
  const text = [
    ...r.errors.filter((e) => e.root === root).map(rootErrorMessage),
    listed(tr('Your local changes to the following files would be overwritten:', '以下文件的本地更改将被覆盖：'), files(r.localChanges)),
    listed(tr('Untracked files would be overwritten:', '以下未跟踪文件将被覆盖：'), files(r.untracked)),
    r.unmerged.includes(root) && tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。'),
  ].filter(Boolean).join('\n');
  return text || (r.succeeded.includes(root) ? '' : tr('Not completed', '未完成'));
}

/** 回滚的结果通知：全部仓库都完成才算成功，否则列出没有回滚的仓库与原因。 */
export function notifyRollback(roots: Root[], r: MultiRootResult, done: string) {
  const failed = roots.flatMap((root) => ((p) => (p ? [`${nameOf(root)}: ${p}`] : []))(problemOf(root, r)));
  if (failed.length) notify({ type: 'error', title: tr('Error during rollback', '回滚时出错'), content: failed.join('\n') });
  else notify({ title: tr('Rollback successful', '回滚成功'), content: done });
}

/** 恢复到操作之前的位置；deleteBranch 为本次新建的分支。 */
export async function rollbackCheckout(r: MultiRootResult, deleteBranch?: string) {
  const done = new Set(r.succeeded);
  const previous = r.previous.filter((p) => done.has(p.root));
  const project = currentProject().id;
  try {
    const b = await runTask(tr('Rolling back…', '正在回滚…'), (taskId) => rpc('branch.rollbackCheckout', { previous, deleteBranch, taskId }));
    await reloadRepos();
    await settleRestoreConflicts(project, b.restoreConflicts);
    notifyRollback(previous.map((p) => p.root), b, previous.map((p) => `${nameOf(p.root)}: ${p.branch ?? p.hash?.slice(0, 8) ?? ''}`).join('\n'));
  } catch (e) {
    notifyError(tr('Error during rollback', '回滚时出错'), e);
  }
}
