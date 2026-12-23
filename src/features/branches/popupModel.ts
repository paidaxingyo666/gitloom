/** 分支弹窗的内容：动作、仓库与引用树，排序、分组、过滤和首选项（纯函数）。 */
import type { RepoInfo, Root } from '@/api/contract';
import { naturalCompare, scoreMatch } from '@/ui/list';
import type { Matcher, TextRange } from '@/ui/list';
import { branchOf, findRef, isCurrentIn, localBranch, refsOf, remoteBranch } from './refs';
import type { BranchKind, BranchTarget } from './refs';

export type GroupKind = 'recent' | BranchKind;

export interface PopupAction {
  id: string;
  text: string;
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  reason?: string;
}

export type PopupRow =
  | { type: 'separator'; key: string }
  | { type: 'action'; key: string; action: PopupAction; ranges?: readonly TextRange[] }
  | { type: 'repo'; key: string; repo: RepoInfo; expanded?: boolean; ranges?: readonly TextRange[] }
  /** folder 为前缀目录，否则为 Recent、Local 等顶层分组。 */
  | { type: 'group'; key: string; kind: GroupKind; text: string; folder: boolean; depth: number; expanded: boolean; common: boolean; repo?: Root }
  | { type: 'ref'; key: string; target: BranchTarget; group: GroupKind; text: string; depth: number; current: boolean; favorite: boolean; ranges?: readonly TextRange[] };

export interface PopupInput {
  /** 用 null 表示分隔线。 */
  actions: readonly (PopupAction | null)[];
  repos: readonly RepoInfo[];
  /** 分支组所属的仓库；多个表示显示共同分支。 */
  scope: readonly RepoInfo[];
  showRecent: boolean;
  showTags: boolean;
  groupByPrefix: boolean;
  filterActions: boolean;
  filterRepos: boolean;
  /** 用户改动过的展开状态。 */
  expanded: Readonly<Record<string, boolean>>;
  matcher: Matcher | null;
}

interface RefItem {
  target: BranchTarget;
  current: boolean;
  favorite: boolean;
}

interface Dir {
  dirs: Map<string, Dir>;
  /** 目录与引用按首次出现的次序。 */
  order: (string | { text: string; item: RefItem })[];
}

const newDir = (): Dir => ({ dirs: new Map(), order: [] });

/** 各仓库共有的引用。 */
export function commonRefs(repos: readonly RepoInfo[], kind: BranchKind): RefItem[] {
  if (!repos.length) return [];
  const roots = repos.map((r) => r.root);
  const out: RefItem[] = [];
  for (const b of refsOf(repos[0], kind)) {
    const same = repos.map((r) => findRef(r, kind, b.name));
    if (!same.every((x) => !!x)) continue;
    out.push({
      target: { roots, name: b.name, kind },
      current: repos.every((r) => isCurrentIn(r, { kind, name: b.name })),
      favorite: same.every((x) => x.favorite),
    });
  }
  return out;
}

export const byState = (a: { current: boolean; favorite: boolean }, b: { current: boolean; favorite: boolean }) => Number(b.current) - Number(a.current) || Number(b.favorite) - Number(a.favorite);

/** Recent 顶层保持检出次序；目录内仍把当前与收藏提前、普通引用放后，其余次序不变。 */
function sortRecent(d: Dir): Dir['order'] {
  const rank = (x: Dir['order'][number]) => (typeof x === 'string' ? 1 : x.item.current || x.item.favorite ? 0 : 2);
  return [...d.order].sort((a, b) => rank(a) - rank(b));
}

function sortDir(d: Dir): Dir['order'] {
  return [...d.order].sort((a, b) => {
    const dirA = typeof a === 'string';
    const dirB = typeof b === 'string';
    // 当前与收藏的引用在目录之前，其余在目录之后。
    const rank = (x: Dir['order'][number]) => (typeof x === 'string' ? 2 : x.item.current ? 0 : x.item.favorite ? 1 : 3);
    return rank(a) - rank(b) || naturalCompare(dirA ? a : a.text, dirB ? b : b.text);
  });
}

const EXPANDED_ROOTS = new Set(['recent']);

export function buildPopup(o: PopupInput): PopupRow[] {
  const { matcher } = o;
  const rows: PopupRow[] = [];
  const separate = (key: string) => {
    if (rows.length && rows[rows.length - 1].type !== 'separator') rows.push({ type: 'separator', key });
  };
  if (!matcher) o.actions.forEach((a, i) => (a ? rows.push({ type: 'action', key: `action:${a.id}`, action: a }) : separate(`sep:${i}`)));
  else if (o.filterActions)
    for (const a of o.actions) {
      const ranges = a && matcher.match(a.text);
      if (a && ranges) rows.push({ type: 'action', key: `action:${a.id}`, action: a, ranges });
    }

  const multi = o.repos.length > 1;
  if (multi && (!matcher || o.filterRepos)) {
    separate('sep:repos');
    for (const repo of o.repos) {
      const ranges = matcher ? matcher.match(repo.name) : undefined;
      if (ranges !== null) rows.push({ type: 'repo', key: `repo:${repo.root}`, repo, ranges });
    }
  }
  separate('sep:refs');
  addGroups(rows, o.scope, o, '');
  // 过滤时还可以找到只存在于个别仓库的引用。
  if (matcher && multi)
    for (const repo of o.repos) {
      if (o.scope.length === 1 && o.scope[0] === repo) continue;
      const part: PopupRow[] = [];
      addGroups(part, [repo], o, `${repo.root}:`);
      if (!part.length) continue;
      separate(`sep:${repo.root}`);
      rows.push({ type: 'repo', key: `under:${repo.root}`, repo, expanded: true }, ...part.map((r) => ('depth' in r ? { ...r, depth: r.depth + 1 } : r)));
    }
  if (rows[rows.length - 1]?.type === 'separator') rows.pop();
  return rows;
}

function addGroups(rows: PopupRow[], scope: readonly RepoInfo[], o: PopupInput, prefix: string) {
  const single = scope.length === 1 ? scope[0] : null;
  const current = scope.length && scope.every((r) => branchOf(r) === branchOf(scope[0])) ? branchOf(scope[0]) : null;
  const local = commonRefs(scope, 'local');
  const recentNames = new Set(single && o.showRecent && !prefix ? single.recentBranches : []);
  const byName = new Map(recentNames.size ? local.map((l) => [l.target.name, l]) : []);
  const recent = [...recentNames].map((n) => byName.get(n)).filter((x) => !!x);
  const groups: [GroupKind, RefItem[]][] = [
    ['recent', recent],
    ['local', recent.length ? local.filter((l) => !recentNames.has(l.target.name)) : local],
    ['remote', commonRefs(scope, 'remote')],
    ['tag', o.showTags ? commonRefs(scope, 'tag') : []],
  ];
  for (const [kind, refs] of groups) {
    const shown = o.matcher ? refs.filter((r) => o.matcher!.matches(r.target.name)) : refs;
    if (!shown.length) continue;
    const key = `${prefix}${kind}`;
    const isOpen = (k: string, fallback: boolean) => !!o.matcher || (o.expanded[k] ?? fallback);
    const holdsCurrent = kind === 'local' && !!current && !recentNames.has(current);
    const open = isOpen(key, EXPANDED_ROOTS.has(kind) || holdsCurrent);
    rows.push({ type: 'group', key, kind, text: '', folder: false, depth: 0, expanded: open, common: scope.length > 1, repo: prefix ? scope[0].root : undefined });
    if (!open) continue;
    const root = newDir();
    for (const item of shown) {
      const name = item.target.name;
      let dir = root;
      let parts = [name];
      if (o.groupByPrefix) {
        parts = name.split('/');
        const remote = kind === 'remote' ? remoteBranch(scope[0], name)?.remote : undefined;
        // 远程名本身可能含 “/”，整体作为第一层。
        if (remote && name.startsWith(`${remote}/`)) parts = [remote, ...name.slice(remote.length + 1).split('/')];
      }
      for (const p of parts.slice(0, -1)) {
        let next = dir.dirs.get(p);
        if (!next) {
          next = newDir();
          dir.dirs.set(p, next);
          dir.order.push(p);
        }
        dir = next;
      }
      dir.order.push({ text: parts[parts.length - 1], item });
    }
    const emit = (d: Dir, path: string, depth: number) => {
      for (const x of kind !== 'recent' ? sortDir(d) : depth === 1 ? d.order : sortRecent(d)) {
        if (typeof x === 'string') {
          const k = `${path}/${x}`;
          const onPath = holdsCurrent && `${key}/${current}`.startsWith(`${k}/`);
          const openDir = isOpen(k, onPath || kind === 'recent');
          rows.push({ type: 'group', key: k, kind, text: x, folder: true, depth, expanded: openDir, common: false });
          if (openDir) emit(d.dirs.get(x)!, k, depth + 1);
          continue;
        }
        const { item, text } = x;
        const full = item.target.name;
        const cut = full.length - text.length;
        const ranges = o.matcher?.match(full)?.filter(([, b]) => b > cut).map(([a, b]) => [Math.max(0, a - cut), b - cut] as const);
        rows.push({ type: 'ref', key: `${key}:${full}`, target: item.target, group: kind, text, depth, current: item.current, favorite: item.favorite, ranges });
      }
    };
    emit(root, key, 1);
  }
}

export const isSelectable = (r: PopupRow | undefined) => !!r && r.type !== 'separator' && !(r.type === 'action' && r.action.disabled);

/** 上下移动，首尾循环，跳过分隔线与禁用的动作。 */
export function moveRow(rows: readonly PopupRow[], from: number, dir: 1 | -1): number {
  const n = rows.length;
  for (let k = 1, i = from; k <= n; k++) {
    i = (i + dir + n) % n;
    if (isSelectable(rows[i])) return i;
  }
  return -1;
}

const RANK: Record<GroupKind, number> = { recent: 2, local: 3, remote: 4, tag: 5 };

/** 过滤后预选的行：动作优先，其次仓库、最近、本地、远程、标签；同类取得分最高的。 */
export function preferredRow(rows: readonly PopupRow[], matcher: Matcher): number {
  let best = -1;
  let rank = Infinity;
  let score = -Infinity;
  rows.forEach((r, i) => {
    if (!isSelectable(r) || r.type === 'group' || (r.type === 'repo' && r.expanded)) return;
    const k = r.type === 'action' ? 0 : r.type === 'repo' ? 1 : r.type === 'ref' ? RANK[r.group] : Infinity;
    const s = scoreMatch(matcher, r.type === 'action' ? r.action.text : r.type === 'repo' ? r.repo.name : r.type === 'ref' ? r.target.name : '')?.score ?? -Infinity;
    if (k < rank || (k === rank && s > score)) [best, rank, score] = [i, k, s];
  });
  return best;
}

/** 打开时的初始选中：上一个分支，没有则当前分支。 */
export function initialRow(rows: readonly PopupRow[], scope: readonly RepoInfo[]): number {
  const [repo] = scope;
  const last = scope.length === 1 ? repo.recentBranches.find((n) => n !== branchOf(repo) && localBranch(repo, n)) : undefined;
  const ofLast = last ? rows.findIndex((r) => r.type === 'ref' && r.target.kind === 'local' && r.target.name === last) : -1;
  const i = ofLast >= 0 ? ofLast : rows.findIndex((r) => r.type === 'ref' && r.current);
  return i >= 0 ? i : moveRow(rows, -1, 1);
}
