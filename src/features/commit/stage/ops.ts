/** 暂存区模式的文件操作。 */
import { rpc, toRpcError } from '@/api/client';
import type { FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError } from '@/state/notifications';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { uniqueFiles } from '../files';
import { reloadStage, useStage } from './store';

async function run(title: string, failed: string, fn: () => Promise<unknown>) {
  try {
    await runTask(title, fn, { cancellable: false });
  } catch (e) {
    notifyError(failed, e);
  }
  await reloadStage().catch((e) => notifyError(tr('Failed to read the staging area', '读取暂存区失败'), e));
}

const STAGING = () => tr('Staging Files…', '正在暂存文件…');
const STAGE_FAILED = () => tr('Failed to Stage Files', '暂存文件失败');

/** 重命名须带上原路径，否则索引里只更新一半。 */
type Named = FileId & { oldPath?: string };
const paths = (files: readonly Named[]) => uniqueFiles(files.flatMap((f) => (f.oldPath ? [f, { root: f.root, path: f.oldPath }] : [f])));

export const stageFiles = (files: readonly Named[]) => run(STAGING(), STAGE_FAILED(), () => rpc('stage.add', { files: paths(files) }));
export const stagePathsOnly = (files: readonly FileId[]) => run(STAGING(), STAGE_FAILED(), () => rpc('stage.addIntent', { files: uniqueFiles(files) }));
export const unstageFiles = (files: readonly Named[]) => run(tr('Unstaging Files…', '正在取消暂存文件…'), tr('Failed to Unstage Files', '取消暂存文件失败'), () => rpc('stage.unstage', { files: paths(files) }));

export const stageAllTracked = () => {
  const files = (useStage.getState().statuses ?? []).flatMap((s) => s.unstaged.map((c) => ({ root: s.root, path: c.path, oldPath: c.oldPath })));
  return files.length ? stageFiles(files) : Promise.resolve();
};

/** 用暂存区内容覆盖工作区。IDEA 不确认直接丢弃，这里没有 Local History 兜底，因此先确认。 */
export async function rollbackUnstaged(files: readonly FileId[]): Promise<void> {
  if (!files.length) return;
  const n = files.length;
  const ok = await confirm({
    title: tr('Rollback', '回滚'),
    message: n === 1 ? tr(`Discard unstaged changes in ${files[0].path}?`, `放弃 ${files[0].path} 中未暂存的更改？`) : tr(`Discard unstaged changes in ${n} files?`, `放弃 ${n} 个文件中未暂存的更改？`),
    okText: tr('Rollback', '回滚'),
    type: 'warning',
    danger: true,
  });
  if (!ok) return;
  const failed = tr('Failed to Rollback Files', '回滚文件失败');
  try {
    await runTask(tr('Rolling Back Files…', '正在回滚文件…'), () => rpc('stage.revert', { files: uniqueFiles(files) }), { cancellable: false });
  } catch (e) {
    if (toRpcError(e).code === 'intentToAdd') notify({ type: 'warning', title: failed, content: tr('Files staged without content cannot be rolled back. Unstage or delete them instead.', '仅暂存了路径的文件无法回滚，请改为取消暂存或删除。') });
    else notifyError(failed, e);
  }
  await reloadStage().catch((e) => notifyError(tr('Failed to read the staging area', '读取暂存区失败'), e));
}
