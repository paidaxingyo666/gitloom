/** 路径过滤的“在树中选择…”：带复选框的目录树，逐级读取。 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { rpc } from '@/api/client';
import type { TreeEntry } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { useProject } from '@/state/project';
import { Dialog, fileIcon } from '@/ui';
import { Tree, TreeState } from '@/ui/tree';
import type { NodeView } from '@/ui/tree';
import type { PathValue } from './filters';

interface Node extends PathValue {
  id: string;
  name: string;
  children?: Node[];
  loading?: boolean;
}

const MAX = 100;
const idOf = (p: Pick<PathValue, 'root' | 'path'>) => `${p.root}\u0000${p.path}`;

function PathTreeDialog({ initial, close }: { initial: PathValue[] } & DialogProps<PathValue[]>) {
  const repos = useProject((s) => s.repos);
  const [loaded, setLoaded] = useState<ReadonlyMap<string, TreeEntry[]>>(new Map());
  const [picked, setPicked] = useState<ReadonlyMap<string, PathValue>>(() => new Map(initial.map((p) => [idOf(p), p])));
  const [error, setError] = useState<string | null>(null);
  const [state] = useState(() => new TreeState(repos.length === 1 ? { expanded: [idOf({ root: repos[0].root, path: '' })] } : undefined));
  const expansion = useSyncExternalStore(state.subscribe, () => state.expansionVersion);

  const roots = useMemo(() => {
    const build = (p: PathValue, name: string): Node => {
      const id = idOf(p);
      const node: Node = { ...p, id, name };
      if (!p.isDirectory) return node;
      const list = loaded.get(id);
      node.children = list
        ? [...list]
            .sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
            .map((e) => build({ root: p.root, path: e.path, isDirectory: e.kind === 'directory' }, e.name))
        : // 占位子节点让未读取的目录也能展开。
          [{ ...p, id: `${id}\u0000loading`, name: tr('Loading…', '正在加载…'), loading: true, isDirectory: false }];
      return node;
    };
    return repos.map((r) => build({ root: r.root, path: '', isDirectory: true }, r.name));
  }, [repos, loaded]);

  // 展开到哪一级就读取哪一级。
  useEffect(() => {
    let alive = true;
    const visit = (n: Node) => {
      if (!n.children || !state.isExpanded(n, false)) return;
      if (loaded.has(n.id)) return n.children.forEach(visit);
      void rpc('history.tree', { root: n.root, rev: null, path: n.path }).then(
        (list) => alive && setLoaded((m) => new Map(m).set(n.id, list)),
        (e) => {
          if (!alive) return;
          notifyError(tr('Cannot read the folder', '无法读取文件夹'), e);
          state.setExpanded([n.id], false);
        },
      );
    };
    roots.forEach(visit);
    return () => {
      alive = false;
    };
  }, [roots, loaded, state, expansion]);

  const stateOf = useCallback(
    (n: Node): { state: 'on' | 'off' | 'mixed'; under: boolean } => {
      if (picked.has(n.id)) return { state: 'on', under: false };
      const parts = n.path ? n.path.split('/') : [];
      for (let i = parts.length - 1; i >= 0; i--) if (picked.has(idOf({ root: n.root, path: parts.slice(0, i).join('/') }))) return { state: 'on', under: true };
      const prefix = n.path ? `${n.path}/` : '';
      for (const p of picked.values()) if (p.root === n.root && p.path !== n.path && p.path.startsWith(prefix)) return { state: 'mixed', under: false };
      return { state: 'off', under: false };
    },
    [picked],
  );
  const view = useCallback(
    (n: Node): NodeView => {
      if (n.loading) return { text: [{ text: n.name, gray: true }] };
      const s = stateOf(n);
      return { icon: n.isDirectory ? 'folder' : fileIcon(n.name), text: [{ text: n.name, main: true }], check: { state: s.state, disabled: s.under } };
    },
    [stateOf],
  );
  const toggle = (nodes: Node[]) => {
    const next = new Map(picked);
    const list = nodes.filter((n) => !n.loading && !stateOf(n).under);
    const add = list.some((n) => !next.has(n.id));
    for (const n of list) {
      if (!add) {
        next.delete(n.id);
        continue;
      }
      // 选中目录后其下的单独选择已无意义。
      const prefix = n.path ? `${n.path}/` : '';
      for (const [k, p] of next) if (p.root === n.root && p.path.startsWith(prefix)) next.delete(k);
      next.set(n.id, { root: n.root, path: n.path, isDirectory: n.isDirectory });
    }
    if (next.size > MAX) return setError(tr(`You have added ${MAX} elements. No more is allowed.`, `已添加 ${MAX} 个元素，不能再添加。`));
    setError(null);
    setPicked(next);
  };

  return (
    <Dialog title={tr('Select Paths to Filter by', '选择要过滤的路径')} width={460} height={520} sizeKey="log.paths" onOk={() => close([...picked.values()])}>
      <div className="log-path-tree">
        <Tree<Node>
          roots={roots}
          view={view}
          state={state}
          defaultExpanded={false}
          multi
          autoFocus
          onToggleCheck={toggle}
          ariaLabel={tr('Files', '文件')}
        />
      </div>
      <div className="log-path-status" role="status">{error ?? tr(`Selected: ${picked.size}`, `已选择：${picked.size}`)}</div>
    </Dialog>
  );
}

export const choosePaths = (initial: PathValue[]) => openDialog(PathTreeDialog, { initial });
