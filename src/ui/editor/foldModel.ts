/**
 * 折叠未更改片段的模型，规则对应 IDEA 的 FoldingModelSupport。
 * 多个编辑器共用一个 FoldModel，展开与悬停状态天然同步。
 */
import { clamp } from './lines';
import type { LineRange } from './types';

export interface FoldBlock {
  id: string;
  /** 每侧的折叠行；该侧不足两行时为 null。 */
  ranges: (LineRange | null)[];
  expanded: boolean;
}

/** 同一段未更改区间内由外到内嵌套的折叠块，每次点击展开一层。 */
export interface FoldGroup {
  blocks: FoldBlock[];
}

const EDGE = 1e9;

/**
 * @param changes 每处差异在各侧的行区间，按顺序排列
 * @param lineCounts 各侧总行数
 * @param context 上下文行数；-1 表示不折叠
 */
export function computeFoldGroups(changes: readonly (readonly LineRange[])[], lineCounts: readonly number[], context: number): FoldGroup[] {
  if (context < 0) return [];
  const groups: FoldGroup[] = [];
  const n = lineCounts.length;
  const add = (starts: number[], ends: number[]) => {
    const blocks: FoldBlock[] = [];
    for (const k of [1, 2, 4]) {
      const ranges = lineCounts.map((count, i): LineRange | null => {
        const s = clamp(starts[i] + context * k, 0, count);
        const e = clamp(ends[i] - context * k, 0, count);
        return e - s < 2 ? null : [s, e];
      });
      // context 为 0 时三层相同，只留一层。
      if (ranges.some(Boolean) && !(context === 0 && blocks.length)) blocks.push({ id: `${groups.length}:${blocks.length}`, ranges, expanded: false });
    }
    if (blocks.length) groups.push({ blocks });
  };
  let last: number[] = Array(n).fill(-EDGE);
  for (const c of changes) {
    add(last, c.map((r) => r[0]));
    last = c.map((r) => r[1]);
  }
  add(last, Array(n).fill(EDGE));
  return groups;
}

export class FoldModel {
  groups: FoldGroup[] = [];
  hovered: string | null = null;
  private listeners = new Set<(what: 'folds' | 'hover') => void>();

  subscribe(cb: (what: 'folds' | 'hover') => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  private emit(what: 'folds' | 'hover') {
    [...this.listeners].forEach((l) => l(what));
  }

  /** 替换折叠结构；与旧块重叠的新块沿用旧的展开状态。 */
  setGroups(groups: FoldGroup[], expandByDefault: boolean) {
    const old = this.groups;
    this.groups = groups.map((g) => ({ blocks: g.blocks.map((b) => ({ ...b, expanded: inherit(old, b) ?? expandByDefault })) }));
    this.hovered = null;
    this.emit('folds');
  }

  /** within 给出时只改变该侧与这些行相交的块。 */
  setAll(expanded: boolean, within?: { side: number; lines: LineRange }) {
    for (const g of this.groups)
      for (const b of g.blocks) {
        const r = within && b.ranges[within.side];
        if (!within || (r && r[0] < within.lines[1] && within.lines[0] < r[1])) b.expanded = expanded;
      }
    this.emit('folds');
  }

  expand(id: string) {
    const b = this.groups.flatMap((g) => g.blocks).find((x) => x.id === id);
    if (!b || b.expanded) return;
    b.expanded = true;
    this.hovered = null;
    this.emit('folds');
  }

  /** 展开覆盖某行的全部折叠块（光标或跳转目标进入折叠区时）。 */
  revealLine(side: number, line: number) {
    let changed = false;
    for (const g of this.groups)
      for (const b of g.blocks) {
        const r = b.ranges[side];
        if (r && !b.expanded && r[0] <= line && line < r[1]) changed = b.expanded = true;
      }
    if (changed) this.emit('folds');
  }

  setHovered(id: string | null) {
    if (this.hovered === id) return;
    this.hovered = id;
    this.emit('hover');
  }

  /** 当前真正可见的折叠块：每组最外层仍收起的那一块。 */
  visible(): FoldBlock[] {
    return this.groups.map((g) => g.blocks.find((b) => !b.expanded)).filter((b): b is FoldBlock => !!b);
  }

  allCollapsed(): boolean {
    return this.groups.every((g) => g.blocks.every((b) => !b.expanded));
  }
}

function inherit(old: FoldGroup[], b: FoldBlock): boolean | null {
  let state: boolean | null = null;
  for (let i = 0; i < b.ranges.length; i++) {
    const r = b.ranges[i];
    if (!r) continue;
    const prev = lookup(old, i, r);
    if (prev === null) continue;
    if (state !== null && state !== prev) return null;
    state = prev;
  }
  return state;
}

function lookup(groups: FoldGroup[], side: number, r: LineRange): boolean | null {
  const covers = (x: LineRange | null) => !!x && x[0] <= r[0] && r[1] <= x[1];
  for (const g of groups) {
    if (!g.blocks.some((b) => covers(b.ranges[side]))) continue;
    return !g.blocks.some((b) => !b.expanded && covers(b.ranges[side]));
  }
  return null;
}
