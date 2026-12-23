/** 行状态标记的纯逻辑：差异块 → 标记，归属 changelist，暂存内容的拼接。 */
import type { ChangeHunk, LineFragment, LineRange } from '@/api/contract';
import type { LineStatusRange, WordDiff } from '@/ui/editor';

type Chunk = Pick<LineFragment, 'left' | 'right'>;

export interface StatusData {
  /** 所属 changelist；未启用或无法判断时缺省。 */
  listId?: string;
  /** 已暂存块：left 为 HEAD 行，right 为索引行。 */
  staged?: Chunk;
  /** 未暂存块：left 为索引行，right 为工作区行。 */
  unstaged?: Chunk;
}

const strip = (lines: readonly string[], [s, e]: LineRange) => lines.slice(s, e).join('').replace(/\s+/g, '');

export function toStatus(base: LineRange, work: LineRange, baseLines: readonly string[], workLines: readonly string[]): LineStatusRange {
  const both = base[0] < base[1] && work[0] < work[1];
  return { base, work, whitespaceOnly: (both && strip(baseLines, base) === strip(workLines, work)) || undefined };
}

const overlaps = (a: LineRange, b: LineRange) => (a[0] === a[1] || b[0] === b[1] ? a[0] <= b[1] && b[0] <= a[1] : a[0] < b[1] && b[0] < a[1]);

/**
 * 标出每块所属的 changelist，非活动列表的块画成空心。
 * exact 表示 hunks 正是按当前文本算出的，此时直接采用（相邻块可能分属不同列表）；否则按基准行的重叠推断。
 */
export function withChangelists(ranges: LineStatusRange[], hunks: readonly ChangeHunk[], activeId: string, exact: boolean, baseLines: readonly string[], workLines: readonly string[]): LineStatusRange[] {
  const mark = (r: LineStatusRange, listId: string): LineStatusRange => ({ ...r, hollow: listId !== activeId || undefined, data: { listId } satisfies StatusData });
  if (exact) return hunks.map((h) => mark(toStatus(h.base, h.work, baseLines, workLines), h.changelistId));
  return ranges.map((r) => mark(r, hunks.find((h) => overlaps(h.base, r.base))?.changelistId ?? activeId));
}

/** 左侧行号换算到右侧；落在改动块内时取块的边界。 */
function mapBoundary(chunks: readonly Chunk[], line: number, end: boolean): number {
  let delta = 0;
  for (const { left, right } of chunks) {
    if (line < left[0] || (line === left[0] && !end)) break;
    if (line < left[1]) return end ? right[1] : right[0];
    delta = right[1] - left[1];
  }
  return line + delta;
}

/**
 * 暂存模式：未暂存块为实心（基准是索引），已暂存块为空心（基准是 HEAD）。
 * 两种基准拼成一份文本，HEAD 部分接在索引之后。
 */
export function stagedStatus(head: string, index: string, work: string, staged: readonly Chunk[], unstaged: readonly Chunk[]): { ranges: LineStatusRange[]; baseText: string } {
  const [h, i, w] = [head, index, work].map((t) => t.split('\n'));
  const solid = unstaged.map((c) => ({ ...toStatus(c.left, c.right, i, w), data: { unstaged: c } satisfies StatusData }));
  const hollow = staged.map((c) => {
    const range: LineRange = [mapBoundary(unstaged, c.right[0], false), mapBoundary(unstaged, c.right[1], true)];
    const r = toStatus(c.left, [range[0], Math.max(range[0], range[1])], h, w);
    return { ...r, base: [c.left[0] + i.length, c.left[1] + i.length] as LineRange, hollow: true, data: { staged: c } satisfies StatusData };
  });
  // 同一处既有已暂存又有未暂存改动时只显示未暂存块，否则两条会叠在一起。
  const free = hollow.filter((r) => !solid.some((s) => overlaps(s.work, r.work)));
  return { ranges: [...solid, ...free].sort((a, b) => a.work[0] - b.work[0] || a.work[1] - b.work[1]), baseText: `${index}\n${head}` };
}

/** 用 source 的 [from) 行替换 target 的 [to) 行。 */
export function spliceLines(target: string, to: LineRange, source: string, from: LineRange): string {
  const out = target.split('\n');
  out.splice(to[0], to[1] - to[0], ...source.split('\n').slice(...from));
  return out.join('\n');
}

const starts = (text: string) => {
  const out = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i + 1);
  return out;
};

/** 按词差异的片段换算成整段文本中的偏移。 */
export function wordRanges(oldText: string, newText: string, chunks: readonly LineFragment[]): WordDiff[] {
  const [l, r] = [starts(oldText), starts(newText)];
  const at = (s: number[], line: number, len: number) => s[line] ?? len;
  return chunks.flatMap((c) => {
    const [ls, rs] = [at(l, c.left[0], oldText.length), at(r, c.right[0], newText.length)];
    const whole = { left: [0, at(l, c.left[1], oldText.length) - ls], right: [0, at(r, c.right[1], newText.length) - rs] };
    return (c.inner ?? [whole]).map((f): WordDiff => ({ left: [ls + f.left[0], ls + f.left[1]], right: [rs + f.right[0], rs + f.right[1]] }));
  });
}

/** “Diff for Range”：块两侧各多带一行上下文。 */
export function rangeWithContext(baseLines: readonly string[], workLines: readonly string[], r: Pick<LineStatusRange, 'base' | 'work'>): { left: string; right: string } {
  const before = Math.min(1, r.base[0], r.work[0]);
  const after = Math.min(1, baseLines.length - r.base[1], workLines.length - r.work[1]);
  const cut = (lines: readonly string[], [s, e]: LineRange) => lines.slice(s - before, e + after).join('\n');
  return { left: cut(baseLines, r.base), right: cut(workLines, r.work) };
}
