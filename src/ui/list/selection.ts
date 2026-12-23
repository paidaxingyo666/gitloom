/**
 * 行选择模型。用有序不相交的半开区间表示，全选百万行也只是一个区间。
 * lead 为键盘焦点行，anchor 为区间选择的起点；没有时为 -1。
 */
export interface RowSelection {
  readonly ranges: readonly (readonly [from: number, to: number])[];
  readonly anchor: number;
  readonly lead: number;
}

type Range = readonly [number, number];

export const emptySelection: RowSelection = { ranges: [], anchor: -1, lead: -1 };

export function isRowSelected(s: RowSelection, row: number): boolean {
  let lo = 0;
  let hi = s.ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [from, to] = s.ranges[mid];
    if (row < from) hi = mid - 1;
    else if (row >= to) lo = mid + 1;
    else return true;
  }
  return false;
}

export function selectedCount(s: RowSelection): number {
  let n = 0;
  for (const [a, b] of s.ranges) n += b - a;
  return n;
}

/** 升序列出选中的行；limit 用于避免全选时生成巨大的数组。 */
export function selectedRows(s: RowSelection, limit = Infinity): number[] {
  const out: number[] = [];
  for (const [a, b] of s.ranges)
    for (let i = a; i < b; i++) {
      if (out.length >= limit) return out;
      out.push(i);
    }
  return out;
}

export const firstSelected = (s: RowSelection): number => (s.ranges.length ? s.ranges[0][0] : -1);

function union(ranges: readonly Range[], add: Range): Range[] {
  let [from, to] = add;
  const out: Range[] = [];
  let i = 0;
  for (; i < ranges.length && ranges[i][1] < from; i++) out.push(ranges[i]);
  for (; i < ranges.length && ranges[i][0] <= to; i++) {
    from = Math.min(from, ranges[i][0]);
    to = Math.max(to, ranges[i][1]);
  }
  out.push([from, to]);
  for (; i < ranges.length; i++) out.push(ranges[i]);
  return out;
}

function subtract(ranges: readonly Range[], cut: Range): Range[] {
  const out: Range[] = [];
  for (const [a, b] of ranges) {
    if (b <= cut[0] || a >= cut[1]) out.push([a, b]);
    else {
      if (a < cut[0]) out.push([a, cut[0]]);
      if (b > cut[1]) out.push([cut[1], b]);
    }
  }
  return out;
}

export const selectRow = (row: number): RowSelection => (row < 0 ? emptySelection : { ranges: [[row, row + 1]], anchor: row, lead: row });

/** 从 anchor 扩展到 row。keep 为真时（Mod+Shift）保留其余已选行。 */
export function extendTo(s: RowSelection, row: number, keep = false): RowSelection {
  const anchor = s.anchor >= 0 ? s.anchor : s.lead >= 0 ? s.lead : row;
  const r: Range = [Math.min(anchor, row), Math.max(anchor, row) + 1];
  return { ranges: keep ? union(s.ranges, r) : [r], anchor, lead: row };
}

export function toggleRow(s: RowSelection, row: number): RowSelection {
  const r: Range = [row, row + 1];
  return { ranges: isRowSelected(s, row) ? subtract(s.ranges, r) : union(s.ranges, r), anchor: row, lead: row };
}

/** 全选；焦点行不动。 */
export function selectAllRows(s: RowSelection, count: number): RowSelection {
  if (!count) return emptySelection;
  const lead = s.lead >= 0 && s.lead < count ? s.lead : 0;
  return { ranges: [[0, count]], anchor: s.anchor >= 0 && s.anchor < count ? s.anchor : lead, lead };
}

/** 由任意顺序的行号构造选择。 */
export function fromRows(rows: Iterable<number>, lead?: number, anchor?: number): RowSelection {
  const sorted = [...rows].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const r of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && r <= last[1]) last[1] = Math.max(last[1], r + 1);
    else ranges.push([r, r + 1]);
  }
  const l = lead ?? (sorted.length ? sorted[0] : -1);
  return { ranges, lead: l, anchor: anchor ?? l };
}

/** 行数减少后裁剪越界部分。 */
export function clampSelection(s: RowSelection, count: number): RowSelection {
  const last = s.ranges[s.ranges.length - 1];
  if ((!last || last[1] <= count) && s.lead < count && s.anchor < count) return s;
  const ranges = s.ranges.filter((r) => r[0] < count).map((r): Range => [r[0], Math.min(r[1], count)]);
  return { ranges, lead: Math.min(s.lead, count - 1), anchor: Math.min(s.anchor, count - 1) };
}

export function sameSelection(a: RowSelection, b: RowSelection): boolean {
  if (a === b) return true;
  if (a.lead !== b.lead || a.anchor !== b.anchor || a.ranges.length !== b.ranges.length) return false;
  return a.ranges.every((r, i) => r[0] === b.ranges[i][0] && r[1] === b.ranges[i][1]);
}
