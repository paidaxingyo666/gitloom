/** 日志左侧分支面板的树：分组、排序与过滤（纯函数）。 */
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { naturalCompare } from '@/ui/list';
import type { Matcher } from '@/ui/list';
import { isCurrentIn, refsOf } from './refs';
import type { BranchKind, BranchTarget } from './refs';

export interface DashNode {
  id: string;
  type: 'head' | 'section' | 'repo' | 'remote' | 'folder' | 'ref';
  text: string;
  kind?: BranchKind;
  children?: DashNode[];
  /** 引用节点。 */
  target?: BranchTarget;
  current?: boolean;
  favorite?: boolean;
  /** 只存在于部分仓库时列出仓库名。 */
  note?: string;
  /** 远程组：所在仓库与远程名。 */
  remotes?: { root: Root; name: string }[];
}

export interface DashInput {
  repos: readonly RepoInfo[];
  groupByDirectory: boolean;
  groupByRepository: boolean;
  showTags: boolean;
  matcher: Matcher | null;
  /** 只显示“我的分支”时的集合，元素见 refKey。 */
  mine: ReadonlySet<string> | null;
}

export const refKey = (root: Root, kind: BranchKind, name: string) => `${root}\0${kind}\0${name}`;

const weight = (n: DashNode) => (n.type === 'ref' ? (n.current ? 0 : n.favorite ? 1 : 4) : n.favorite ? 2 : 3);
const compare = (a: DashNode, b: DashNode) => weight(a) - weight(b) || naturalCompare(a.text, b.text);

export const sectionText = (kind: BranchKind) => (kind === 'local' ? tr('Local', '本地') : kind === 'remote' ? tr('Remote', '远程') : tr('Tags', '标记'));

export function buildDashboard(o: DashInput): DashNode[] {
  const out: DashNode[] = [];
  const head = tr('HEAD (Current Branch)', 'HEAD（当前分支）');
  if (o.repos.length && !o.mine && (!o.matcher || o.matcher.matches(head))) out.push({ id: 'head', type: 'head', text: head });
  const byRepo = o.groupByRepository && o.repos.length > 1;
  for (const kind of ['local', 'remote', 'tag'] as const) {
    if (kind === 'tag' && !o.showTags) continue;
    const children = byRepo
      ? o.repos
          .map((r): DashNode => ({ id: `${kind}/${r.root}`, type: 'repo', text: r.name, kind, children: refsTree([r], kind, o, `${kind}/${r.root}`) }))
          .filter((n) => n.children!.length)
      : refsTree(o.repos, kind, o, kind);
    if (children.length) out.push({ id: kind, type: 'section', text: sectionText(kind), kind, children });
  }
  return out;
}

function refsTree(repos: readonly RepoInfo[], kind: BranchKind, o: DashInput, prefix: string): DashNode[] {
  const merged = new Map<string, { roots: Root[]; names: string[]; current: boolean; favorite: boolean; remote?: string }>();
  for (const r of repos)
    for (const b of refsOf(r, kind)) {
      if (o.mine && !o.mine.has(refKey(r.root, kind, b.name))) continue;
      const m = merged.get(b.name) ?? { roots: [], names: [], current: false, favorite: false, remote: 'remote' in b ? b.remote : undefined };
      m.roots.push(r.root);
      m.names.push(r.name);
      m.current ||= isCurrentIn(r, { kind, name: b.name });
      m.favorite ||= b.favorite;
      merged.set(b.name, m);
    }
  const top: DashNode[] = [];
  const groups = new Map<string, DashNode>();
  for (const [name, m] of merged) {
    if (o.matcher && !o.matcher.matches(name)) continue;
    let siblings = top;
    let text = name;
    if (o.groupByDirectory) {
      const parts = name.split('/');
      const steps = m.remote && name.startsWith(`${m.remote}/`) ? [m.remote, ...name.slice(m.remote.length + 1).split('/')] : parts;
      text = steps.pop()!;
      let path = prefix;
      steps.forEach((step, i) => {
        path += `/${step}`;
        let g = groups.get(path);
        if (!g) {
          const isRemote = kind === 'remote' && i === 0;
          g = { id: path, type: isRemote ? 'remote' : 'folder', text: step, kind, children: [], ...(isRemote ? { remotes: [] } : null) };
          groups.set(path, g);
          siblings.push(g);
        }
        g.favorite ||= m.favorite;
        if (g.remotes) for (const root of m.roots) if (!g.remotes.some((r) => r.root === root)) g.remotes.push({ root, name: step });
        siblings = g.children!;
      });
    }
    siblings.push({
      id: `${prefix}:${name}`, type: 'ref', text, kind, current: m.current, favorite: m.favorite,
      target: { roots: m.roots, name, kind },
      note: m.roots.length < repos.length ? `(${m.names.join(', ')})` : undefined,
    });
  }
  const sort = (nodes: DashNode[]) => {
    nodes.sort(compare);
    nodes.forEach((n) => n.children && sort(n.children));
    return nodes;
  };
  return sort(top);
}

/** 过滤后首选的引用：得分最高者，同分取靠前的。 */
export function bestMatch(roots: readonly DashNode[], matcher: Matcher): string | null {
  let best: string | null = null;
  let score = -Infinity;
  const walk = (nodes: readonly DashNode[]) => {
    for (const n of nodes) {
      if (n.type === 'ref' || n.type === 'head') {
        const name = n.target?.name ?? n.text;
        const ranges = matcher.match(name);
        const s = ranges ? matcher.degree(name, ranges) + (ranges.length ? 10000 - ranges[0][0] : 0) : -Infinity;
        if (s > score) [best, score] = [n.id, s];
      }
      if (n.children) walk(n.children);
    }
  };
  walk(roots);
  return best;
}

/** 选中的引用；同一引用因分组重复出现时合并仓库。 */
export function selectedTargets(nodes: readonly DashNode[]): BranchTarget[] {
  const out = new Map<string, BranchTarget>();
  for (const n of nodes) {
    if (!n.target) continue;
    const key = `${n.target.kind}\0${n.target.name}`;
    const old = out.get(key);
    out.set(key, old ? { ...old, roots: [...new Set([...old.roots, ...n.target.roots])] } : n.target);
  }
  return [...out.values()];
}
