/** 差异块的纯计算：分类、与本地改动块的对应、标记、导航与计数。行号 0 起，区间左闭右开。 */
import type { ChangeHunk, InnerFragment, LineFragment, LineRange } from '@/api/contract';
import { linesState } from '@/features/commit/lines';
import type { FileSelection } from '@/features/commit/inclusion';
import { tr } from '@/i18n';
import type { DiffColor, DividerChunk, InlineMark, LineEdit, LineMark } from '@/ui/editor';
import { updateRangeOnModification } from '@/ui/editor';

export type Side = 'left' | 'right';
export const other = (s: Side): Side => (s === 'left' ? 'right' : 'left');

/** 界面上的一处差异。 */
export interface Chunk {
  left: LineRange;
  right: LineRange;
  inner: InnerFragment[] | null;
  type: DiffColor;
  /** 所属本地改动块在 hunks 中的下标；非本地改动为缺省。 */
  hunk?: number;
  /** 该改动块的第一处差异，块复选框显示在这里。 */
  lead?: boolean;
  /** 属于其他 changelist。 */
  skipped?: boolean;
  /** 不进入提交（含 skipped）。 */
  excluded?: boolean;
  /** 只包含了部分行：整块按“删除 + 新增”两段显示，逐行给出复选框。 */
  partial?: boolean;
  /** 编辑跨越了边界，等待重新计算；期间没有可用操作。 */
  damaged?: boolean;
}

export const isEmpty = ([s, e]: LineRange) => s >= e;
export const changeType = (l: LineRange, r: LineRange): DiffColor => (isEmpty(l) ? 'added' : isEmpty(r) ? 'deleted' : 'modified');

export const toChunks = (list: readonly LineFragment[]): Chunk[] => list.map((f) => ({ ...f, type: changeType(f.left, f.right) }));

export const splitLines = (text: string) => text.split('\n');

/** 每行起始偏移，末尾多一项为“文末之后”。 */
export function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i + 1);
  out.push(text.length + 1);
  return out;
}
export const countLines = (starts: readonly number[]) => starts.length - 1;

// ── 本地改动块 ──

/** 每个改动块中的差异片段。片段跨多个块时（相邻块分属不同 changelist）列入 pending，需对块单独比较。 */
export function assignFragments(frags: readonly LineFragment[], hunks: readonly ChangeHunk[]): { byHunk: LineFragment[][]; pending: number[] } {
  const byHunk: LineFragment[][] = hunks.map(() => []);
  const pending = new Set<number>();
  const inside = (a: LineRange, b: LineRange) => b[0] <= a[0] && a[1] <= b[1];
  const touches = (a: LineRange, b: LineRange) => (isEmpty(a) || isEmpty(b) ? a[0] <= b[1] && b[0] <= a[1] : a[0] < b[1] && b[0] < a[1]);
  let from = 0;
  for (const f of frags) {
    while (from < hunks.length && hunks[from].base[1] < f.left[0] && hunks[from].work[1] < f.right[0]) from++;
    let home = -1;
    const near: number[] = [];
    for (let i = from; i < hunks.length && (hunks[i].base[0] <= f.left[1] || hunks[i].work[0] <= f.right[1]); i++) {
      if (inside(f.left, hunks[i].base) && inside(f.right, hunks[i].work)) {
        home = i;
        break;
      }
      if (touches(f.left, hunks[i].base) || touches(f.right, hunks[i].work)) near.push(i);
    }
    if (home >= 0) byHunk[home].push(f);
    else near.forEach((i) => pending.add(i));
  }
  return { byHunk, pending: [...pending].sort((a, b) => a - b) };
}

/** 把块内比较的结果平移到整个文件的行号。 */
export const offsetFragment = (f: LineFragment, l: number, r: number): LineFragment => ({
  left: [f.left[0] + l, f.left[1] + l],
  right: [f.right[0] + r, f.right[1] + r],
  inner: f.inner,
});

/** 结合勾选状态得到要显示的差异。 */
export function localChunks(byHunk: readonly LineFragment[][], hunks: readonly ChangeHunk[], listId: string, sel: FileSelection): Chunk[] {
  const out: Chunk[] = [];
  hunks.forEach((h, i) => {
    const skipped = h.changelistId !== listId;
    const state = skipped ? 'off' : linesState(sel, h);
    if (state === 'mixed') {
      out.push({ left: h.base, right: h.work, inner: null, type: changeType(h.base, h.work), hunk: i, lead: true, partial: true });
      return;
    }
    byHunk[i].forEach((f, k) => out.push({ ...f, type: changeType(f.left, f.right), hunk: i, lead: k === 0, skipped, excluded: state === 'off' }));
  });
  return out;
}

/** 忽略策略隐藏了块中的部分行：这些行旁边画细条提示。 */
export function hiddenLines(h: Pick<ChangeHunk, 'base' | 'work'>, frags: readonly LineFragment[], side: Side): boolean {
  const own = side === 'left' ? h.base : h.work;
  const covered = frags.reduce((n, f) => n + f[side][1] - f[side][0], 0);
  return covered < own[1] - own[0];
}

/** 勾选范围内的某行是否计入提交。 */
export const lineIncluded = (sel: FileSelection, side: Side, line: number): boolean =>
  typeof sel === 'string' ? sel === 'all' : (side === 'left' ? sel.base : sel.work).some(([s, e]) => s <= line && line < e);

// ── 标记 ──

export interface SideMarks {
  lines: LineMark[];
  inline: InlineMark[];
  stripes: { range: LineRange; type: DiffColor }[];
}

/** 连续且包含状态相同的行合并成段。 */
export function runs([s, e]: LineRange, of: (line: number) => boolean): { range: LineRange; on: boolean }[] {
  const out: { range: LineRange; on: boolean }[] = [];
  for (let l = s; l < e; l++) {
    const on = of(l);
    const last = out[out.length - 1];
    if (last && last.on === on) last.range[1] = l + 1;
    else out.push({ range: [l, l + 1], on });
  }
  return out;
}

const fragOffsets = (inner: readonly InnerFragment[], side: Side, base: number, type: (f: InnerFragment) => DiffColor): InlineMark[] =>
  inner.map((f) => ({ from: base + f[side][0], to: base + f[side][1], type: type(f) }));

export function sideMarks(chunks: readonly Chunk[], side: Side, starts: readonly number[], sel: FileSelection, align: boolean): SideMarks {
  const out: SideMarks = { lines: [], inline: [], stripes: [] };
  let prev: Chunk | null = null;
  for (const c of chunks) {
    const range = c[side];
    if (c.partial) {
      const type: DiffColor = side === 'left' ? 'deleted' : 'added';
      if (isEmpty(range)) {
        if (!align) out.lines.push({ range, type: side === 'left' ? 'added' : 'deleted' });
      } else {
        for (const r of runs(range, (l) => lineIncluded(sel, side, l))) out.lines.push({ range: r.range, type, gutter: r.on ? 'full' : 'faded' });
        out.stripes.push({ range, type });
      }
      prev = c;
      continue;
    }
    // 对齐模式用占位块表示空区间，不再画插入线。
    if (!(align && isEmpty(range))) {
      const separatorBefore = !!prev && prev.left[1] === c.left[0] && prev.right[1] === c.right[0] && !isEmpty(range);
      out.lines.push({
        range,
        type: c.type,
        editor: c.skipped ? 'none' : c.inner ? 'faded' : 'full',
        gutter: c.excluded ? 'faded' : 'full',
        ...(c.excluded ? { border: 'solid' as const } : null),
        ...(separatorBefore ? { separatorBefore } : null),
      });
    }
    if (c.inner && !c.skipped) out.inline.push(...fragOffsets(c.inner, side, starts[range[0]], () => 'modified'));
    out.stripes.push({ range, type: c.type });
    prev = c;
  }
  return out;
}

/** 分隔条上的连接带；部分包含的块画“删除”“新增”两条。 */
export function dividerChunks(chunks: readonly Chunk[]): DividerChunk[] {
  return chunks.flatMap((c): DividerChunk[] => {
    if (!c.partial) return [{ left: c.left, right: c.right, type: c.type, excluded: c.excluded, hideWhenFolded: c.skipped }];
    const out: DividerChunk[] = [];
    if (!isEmpty(c.left)) out.push({ left: c.left, right: [c.right[0], c.right[0]], type: 'deleted' });
    if (!isEmpty(c.right)) out.push({ left: [c.left[1], c.left[1]], right: c.right, type: 'added' });
    return out;
  });
}

// ── 编辑期间的平移 ──

/** 某一侧发生编辑后更新各差异的行区间；edits 从后往前排列。 */
export function shiftChunks<T extends Pick<Chunk, 'left' | 'right' | 'damaged'>>(chunks: readonly T[], side: Side, edits: readonly LineEdit[]): T[] {
  if (!edits.length) return chunks as T[];
  return chunks.map((c) => {
    let range = c[side];
    let damaged = !!c.damaged;
    for (const e of edits) {
      const r = updateRangeOnModification(range, e);
      range = r.range;
      damaged ||= r.damaged;
    }
    return { ...c, [side]: range, damaged };
  });
}

/** 两段文本之间的一处行级编辑，用于没有编辑器事务可用时。 */
export function textEdit(before: string, after: string): LineEdit | null {
  if (before === after) return null;
  const a = splitLines(before);
  const b = splitLines(after);
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let q = 0;
  while (q < max - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  return { start: p, end: a.length - q, shift: b.length - a.length };
}

// ── 导航（规则同 PrevNextDifferenceIterableBase）──

export const canGoNext = (ranges: readonly LineRange[], line: number, lastLine: number) => line < lastLine && ranges.length > 0 && ranges[ranges.length - 1][0] > line;

export const goNext = (ranges: readonly LineRange[], line: number) => ranges.findIndex((r) => r[0] > line);

const reaches = (r: LineRange, line: number) => r[1] > line || r[0] >= line;
export const canGoPrev = (ranges: readonly LineRange[], line: number) => line > 0 && ranges.length > 0 && !reaches(ranges[0], line);

export function goPrev(ranges: readonly LineRange[], line: number): number {
  for (let i = 0; i < ranges.length - 1; i++) if (reaches(ranges[i + 1], line)) return i;
  return ranges.length - 1;
}

/** 光标或选区覆盖了某处差异。空区间只在光标正好位于该行时算选中；文末的空区间归最后一行。 */
export function touchesLines(r: LineRange, lines: readonly LineRange[], lineCount: number): boolean {
  if (!isEmpty(r)) return lines.some(([s, e]) => s < r[1] && r[0] < Math.max(e, s + 1));
  const at = Math.min(r[0], lineCount - 1);
  return lines.some(([s, e]) => s <= at && at < Math.max(e, s + 1));
}

// ── 状态文案 ──

export interface Counts {
  /** 属于当前 changelist（或非本地改动时的全部）。 */
  total: number;
  /** 其中计入提交的；非本地改动时等于 total。 */
  included: number;
  /** 属于其他 changelist 的。 */
  inactive: number;
}

export function countChunks(chunks: readonly Chunk[]): Counts {
  const inactive = chunks.filter((c) => c.skipped).length;
  const total = chunks.length - inactive;
  return { total, included: total - chunks.filter((c) => c.excluded && !c.skipped).length, inactive };
}

export function statusText(c: Counts, equal: boolean): string {
  if (!c.total && !c.inactive && !equal) return tr('Differences ignored', '差异已被忽略');
  let s = c.total === 0 ? tr('No differences', '无差异') : c.total === 1 ? tr('1 difference', '1 处差异') : tr(`${c.total} differences`, `${c.total} 处差异`);
  if (c.included !== c.total) s += tr(`, ${c.included} included`, `，已包含 ${c.included} 处`);
  if (c.inactive) s += tr(` (${c.inactive} inactive)`, `（${c.inactive} 处属于其他变更列表）`);
  return s;
}
