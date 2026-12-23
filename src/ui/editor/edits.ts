/** 按行替换文本，换行处理规则同 DiffUtil.applyModification。 */
import type { ChangeSpec, Text } from '@codemirror/state';
import { lineEnd, lineStart } from './lines';
import type { LineRange } from './types';

/** 把 [start,end) 行替换为 lines；返回 null 表示无需改动。 */
export function replaceLinesChange(doc: Text, [start, end]: LineRange, lines: readonly string[]): ChangeSpec | null {
  const text = lines.join('\n');
  if (start >= end) {
    if (!lines.length) return null;
    if (start >= doc.lines) return { from: doc.length, insert: `\n${text}` };
    return { from: lineStart(doc, start), insert: `${text}\n` };
  }
  const from = lineStart(doc, start);
  const to = lineEnd(doc, end - 1);
  if (lines.length) return { from, to, insert: text };
  // 删除整行时连同前一个换行；从文件头开始则连同后一个换行。
  if (start > 0) return { from: from - 1, to };
  return { from, to: Math.min(to + 1, doc.length) };
}

/** 两段文本的最小替换区间，用于外部更新时保留光标、滚动与折叠。 */
export function minimalChange(before: string, after: string): { from: number; to: number; insert: string } | null {
  if (before === after) return null;
  const max = Math.min(before.length, after.length);
  let a = 0;
  while (a < max && before.charCodeAt(a) === after.charCodeAt(a)) a++;
  let b = 0;
  while (b < max - a && before.charCodeAt(before.length - 1 - b) === after.charCodeAt(after.length - 1 - b)) b++;
  // 不拆开代理对。
  if (a > 0 && isHigh(before.charCodeAt(a - 1))) a--;
  if (b > 0 && isLow(before.charCodeAt(before.length - b))) b--;
  return { from: a, to: before.length - b, insert: after.slice(a, after.length - b) };
}

const isHigh = (c: number) => c >= 0xd800 && c < 0xdc00;
const isLow = (c: number) => c >= 0xdc00 && c < 0xe000;
