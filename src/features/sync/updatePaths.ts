/** “按路径过滤更新信息”：保存的路径，以及符合条件的提交数。 */
import { rpc } from '@/api/client';
import type { LogFilter, UpdateResult } from '@/api/contract';
import { currentProject, useProject } from '@/state/project';
import { getSettings } from '@/state/settings';
import { updateInfoFilter } from './updateTexts';

export type UpdatePath = NonNullable<LogFilter['paths']>[number];

/** 路径带有所在仓库的绝对路径，各项目共用一个键也不会混淆。 */
export const UPDATE_PATHS = 'sync.updatePaths';

export function updatePaths(): UpdatePath[] {
  const saved = getSettings().ui[UPDATE_PATHS];
  const roots = new Set(useProject.getState().repos.map((r) => r.root));
  return Array.isArray(saved) ? (saved as UpdatePath[]).filter((p) => roots.has(p?.root)) : [];
}

/** 收到的提交中符合路径过滤的数量；没有设置过滤或无法计算时为 null。 */
export async function countMatching(updated: UpdateResult['updated']): Promise<number | null> {
  const paths = updatePaths();
  if (!paths.length || !updated.length) return null;
  try {
    let view = await rpc('log.open', { project: currentProject().id, filter: updateInfoFilter(updated, paths), options: { sort: 'off', showLongEdges: false } });
    try {
      if (!view.complete) {
        // log.locate 会等到历史全部载入，之后再读到的行数才完整。
        await rpc('log.locate', { viewId: view.viewId, query: updated[0].to, root: updated[0].root });
        view = await rpc('log.refresh', { viewId: view.viewId });
      }
      return view.rowCount;
    } finally {
      rpc('log.close', { viewId: view.viewId }).catch(() => {});
    }
  } catch (e) {
    // 只影响通知里的一行附加说明，不值得让更新显示为失败。
    console.error(e);
    return null;
  }
}
