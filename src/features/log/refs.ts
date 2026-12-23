/** 提交表中的引用标签：分组（GitRefManager.groupForTable）与缩短（LabelPainter）。 */
import type { RefKind, RefLabel, RepoInfo } from '@/api/contract';
import { tr } from '@/i18n';

export interface RefGroup {
  /** 空串表示只画图标。 */
  name: string;
  /** 图标颜色对应的引用类型，首个在最前。 */
  icons: RefKind[];
  detached?: boolean;
}

/** 同类引用多于一个时画两枚。 */
function iconsOf(refs: RefLabel[]): RefKind[] {
  const out: RefKind[] = [];
  const count = new Map<RefKind, number>();
  for (const r of refs) count.set(r.kind, (count.get(r.kind) ?? 0) + 1);
  for (const r of refs) {
    const n = count.get(r.kind);
    if (n) out.push(...(n > 1 ? [r.kind, r.kind] : [r.kind]));
    count.delete(r.kind);
  }
  return out;
}

/** 远程名可能含斜杠，以仓库实际的远程列表为准；列表须按长度降序。 */
const splitRemote = (name: string, remotes: readonly string[]): [remote: string, branch: string] => {
  const remote = remotes.find((r) => name.startsWith(`${r}/`)) ?? name.slice(0, Math.max(0, name.indexOf('/')));
  return [remote, name.slice(remote.length + 1)];
};

/** refs 已由后端排好序：HEAD、当前分支、main、origin/main、本地、远程、标签、其他。 */
export function groupRefs(refs: readonly RefLabel[], repo: RepoInfo | undefined, compact: boolean, showTagNames: boolean): RefGroup[] {
  const head = refs.find((r) => r.kind === 'head');
  const groups: { name: string; refs: RefLabel[]; detached?: boolean }[] = [];
  const tracked: typeof groups = [];
  // 同一提交上可能有上万个引用，配对只能查表。
  const remotes = (repo?.remotes ?? []).map((r) => r.name).sort((a, b) => b.length - a.length);
  const upstream = new Map(repo?.localBranches.map((b) => [b.name, b.tracking?.upstream]));
  const byName = new Map<string, RefLabel>();
  const byBranch = new Map<string, RefLabel[]>();
  for (const r of refs) {
    if (r.kind !== 'remote') continue;
    byName.set(r.name, r);
    const branch = splitRemote(r.name, remotes)[1];
    const same = byBranch.get(branch);
    if (same) same.push(r);
    else byBranch.set(branch, [r]);
  }
  const used = new Set<RefLabel>();
  for (const local of refs) {
    if (local.kind !== 'local') continue;
    const up = upstream.get(local.name);
    const remote = up ? byName.get(up) : byBranch.get(local.name)?.find((r) => !used.has(r));
    if (!remote || used.has(remote)) continue;
    used.add(local).add(remote);
    const [remoteName, remoteBranch] = splitRemote(remote.name, remotes);
    tracked.push({ name: remoteBranch === local.name ? `${remoteName} & ${local.name}` : `${remote.name} & ${local.name}`, refs: [local, remote] });
  }
  let rest = refs.filter((r) => r.kind !== 'head' && !used.has(r));
  const isCurrent = (r: RefLabel) => !!r.current;
  const currentTracked = tracked.find((g) => g.refs.some(isCurrent));
  const current = rest.find(isCurrent);
  if (currentTracked) groups.push(currentTracked);
  else if (current) {
    groups.push({ name: current.name, refs: [current] });
    rest = rest.filter((r) => r !== current);
  }
  groups.push(...tracked.filter((g) => g !== currentTracked));

  if (compact) {
    if (groups.length) groups.splice(0, groups.length, { name: groups[0].name, refs: [...groups.flatMap((g) => g.refs), ...rest] });
    else if (rest.length) groups.push({ name: rest[0].kind !== 'tag' || showTagNames ? rest[0].name : '', refs: rest });
  } else {
    for (const r of rest) if (r.kind !== 'tag') groups.push({ name: r.name, refs: [r] });
    const tags = rest.filter((r) => r.kind === 'tag');
    if (tags.length) groups.push({ name: showTagNames ? tags[0].name : '', refs: tags });
  }

  if (head) {
    // 游离状态下没有当前分支；仓库信息晚到时以标签为准。
    const onBranch = refs.some(isCurrent) || !!repo?.branch;
    if (onBranch && groups.length) groups[0].refs.unshift(head);
    else if (onBranch) groups.push({ name: 'HEAD', refs: [head] });
    else groups.unshift({ name: tr('Detached HEAD', '游离的 HEAD'), refs: [head], detached: true });
  }
  return groups.map((g) => ({ name: g.name, icons: g.detached ? [] : iconsOf(g.refs), detached: g.detached }));
}

const MAX_NAME = 22;
const DOTS = '…';

/** 放不下且超过 22 个字符时先去掉第一个 `/` 之前的部分，再从末尾省略，但不短于 22 个字符。 */
export function shortenRef(name: string, available: number, measure: (s: string) => number): string {
  if (measure(name) <= available || name.length <= MAX_NAME) return name;
  const slash = name.indexOf('/');
  let text = name;
  if (slash > 2) {
    text = `..${name.slice(slash)}`;
    if (measure(text) <= available || text.length <= MAX_NAME) return text;
  }
  let lo = MAX_NAME - 1;
  let hi = text.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(text.slice(0, mid) + DOTS) <= available) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + DOTS;
}

export const PAD = 4;
export const ICON_TEXT = 1;
export const GAP_COMPACT = 6;
export const GAP = 12;

/** n 枚叠放的标签图标宽度。 */
export const iconWidth = (n: number, size: number) => (n > 0 ? Math.round(((6.25 + 2 * (n - 1)) * size) / 6.25) : 0);

export interface LabelLayout {
  groups: (RefGroup & { text: string })[];
  width: number;
}

/** 按列宽算出实际显示的分组；普通模式放不下的后续分组并成一个只有图标的组。 */
export function layoutRefs(groups: RefGroup[], o: { compact: boolean; free: number; column: number; graph: number; size: number; measure: (s: string) => number }): LabelLayout {
  const w = o.column - o.graph;
  const available = o.compact ? Math.min(o.free, w / 3) : Math.max(o.free, Math.max(w / 2, w - 80));
  if (o.compact && !groups.some((g) => g.detached)) {
    // 列很窄时名称会把标题整个盖住，只留图标，名称看提示。
    const full = groups.reduce((n, g, i) => n + (i ? GAP_COMPACT : 0) + iconWidth(g.icons.length, o.size) + (g.name ? ICON_TEXT + o.measure(shortenRef(g.name, 0, o.measure)) : 0), 2 * PAD);
    if (full > o.free && full > w / 2) groups = groups.map((g) => ({ ...g, name: '' }));
  }
  const out: LabelLayout['groups'] = [];
  let width = 2 * PAD;
  const gap = o.compact ? GAP_COMPACT : GAP;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const icon = g.detached ? o.size : iconWidth(g.icons.length, o.size);
    const lead = out.length ? gap : 0;
    const left = available - width - lead - icon - ICON_TEXT;
    const text = g.name && shortenRef(g.name, left, o.measure);
    const need = lead + icon + (text ? ICON_TEXT + Math.ceil(o.measure(text)) : 0);
    if (!o.compact && out.length && width + need > available) {
      const icons = groups.slice(i).flatMap((x) => (x.detached ? (['head'] as RefKind[]) : x.icons));
      const merged = [...new Set(icons)].flatMap((k) => (icons.filter((y) => y === k).length > 1 ? [k, k] : [k]));
      out.push({ name: '', text: '', icons: merged });
      width += lead + iconWidth(merged.length, o.size);
      break;
    }
    out.push({ ...g, text });
    width += need;
  }
  return { groups: out, width };
}
