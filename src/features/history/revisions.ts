/** 文件历史的读取：先得到首批，完整结果随后经事件替换。 */
import { on, rpc } from '@/api/client';
import type { Events, FileId, FileRevision, RepoPath, Root } from '@/api/contract';
import { useChanges } from '@/state/changes';

type Update = Events['history.updated'];

export interface HistoryState {
  revisions: FileRevision[];
  complete: boolean;
  truncated: boolean;
  /** 完整历史计算失败；此时保留首批。 */
  error?: { code: string; message: string };
}

const sinks = new Map<string, (u: Update) => void>();
/** 事件可能先于 history.open 的返回到达。 */
const early = new Map<string, Update>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  on('history.updated', (u) => {
    const sink = sinks.get(u.historyId);
    if (sink) return sink(u);
    early.set(u.historyId, u);
    if (early.size > 20) early.delete(early.keys().next().value!);
  });
}

export interface HistoryQuery {
  root: Root;
  path: RepoPath;
  startRev?: string;
  allBranches?: boolean;
}

/** 打开文件历史；onState 可能调用两次。返回关闭函数，关闭后不再回调。 */
export function openHistory(q: HistoryQuery, onState: (s: HistoryState) => void, onError: (e: unknown) => void, taskId?: string): () => void {
  listen();
  let closed = false;
  let id: string | null = null;
  const close = () => {
    closed = true;
    if (!id) return;
    sinks.delete(id);
    void rpc('history.close', { historyId: id }).catch(() => {});
  };
  rpc('history.open', { ...q, isDirectory: false, taskId }).then(
    (r) => {
      id = r.historyId;
      if (closed) return close();
      onState(r);
      if (r.complete) return;
      const sink = (u: Update) => {
        sinks.delete(u.historyId);
        onState(u.error ? { ...r, complete: true, error: u.error } : { revisions: u.revisions, complete: true, truncated: !!u.truncated });
      };
      const ready = early.get(id);
      early.delete(id);
      if (ready) sink(ready);
      else sinks.set(id, sink);
    },
    (e) => closed || onError(e),
  );
  return close;
}

/** 等到完整历史；用于弹窗列表与注解序号。 */
export function loadRevisions(q: HistoryQuery, taskId?: string): Promise<FileRevision[]> {
  return new Promise((resolve, reject) => {
    openHistory(q, (s) => s.complete && resolve(s.revisions), reject, taskId);
  });
}

/** 工作区中改过名而尚未提交的文件，在 HEAD 里仍是旧路径。 */
export function headPath(f: FileId): RepoPath {
  for (const l of useChanges.getState().snapshot?.changelists ?? [])
    for (const c of l.changes) if (c.root === f.root && c.path === f.path) return c.oldPath && c.status !== 'copied' ? c.oldPath : c.path;
  return f.path;
}
