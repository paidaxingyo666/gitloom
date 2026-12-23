/** 重置当前分支到指定提交。 */
import { rpc } from '@/api/client';
import type { CommitDetails, Hash, MultiRootResult, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { activeRepo } from '@/state/project';
import { runTask } from '@/state/tasks';
import { askSmartOperation } from '../branches/smartOperation';
import { exclusive, isMulti, repoName, reportRestore } from './common';
import { ResetDialog } from './ResetDialog';
import type { ResetChoice, ResetMode } from './ResetDialog';

const failedTitle = () => tr('Reset failed', '重置失败');

/** others：同时重置的其他仓库，每个仓库一个提交。 */
export async function resetTo(root: Root, hash: Hash, others: { root: Root; hash: Hash }[] = []): Promise<void> {
  let commits: CommitDetails[];
  try {
    commits = await rpc('log.details', { commits: [{ root, hash }, ...others] });
  } catch (e) {
    notifyError(failedTitle(), e);
    return;
  }
  if (!commits.length) return;
  const c = await openDialog(ResetDialog, { root, commits });
  if (c) await reset(c);
}

export async function resetHead(): Promise<void> {
  const root = activeRepo()?.root;
  if (!root) return;
  const c = await openDialog(ResetDialog, { root });
  if (c) await reset(c);
}

async function reset({ items, mode }: ResetChoice): Promise<void> {
  const call = (list: ResetChoice['items'], m: ResetMode, saveChanges = false) =>
    exclusive(list.map((i) => i.root), () => runTask(tr('Git Reset', 'Git 重置'), (taskId) => rpc('rewrite.reset', { items: list, mode: m, saveChanges, taskId }), { cancellable: false }));
  try {
    const first = await call(items, mode);
    if (!first) return;
    const all: MultiRootResult[] = [{ ...first, localChanges: [] }];
    // 被本地改动挡住的仓库逐个询问，互不影响。
    for (const blocked of first.localChanges) {
      const choice = await askSmartOperation({ operation: 'reset', files: [blocked], allowForce: true, forceText: tr('Hard Reset', '硬重置') });
      if (!choice) continue;
      const item = items.filter((i) => i.root === blocked.root);
      const r = choice === 'smart' ? await call(item, mode, true) : await call(item, 'hard');
      if (r) all.push(r);
    }
    const succeeded = all.flatMap((r) => r.succeeded);
    const failed = new Map<Root, string[]>();
    const add = (root: Root, ...text: string[]) => failed.set(root, [...(failed.get(root) ?? []), ...text]);
    for (const r of all) {
      for (const e of r.errors) add(e.root, e.message.trim());
      for (const f of r.localChanges) add(f.root, ...f.files);
      for (const f of r.untracked) add(f.root, tr('Untracked files would be overwritten. Move, delete or commit them first:', '以下未跟踪文件会被覆盖，请先移走、删除或提交：'), ...f.files);
      for (const root of r.unmerged) add(root, tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。'));
    }
    if (failed.size) {
      const texts = [...failed].map(([root, problems]) => (succeeded.length ? tr(`but failed for ${repoName(root)}:`, `但 ${repoName(root)} 失败：`) : isMulti() ? `${repoName(root)}:` : '') + `\n${problems.join('\n')}`);
      notify({
        type: 'error',
        title: succeeded.length ? tr('Reset partially failed', '重置部分失败') : failedTitle(),
        content: ((succeeded.length ? `${tr(`Reset was successful for ${succeeded.map(repoName).join(', ')}`, `${succeeded.map(repoName).join('、')} 重置成功，`)}\n` : '') + texts.join('\n')).trim(),
      });
    } else if (succeeded.length) notify({ title: tr('Reset successful', '重置成功') });
    for (const r of all) await reportRestore('reset', '重置', r.restoreConflicts);
  } catch (e) {
    notifyError(failedTitle(), e);
  }
}
