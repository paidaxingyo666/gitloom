/** 行号、文档偏移与像素坐标之间的换算。 */
import type { ChangeSet, Text } from '@codemirror/state';
import { BlockType, type BlockInfo, type EditorView } from '@codemirror/view';
import type { LineRange } from './types';

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export const lineCount = (view: EditorView) => view.state.doc.lines;

/** 行首偏移；line 等于总行数时返回文末。 */
export function lineStart(doc: Text, line: number): number {
  return line >= doc.lines ? doc.length : doc.line(Math.max(line, 0) + 1).from;
}

export function lineEnd(doc: Text, line: number): number {
  return doc.line(clamp(line, 0, doc.lines - 1) + 1).to;
}

export const lineAt = (doc: Text, pos: number) => doc.lineAt(clamp(pos, 0, doc.length)).number - 1;

/** 行块可能带有占位块；只取文字（或覆盖它的折叠块）部分。 */
function textBlock(view: EditorView, pos: number): BlockInfo {
  const b = view.lineBlockAt(pos);
  if (!Array.isArray(b.type)) return b;
  return b.type.find((x) => x.type === BlockType.Text && x.from <= pos && x.to >= pos) ?? b.type.find((x) => x.type === BlockType.WidgetRange) ?? b;
}

/** 行顶部相对滚动内容顶端的 y。line 等于总行数时为最后一行底部。 */
export function lineTop(view: EditorView, line: number): number {
  const doc = view.state.doc;
  if (line >= doc.lines) return lineBottom(view, doc.lines - 1);
  return textBlock(view, lineStart(doc, line)).top + view.documentPadding.top;
}

export function lineBottom(view: EditorView, line: number): number {
  return textBlock(view, lineStart(view.state.doc, Math.min(line, view.state.doc.lines - 1))).bottom + view.documentPadding.top;
}

/** y 所在的行。 */
export function lineAtY(view: EditorView, y: number): number {
  return lineAt(view.state.doc, view.lineBlockAtHeight(y - view.documentPadding.top).from);
}

export interface YRange {
  top: number;
  bottom: number;
}

/**
 * 区间的绘制范围，规则同 DiffDrawUtil.getGutterMarkerPaintRange：
 * 空区间收成一条线，位于上一行底部（文件开头则为第 0 行顶部 +1）。
 */
export function rangeY(view: EditorView, [start, end]: LineRange): YRange {
  if (start >= end) {
    const y = start === 0 ? lineTop(view, 0) + 1 : lineBottom(view, start - 1);
    return { top: y, bottom: y };
  }
  return { top: lineTop(view, start), bottom: lineBottom(view, end - 1) };
}

/** 一次编辑对应的行变化：旧文档 [start,end) 行被替换，行数变化 shift。 */
export interface LineEdit {
  start: number;
  end: number;
  shift: number;
}

/** 从后往前排列，便于依次套用 {@link updateRangeOnModification}。 */
export function lineEdits(changes: ChangeSet, before: Text, after: Text): LineEdit[] {
  const out: LineEdit[] = [];
  changes.iterChanges((fromA, toA, fromB, toB) => {
    const start = lineAt(before, fromA);
    const oldEnd = lineAt(before, toA) + 1;
    const newEnd = lineAt(after, toB) + 1;
    const newStart = lineAt(after, fromB);
    out.push({ start, end: oldEnd, shift: newEnd - newStart - (oldEnd - start) });
  });
  return out.reverse();
}

/** 对应 DiffUtil.updateRangeOnModification：编辑后区间的新位置。damaged 表示边界已不可靠。 */
export function updateRangeOnModification(range: LineRange, edit: LineEdit, greedy = false): { range: LineRange; damaged: boolean } {
  const [start, end] = range;
  const { start: cs, end: ce, shift } = edit;
  if (end <= cs) return { range: [start, end], damaged: false };
  if (start >= ce) return { range: [start + shift, end + shift], damaged: false };
  if (start <= cs && end >= ce) return { range: [start, end + shift], damaged: false };
  const ne = ce + shift;
  if (start >= cs && end <= ce) return { range: greedy ? [cs, ne] : [ne, ne], damaged: true };
  if (start < cs) return { range: [start, greedy ? ne : cs], damaged: true };
  return { range: [greedy ? cs : ne, end + shift], damaged: true };
}
