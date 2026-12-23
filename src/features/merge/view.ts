/** 由合并状态推出各栏的行标记、行内高亮与分隔条连接，不含界面。 */
import type { LineRange } from '@/api/contract';
import type { Text } from '@codemirror/state';
import { type DividerChunk, type InlineMark, type LineMark, type RangePair, lineStart } from '@/ui/editor';
import { type MergeDef, type MergeState, type Side, isChanged, isResolved } from './model';

/** 某处三栏的行内差异，偏移相对各自区间起点。null 为整块着色。 */
export type Inner = MergeDef['inner'];
export type Pane = Side | 'base';

export const paneRange = (d: MergeDef, s: MergeState, pane: Pane): LineRange => (pane === 'base' ? [s.start, s.end] : d[pane]);

/** 该侧仍参与比较：有改动、未处理且有内容。 */
export const participates = (d: MergeDef, s: MergeState, side: Side) => isChanged(d, side) && !s[side] && d[side][0] < d[side][1];

export function paneMarks(doc: Text | null, defs: readonly MergeDef[], states: readonly MergeState[], inner: readonly Inner[], pane: Pane): { lines: LineMark[]; inline: InlineMark[] } {
  const lines: LineMark[] = [];
  const inline: InlineMark[] = [];
  if (!doc) return { lines, inline };
  defs.forEach((d, i) => {
    if (!isChanged(d, pane)) return;
    const s = states[i];
    const range = paneRange(d, s, pane);
    const done = pane === 'base' ? isResolved(s) : s[pane];
    if (done) return void lines.push({ range, type: d.type, editor: 'none', gutter: 'none', border: 'dotted' });
    const parts = range[0] < range[1] ? (inner[i]?.[pane] ?? null) : null;
    lines.push({ range, type: d.type, editor: parts ? 'faded' : 'full' });
    if (!parts) return;
    const at = lineStart(doc, range[0]);
    for (const [from, to] of parts) if (at + to <= doc.length) inline.push({ from: at + from, to: at + to, type: d.type });
  });
  return { lines, inline };
}

export function dividerChunks(defs: readonly MergeDef[], states: readonly MergeState[], side: Side): DividerChunk[] {
  const out: DividerChunk[] = [];
  defs.forEach((d, i) => {
    if (!isChanged(d, side)) return;
    const mid: LineRange = [states[i].start, states[i].end];
    out.push({ left: side === 'left' ? d.left : mid, right: side === 'left' ? mid : d.right, type: d.type, resolved: states[i][side] });
  });
  return out;
}

export function syncPairs(defs: readonly MergeDef[], states: readonly MergeState[], side: Side): RangePair[] {
  return defs.map((d, i) => {
    const mid: LineRange = [states[i].start, states[i].end];
    return side === 'left' ? { left: d.left, right: mid } : { left: mid, right: d.right };
  });
}

/** 上/下一处差异：已解决的跳过；焦点在某一侧时只看该侧有改动的。 */
export function neighbor(defs: readonly MergeDef[], states: readonly MergeState[], pane: Pane, line: number, dir: 1 | -1): number {
  const list = defs.flatMap((d, i) => (isResolved(states[i]) || !isChanged(d, pane) ? [] : [{ i, r: paneRange(d, states[i], pane) }]));
  if (dir > 0) return list.find((c) => c.r[0] > line)?.i ?? -1;
  if (line === 0) return -1;
  let hit = -1;
  for (const c of list) {
    if (c.r[1] > line || c.r[0] >= line) break;
    hit = c.i;
  }
  return hit;
}

/** 选区（行区间）是否碰到某处变更；空变更看光标所在行。 */
export const touches = (sel: readonly LineRange[], [a, b]: LineRange) => sel.some(([s, e]) => (a === b ? s <= a && a < e : s < b && a < e));
