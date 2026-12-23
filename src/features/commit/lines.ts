/** 行级选择的集合运算：全部是纯函数，行号 0 起、区间左闭右开、按升序且互不相交。 */
import type { ChangeHunk, LineFragment, LineRange, LineSelection } from '@/api/contract';

export type Ranges = LineRange[];
export interface Lines {
  base: Ranges;
  work: Ranges;
}

export function normalizeRanges(list: readonly LineRange[]): Ranges {
  const out: Ranges = [];
  for (const [s, e] of [...list].filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function intersect(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (s < e) out.push([s, e]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return out;
}

export function subtract(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = [];
  for (const [s, e] of a) {
    let at = s;
    for (const [bs, be] of b) {
      if (be <= at) continue;
      if (bs >= e) break;
      if (bs > at) out.push([at, bs]);
      at = Math.max(at, be);
    }
    if (at < e) out.push([at, e]);
  }
  return out;
}

export const union = (a: Ranges, b: Ranges): Ranges => normalizeRanges([...a, ...b]);
export const countLines = (r: Ranges) => r.reduce((n, [s, e]) => n + e - s, 0);

export const linesOf = (hunks: readonly Pick<ChangeHunk, 'base' | 'work'>[]): Lines => ({
  base: normalizeRanges(hunks.map((h) => h.base)),
  work: normalizeRanges(hunks.map((h) => h.work)),
});

const EMPTY: Lines = { base: [], work: [] };
/** 'all' / 'none' 展开成行集合；hunks 为该文件在此 changelist 中的全部块。 */
export const expand = (sel: 'all' | 'none' | Lines, hunks: readonly ChangeHunk[]): Lines => (sel === 'all' ? linesOf(hunks) : sel === 'none' ? EMPTY : sel);

/** 某个块（或块中的若干行）的勾选状态，供 gutter 复选框使用。 */
export function linesState(sel: 'all' | 'none' | Lines, target: Pick<ChangeHunk, 'base' | 'work'>): 'on' | 'off' | 'mixed' {
  if (sel === 'all') return 'on';
  if (sel === 'none') return 'off';
  const t = linesOf([target]);
  const total = countLines(t.base) + countLines(t.work);
  const on = countLines(intersect(sel.base, t.base)) + countLines(intersect(sel.work, t.work));
  return on === 0 ? 'off' : on === total ? 'on' : 'mixed';
}

/** 勾选或取消若干行；结果只会落在 hunks 之内，正好全选或全不选时收敛为 'all' / 'none'。 */
export function toggleLines(sel: 'all' | 'none' | Lines, hunks: readonly ChangeHunk[], target: Lines, include: boolean): 'all' | 'none' | Lines {
  const cur = expand(sel, hunks);
  const op = include ? union : subtract;
  return collapse({ base: op(cur.base, normalizeRanges(target.base)), work: op(cur.work, normalizeRanges(target.work)) }, hunks);
}

/** 裁剪到 hunks 之内并收敛。 */
export function collapse(lines: Lines, hunks: readonly ChangeHunk[]): 'all' | 'none' | Lines {
  const all = linesOf(hunks);
  const base = intersect(lines.base, all.base);
  const work = intersect(lines.work, all.work);
  const n = countLines(base) + countLines(work);
  if (!n) return 'none';
  return n === countLines(all.base) + countLines(all.work) ? 'all' : { base, work };
}

/** 至少勾选了一行的块数（“x of y changes” 中的 x）。 */
export const includedBlocks = (sel: 'all' | 'none' | Lines, hunks: readonly ChangeHunk[]) => hunks.filter((h) => linesState(sel, h) !== 'off').length;

/**
 * 工作区内容被外部编辑后重新映射勾选的行：未改动的行随位置平移；
 * 编辑触及的块原来有勾选则整块勾选，否则不勾选（DocumentTracker 的 onRangesChanged 规则）。
 * edits 为旧工作区文本 → 新工作区文本的差异，hunks 为新的块。
 */
export function remapLines(old: Lines, edits: readonly Pick<LineFragment, 'left' | 'right'>[], hunks: readonly ChangeHunk[]): 'all' | 'none' | Lines {
  const work: Ranges = [];
  for (const [s, e] of old.work) {
    let at = s;
    let shift = 0;
    for (const d of edits) {
      if (d.left[1] <= at) shift = d.right[1] - d.left[1];
      else if (d.left[0] < e) {
        if (d.left[0] > at) work.push([at + shift, d.left[0] + shift]);
        at = Math.max(at, d.left[1]);
        shift = d.right[1] - d.left[1];
      } else break;
    }
    if (at < e) work.push([at + shift, e + shift]);
  }
  const kept: Lines = { base: old.base, work: normalizeRanges(work) };
  const touches = (a: LineRange, b: LineRange) => a[0] <= b[1] && b[0] <= a[1];
  let out = kept;
  for (const h of hunks) {
    if (!edits.some((d) => touches(d.right, h.work))) continue;
    const had =
      linesState(kept, h) !== 'off' ||
      // 被编辑掉的勾选行：看编辑的旧区间是否碰到勾选过的行。
      edits.some((d) => touches(d.right, h.work) && old.work.some((r) => r[0] < d.left[1] && d.left[0] < r[1]));
    const all = linesOf([h]);
    out = had
      ? { base: union(out.base, all.base), work: union(out.work, all.work) }
      : { base: subtract(out.base, all.base), work: subtract(out.work, all.work) };
  }
  return collapse(out, hunks);
}

/**
 * 工作区未变而基准变了（刚提交了其中一块）：旧侧的勾选行随所在的块平移。
 * 新旧块按工作区一侧的位置对应，已提交的块在新块中不存在。
 */
export function rebaseLines(old: Lines, before: readonly ChangeHunk[], after: readonly ChangeHunk[]): 'all' | 'none' | Lines {
  const base = after.flatMap((h) => {
    const was = before.find((b) => b.work[0] === h.work[0] && b.work[1] === h.work[1] && b.base[1] - b.base[0] === h.base[1] - h.base[0]);
    if (!was) return [];
    const shift = h.base[0] - was.base[0];
    return intersect(old.base, normalizeRanges([was.base])).map(([s, e]): LineRange => [s + shift, e + shift]);
  });
  return collapse({ base: normalizeRanges(base), work: old.work }, after);
}

export const toSelection = (l: Lines, workHash: string): LineSelection => ({ base: l.base, work: l.work, workHash });
