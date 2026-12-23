/**
 * 变更树的构建：分组、排序、单链目录合并、计数。规则对应 IDEA 的 TreeModelBuilder
 * 与 ChangesBrowserNode 各子类（见规格 01 第 1 节）。
 */
import type { FileChange, Root } from '@/api/contract';
import { naturalCompare } from '@/ui/list/naturalCompare';
import type { TreeNodeLike } from '@/ui/tree/treeModel';

/** 树中的一个文件。path 以 `/` 结尾表示整个目录（未跟踪或忽略的目录）。 */
export interface ChangeItem extends FileChange {
  root: Root;
  /** 勾选与查找用的键，缺省为 root + path。同一文件会出现在多个 changelist 时应由调用方区分。 */
  key?: string;
  /** 调用方附带的数据，原样返回。 */
  data?: unknown;
}

export type GroupKind = 'conflicts' | 'resolved' | 'activeChangelist' | 'changelist' | 'unversioned' | 'ignored' | 'custom';

/** 顶层分组节点：changelist、合并冲突、未跟踪文件、按父提交分组等。 */
export interface ChangesGroup {
  id: string;
  kind: GroupKind;
  title: string;
  items: readonly ChangeItem[];
  /** 是否可勾选；缺省时冲突与忽略文件不可勾选。 */
  checkable?: boolean;
  /** 首次出现时是否展开，默认 true。 */
  expandByDefault?: boolean;
  /** 截断时的真实总数。 */
  total?: number;
  /** 超过该数量只显示计数与“浏览”链接；缺省仅未跟踪与忽略分组为 1000。 */
  maxInTree?: number;
  onBrowse?: () => void;
  /** 标题后的链接，例如冲突分组的“解决”。 */
  link?: { text: string; onClick: () => void };
  /** 计数之后的灰字，例如“正在更新…”。 */
  suffix?: string;
  /** 标题前的图标，例如被修正的提交。 */
  icon?: string;
  /** 标题样式；缺省时活动列表与冲突为粗体。 */
  bold?: boolean;
  gray?: boolean;
  tooltip?: string;
  /** 调用方附带的数据。 */
  data?: unknown;
}

export interface Grouping {
  directory: boolean;
  repository: boolean;
}

export interface RepoLabel {
  root: Root;
  name: string;
  branch?: string | null;
}

export interface ChangesNode extends TreeNodeLike<ChangesNode> {
  type: 'group' | 'repo' | 'dir' | 'file';
  /** 所属分组；没有分组时为 null。 */
  group: ChangesGroup | null;
  root: Root | null;
  /** dir 为目录路径；file 为文件路径（不含结尾 `/`）。 */
  path: string;
  label: string;
  item?: ChangeItem;
  /** 平铺模式下显示在文件名后的父路径。 */
  parentPath?: string;
  checkable: boolean;
  fileCount: number;
  dirCount: number;
  children?: ChangesNode[];
}

export const itemKey = (i: Pick<ChangeItem, 'root' | 'path' | 'key'>) => i.key ?? `${i.root}\u0000${i.path}`;
export const groupNodeId = (groupId: string) => `g:${groupId}`;
export const itemNodeId = (groupId: string | null, item: Pick<ChangeItem, 'root' | 'path' | 'key'>) => `${groupId ?? ''}|f:${itemKey(item)}`;

export const isDirectoryItem = (i: FileChange) => i.path.endsWith('/');
const cleanPath = (p: string) => (p.endsWith('/') ? p.slice(0, -1) : p);
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** 逐级比较路径，同级中目录排在文件之前（HierarchicalFilePathComparator）。 */
export function comparePaths(a: string, b: string): number {
  if (a === b) return 0;
  const x = a.split('/');
  const y = b.split('/');
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  if (i === x.length) return -1;
  if (i === y.length) return 1;
  const dx = i < x.length - 1;
  const dy = i < y.length - 1;
  if (dx !== dy) return dx ? -1 : 1;
  return naturalCompare(x[i], y[i]);
}

const GROUP_WEIGHT: Record<GroupKind, number> = { conflicts: 0, resolved: 0.5, activeChangelist: 1, changelist: 2, unversioned: 9, custom: 10, ignored: 11 };
const NODE_WEIGHT = { repo: 3, dir: 5, file: 7 };
const MANY = 1000;

export function isManyItems(g: ChangesGroup): boolean {
  const limit = g.maxInTree ?? (g.kind === 'unversioned' || g.kind === 'ignored' ? MANY : Infinity);
  return Math.max(g.items.length, g.total ?? 0) > limit;
}

export function isGroupCheckable(g: ChangesGroup): boolean {
  return (g.checkable ?? !(g.kind === 'conflicts' || g.kind === 'ignored')) && g.items.length > 0 && !isManyItems(g);
}

export interface BuildInput {
  /** 不属于任何分组的文件，直接放在顶层。 */
  items?: readonly ChangeItem[];
  groups?: readonly ChangesGroup[];
  grouping: Grouping;
  repos: readonly RepoLabel[];
}

export function buildChangesTree({ items, groups, grouping, repos }: BuildInput): ChangesNode[] {
  const multi = repos.length > 1;
  const names = new Map(repos.map((r) => [r.root, r.name]));
  const nameOf = (root: Root) => names.get(root) ?? baseName(root.replace(/\\/g, '/').replace(/\/$/, ''));

  const buildLevel = (list: readonly ChangeItem[], group: ChangesGroup | null, checkable: boolean): ChangesNode[] => {
    const prefix = group?.id ?? '';
    const top: ChangesNode[] = [];
    const base = { group, checkable, fileCount: 0, dirCount: 0 };
    const repoNodes = new Map<Root, ChangesNode>();
    const dirs = new Map<string, ChangesNode>();
    const used = new Map<string, number>();

    const repoNode = (root: Root) => {
      let n = repoNodes.get(root);
      if (!n) {
        n = { ...base, id: `${prefix}|r:${root}`, type: 'repo', root, path: '', label: nameOf(root), children: [] };
        repoNodes.set(root, n);
        top.push(n);
      }
      return n;
    };
    const dirNode = (root: Root, path: string): ChangesNode | null => {
      const inRepo = grouping.repository && multi;
      // 仓库节点吸收同路径的根目录。
      if (path === '' && inRepo) return repoNode(root);
      const key = `${root}\u0000${path}`;
      let n = dirs.get(key);
      if (!n) {
        n = { ...base, id: `${prefix}|d:${key}`, type: 'dir', root, path, label: '', children: [] };
        dirs.set(key, n);
        const parent = path === '' ? null : dirNode(root, dirName(path));
        (parent ? parent.children! : top).push(n);
      }
      return n;
    };

    for (const item of list) {
      const path = cleanPath(item.path);
      const parentPath = dirName(path);
      const dir = isDirectoryItem(item);
      let id = itemNodeId(group?.id ?? null, item);
      const seen = used.get(id) ?? 0;
      used.set(id, seen + 1);
      if (seen) id += `#${seen}`;
      const node: ChangesNode = {
        ...base, id, type: 'file', root: item.root, path, label: baseName(path), item, fileCount: dir ? 0 : 1, dirCount: dir ? 1 : 0,
        // 已按仓库分组时不再重复仓库名。
        parentPath: grouping.directory ? undefined : !multi ? parentPath || nameOf(item.root) : grouping.repository ? parentPath || undefined : join(nameOf(item.root), parentPath),
      };
      const parent = grouping.directory ? dirNode(item.root, parentPath) : grouping.repository && multi ? repoNode(item.root) : null;
      (parent ? parent.children! : top).push(node);
    }
    return finish(top, null);
  };

  const compare = (a: ChangesNode, b: ChangesNode): number => {
    if (a.type !== b.type) return NODE_WEIGHT[a.type as 'repo'] - NODE_WEIGHT[b.type as 'repo'];
    if (a.type === 'repo') return naturalCompare(a.label, b.label);
    return naturalCompare(baseName(a.path), baseName(b.path)) || comparePaths(a.path, b.path) || naturalCompare(nameOf(a.root!), nameOf(b.root!));
  };

  /** 排序 → 合并单链 → 计算标签与计数。标签相对最近的可见目录祖先。 */
  const finish = (nodes: ChangesNode[], within: ChangesNode | null): ChangesNode[] => {
    nodes.sort(compare);
    return nodes.map((first) => {
      let n = first;
      let aliases: string[] | undefined;
      while (n.type === 'dir' && n.children!.length === 1 && n.children![0].type === 'dir') {
        aliases = [n.id, ...(aliases ?? [])];
        n = n.children![0];
      }
      if (aliases) n.aliases = aliases;
      if (n.type === 'dir') n.label = within ? (within.path ? n.path.slice(within.path.length + 1) : n.path) : multi ? join(nameOf(n.root!), n.path) : n.path || nameOf(n.root!);
      if (n.children) {
        n.children = finish(n.children, n);
        count(n);
      }
      return n;
    });
  };

  const out = items?.length ? buildLevel(items, null, true) : [];
  const groupNodes = (groups ?? []).map((g): ChangesNode => {
    const many = isManyItems(g);
    const checkable = isGroupCheckable(g);
    const node: ChangesNode = {
      id: groupNodeId(g.id), type: 'group', group: g, root: null, path: '', label: g.title, checkable, fileCount: 0, dirCount: 0,
      children: many ? undefined : buildLevel(g.items, g, checkable),
    };
    if (many) {
      node.dirCount = g.items.filter(isDirectoryItem).length;
      node.fileCount = Math.max(g.items.length, g.total ?? 0) - node.dirCount;
    } else count(node);
    return node;
  });
  groupNodes.sort((a, b) => {
    const x = a.group!;
    const y = b.group!;
    return GROUP_WEIGHT[x.kind] - GROUP_WEIGHT[y.kind] || (x.kind === 'changelist' ? naturalCompare(x.title, y.title) : 0);
  });
  // 与 IDEA 一致：没有分组的文件排在未跟踪文件之前。
  const at = groupNodes.findIndex((n) => GROUP_WEIGHT[n.group!.kind] > 8);
  groupNodes.splice(at < 0 ? groupNodes.length : at, 0, ...out);
  return groupNodes;
}

const join = (a: string, b: string) => (b ? `${a}/${b}` : a);

function count(n: ChangesNode) {
  n.fileCount = 0;
  n.dirCount = 0;
  for (const c of n.children!) {
    n.fileCount += c.fileCount;
    n.dirCount += c.dirCount;
  }
}

/** 从 dir 到 target 的相对路径，用于“移动自”。 */
export function relativePath(dir: string, target: string): string {
  const a = dir ? dir.split('/') : [];
  const b = target ? target.split('/') : [];
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/') || '.';
}

export type Origin = { kind: 'renamed' | 'moved' | 'copied'; from: string };

/** 重命名/移动后缀：同目录改名只给旧文件名；换了目录给出旧位置（文件名没变时只给目录）。 */
export function originOf(item: FileChange): Origin | null {
  if (!item.oldPath || item.oldPath === item.path) return null;
  const dir = dirName(item.path);
  const oldDir = dirName(item.oldPath);
  const same = dir === oldDir;
  const from = same ? baseName(item.oldPath) : relativePath(dir, baseName(item.oldPath) === baseName(item.path) ? oldDir : item.oldPath);
  return { kind: item.status === 'copied' ? 'copied' : same ? 'renamed' : 'moved', from };
}

/** 树中全部文件，按显示次序（含折叠的）。 */
export function itemsUnder(nodes: readonly ChangesNode[]): ChangeItem[] {
  const out: ChangeItem[] = [];
  const seen = new Set<ChangeItem>();
  const walk = (list: readonly ChangesNode[]) => {
    for (const n of list) {
      if (n.item && !seen.has(n.item)) {
        seen.add(n.item);
        out.push(n.item);
      }
      if (n.children) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

/**
 * diff 链：选中多个文件时只在它们之间切换；选中一个或没有时，在整棵树中切换并停在选中的文件上。
 */
export function diffChain(roots: readonly ChangesNode[], selected: readonly ChangeItem[]): { items: ChangeItem[]; index: number } {
  if (selected.length > 1) return { items: [...selected], index: 0 };
  const items = itemsUnder(roots);
  return { items, index: selected.length ? Math.max(0, items.indexOf(selected[0])) : 0 };
}
