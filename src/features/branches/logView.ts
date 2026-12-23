/** 后端日志视图的轻量封装：开关、更新事件、一次性读取区间提交。 */
import { on, rpc } from '@/api/client';
import type { LogFilter, LogRow, LogViewInfo, Root } from '@/api/contract';
import { currentProject } from '@/state/project';

export interface LogView {
  info: LogViewInfo;
  close: () => void;
}

const OPTIONS = { sort: 'off', showLongEdges: false } as const;

/** onUpdate 在后台载入完成或仓库变化使内容改变时调用；更新事件可能先于 open 的返回到达。 */
export async function openLogView(filter: LogFilter, onUpdate: (v: LogViewInfo) => void): Promise<LogView> {
  const early = new Map<string, LogViewInfo>();
  let id: string | null = null;
  const off = on('log.updated', (e) => {
    if (id === null) early.set(e.viewId, e.view);
    else if (e.viewId === id) onUpdate(e.view);
  });
  try {
    const info = await rpc('log.open', { project: currentProject().id, filter, options: OPTIONS });
    id = info.viewId;
    const newer = early.get(id);
    early.clear();
    return {
      info: newer && newer.version >= info.version ? newer : info,
      close: () => {
        off();
        // 关闭失败不影响用户，后端会随项目关闭清理。
        rpc('log.close', { viewId: info.viewId }).catch(() => {});
      },
    };
  } catch (e) {
    off();
    throw e;
  }
}

/** 打开视图并等到完整历史载入。 */
async function openComplete(filter: LogFilter): Promise<LogView> {
  let resolve!: (v: LogViewInfo) => void;
  const done = new Promise<LogViewInfo>((r) => (resolve = r));
  const view = await openLogView(filter, (v) => v.complete && resolve(v));
  if (!view.info.complete) {
    // 后台载入失败时不会再有更新事件，超时后以已有内容为准。
    let timer: ReturnType<typeof setTimeout>;
    view.info = await Promise.race([done, new Promise<LogViewInfo>((r) => (timer = setTimeout(() => r(view.info), 60_000)))]);
    clearTimeout(timer!);
  }
  return view;
}

/** 逐页读取完整历史；visit 返回 false 时停止。 */
export async function walkLog(filter: LogFilter, visit: (rows: LogRow[]) => boolean | void, pageSize = 2000): Promise<void> {
  const view = await openComplete(filter);
  try {
    const { viewId, version, rowCount } = view.info;
    for (let from = 0; from < rowCount; from += pageSize) {
      const rows = await rpc('log.rows', { viewId, version, from, count: Math.min(pageSize, rowCount - from) });
      if (visit(rows) === false) return;
    }
  } finally {
    view.close();
  }
}

/** `from..to` 的提交，最多 limit 条。 */
export async function rangeCommits(root: Root, from: string, to: string, limit = 1000): Promise<LogRow[]> {
  let out: LogRow[] = [];
  await walkLog({ branches: [`${from}..${to}`], roots: [root] }, (rows) => {
    out = rows;
    return false;
  }, limit);
  return out;
}
