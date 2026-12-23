/** 应用补丁的执行过程：覆盖确认、映射到仓库内的位置与收尾。 */
import { rpc } from '@/api/client';
import type { FileId, ShelvedList } from '@/api/contract';
import { tr } from '@/i18n';
import { isWindows } from '@/platform';
import { fileKey } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { type Row, resultOf } from './applyRows';
import { type Settled, reportApplied, settle } from './settle';
import { unshelve } from './shelfOps';
import { fileId, reloadShelves } from './store';

const list = (paths: readonly string[]) => paths.slice(0, 15).join('\n') + (paths.length > 15 ? '\n…' : '');

/** 要新建的文件已存在时询问；返回 null 表示放弃。 */
export async function confirmOverwrite(rows: readonly Row[]): Promise<Set<number> | null> {
  const taken = rows.filter((r) => r.file.status === 'added' && r.state === 'conflict');
  if (!taken.length) return new Set();
  const ok = await confirm({
    title: tr('Overwrite Existing Files', '覆盖现有文件'),
    message: `${taken.length === 1 ? tr('The following file should be created by patch, but it already exists.\nDo you want to overwrite it?', '补丁要创建以下文件，但它已存在。\n要覆盖吗？') : tr('The following files should be created by patch, but they already exist.\nDo you want to overwrite them?', '补丁要创建以下文件，但它们已存在。\n要覆盖吗？')}\n${list(taken.map((r) => r.target!.path))}`,
    okText: tr('Overwrite', '覆盖'),
    type: 'warning',
  });
  return ok ? new Set(taken.map((r) => r.file.index)) : null;
}

export interface ApplyRequest {
  project: string;
  text: string;
  rows: Row[];
  overwrite: ReadonlySet<number>;
  changelist?: string;
}

/** 返回已成功应用（含冲突已解决）的行；全部撤回时为空。 */
export async function applyRows({ project, text, rows, overwrite, changelist }: ApplyRequest): Promise<Row[]> {
  if (!rows.length) return [];
  let done: Settled;
  try {
    const r = await runTask(tr('Applying patches…', '正在应用补丁…'), (taskId) =>
      rpc('patch.apply', { project, text, changelist, taskId, files: rows.map((x) => ({ index: x.file.index, target: x.target!, strip: x.mapping.strip, ...(overwrite.has(x.file.index) ? { overwrite: true } : null) })) }),
    );
    done = await settle(project, r, tr('Apply patch', '应用补丁'));
  } catch (e) {
    notifyError(tr('Apply patch', '应用补丁'), e);
    return [];
  }
  if (done.aborted) return [];
  reportApplied(done, rows.some((x) => x.state === 'alreadyApplied'));
  const env = { roots: useProject.getState().repos.map((r) => r.root), win: isWindows, fallback: '' };
  // 重命名的文件出错时按旧路径报告，冲突时按新路径。
  return rows.filter((x) => !done.left.has(fileKey(x.target!)) && !done.left.has(fileKey(resultOf(x, env)!)));
}

/** 没有改动位置的文件走搁置自身的合并（基准完整）；改过位置的按补丁应用。 */
export async function unshelveRows(shelf: ShelvedList, moved: ApplyRequest, plain: FileId[], remove: boolean) {
  if (plain.length) {
    const ok = await unshelve(shelf, { files: plain, changelist: moved.changelist, remove }, moved.project);
    if (!ok) return;
  }
  if (!moved.rows.length) return;
  const done = await applyRows(moved);
  const files = done.flatMap((r) => (r.shelved ? [fileId(r.shelved)] : []));
  if (remove && files.length) {
    try {
      await rpc('shelf.markApplied', { project: moved.project, id: shelf.id, files });
    } catch (e) {
      notifyError(tr('Shelf Error', '搁置错误'), e);
    }
    await reloadShelves();
  }
}
