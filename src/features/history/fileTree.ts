/** 仓库文件树的懒加载数据源；rev 为 null 时是工作区。 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { FileId, RepoPath, Root, TreeEntry } from '@/api/contract';
import { fileKey } from '@/state/changes';
import type { TreeState } from '@/ui/tree';
import { fileName } from './format';

export interface FileNode {
  id: string;
  root: Root;
  /** 仓库根为空串。 */
  path: RepoPath;
  name: string;
  kind: 'root' | TreeEntry['kind'] | 'loading' | 'error';
  ignored?: boolean;
  children?: FileNode[];
}

type Dir = { entries: TreeEntry[] } | { error: string };

export const nodeId = (root: Root, path: RepoPath) => fileKey({ root, path });
export const isDirectory = (n: FileNode) => n.kind === 'directory' || n.kind === 'root';

/** 纯函数：由已载入的目录构造树。未载入的目录放一个占位子节点，这样才能展开。 */
export function buildTree(roots: readonly { root: Root; name: string }[], dirs: ReadonlyMap<string, Dir>, ignored: readonly FileId[]): FileNode[] {
  const extra = new Map<string, FileNode[]>();
  for (const f of ignored) {
    const directory = f.path.endsWith('/');
    const path = directory ? f.path.slice(0, -1) : f.path;
    const at = path.lastIndexOf('/');
    const key = nodeId(f.root, at < 0 ? '' : path.slice(0, at));
    const node: FileNode = { id: nodeId(f.root, path), root: f.root, path, name: fileName(path), kind: directory ? 'directory' : 'file', ignored: true };
    const v = extra.get(key);
    if (v) v.push(node);
    else extra.set(key, [node]);
  }
  const childrenOf = (root: Root, path: RepoPath): FileNode[] => {
    const id = nodeId(root, path);
    const dir = dirs.get(id);
    if (!dir) return [{ id: `${id}\u0000loading`, root, path, name: '', kind: 'loading' }];
    if ('error' in dir) return [{ id: `${id}\u0000error`, root, path, name: dir.error, kind: 'error' }];
    const nodes = dir.entries.map((e): FileNode => ({ id: nodeId(root, e.path), root, path: e.path, name: e.name, kind: e.kind, children: e.kind === 'directory' ? childrenOf(root, e.path) : undefined }));
    const more = extra.get(id)?.filter((x) => !nodes.some((n) => n.id === x.id));
    return more?.length ? [...nodes, ...more].sort(compareNodes) : nodes;
  };
  return roots.map(({ root, name }) => ({ id: nodeId(root, ''), root, path: '', name, kind: 'root', children: childrenOf(root, '') }));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** 目录在前，其余按名称。 */
export const compareNodes = (a: Pick<FileNode, 'kind' | 'name'>, b: Pick<FileNode, 'kind' | 'name'>) =>
  Number(b.kind === 'directory') - Number(a.kind === 'directory') || collator.compare(a.name, b.name);

const PARALLEL = 4;

export class FileTreeSource {
  readonly use: UseBoundStore<StoreApi<{ dirs: ReadonlyMap<string, Dir> }>> = create(() => ({ dirs: new Map() }));
  private pending = new Map<string, Promise<void>>();

  constructor(readonly rev: string | null) {}

  has = (id: string) => this.use.getState().dirs.has(id);

  load(root: Root, path: RepoPath, force = false): Promise<void> {
    const id = nodeId(root, path);
    const running = this.pending.get(id);
    if (running) return force ? running.then(() => this.load(root, path, true)) : running;
    if (!force && this.has(id)) return Promise.resolve();
    const p = rpc('history.tree', { root, rev: this.rev, path })
      .then(
        (list): Dir => ({ entries: [...list].sort(compareNodes) }),
        (e): Dir => ({ error: toRpcError(e).message }),
      )
      .then((dir) => {
        this.pending.delete(id);
        const { dirs } = this.use.getState();
        const old = dirs.get(id);
        if (old && JSON.stringify(old) === JSON.stringify(dir)) return;
        this.use.setState({ dirs: new Map(dirs).set(id, dir) });
      });
    this.pending.set(id, p);
    return p;
  }

  /** 重新读取展开着的目录；折叠的丢弃，下次展开时再读。 */
  async refresh(roots: ReadonlySet<Root>, isOpen: (id: string) => boolean) {
    const { dirs } = this.use.getState();
    const keep = new Map([...dirs].filter(([id]) => roots.has(id.split('\u0000')[0]) && isOpen(id)));
    if (keep.size !== dirs.size) this.use.setState({ dirs: keep });
    const queue = [...keep.keys()];
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
          const [root, path] = id.split('\u0000');
          await this.load(root, path, true);
        }
      }),
    );
  }

  /** 载入并展开到某个文件。 */
  async reveal(f: FileId, state: TreeState) {
    const parts = f.path.split('/').slice(0, -1);
    const ids: string[] = [];
    for (let i = 0; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      await this.load(f.root, dir);
      ids.push(nodeId(f.root, dir));
    }
    state.setExpanded(ids, true);
  }
}
