import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { type MergeDef, initialStates } from './model';
import { dividerChunks, neighbor, paneMarks, touches } from './view';

const def = (index: number, p: Partial<MergeDef>): MergeDef => ({ index, type: 'modified', conflict: false, resolvable: false, left: [0, 1], base: [0, 1], right: [0, 1], leftChanged: true, rightChanged: true, inner: null, ...p });
const defs = [
  def(0, { left: [1, 2], base: [1, 2], right: [1, 2], rightChanged: false }),
  def(1, { type: 'conflict', conflict: true, left: [4, 5], base: [4, 5], right: [4, 6], inner: { left: [[0, 1]], base: [[0, 2]], right: [] } }),
  def(2, { type: 'added', left: [8, 8], base: [8, 8], right: [9, 10], leftChanged: false }),
];
const states = initialStates(defs);
const inner = defs.map((d) => d.inner);
const doc = Text.of(Array.from({ length: 12 }, (_, i) => `line${i}`));

describe('合并视图的标记', () => {
  it('没有改动的一侧不标', () => {
    expect(paneMarks(doc, defs, states, inner, 'left').lines.map((m) => m.range)).toEqual([[1, 2], [4, 5]]);
    expect(paneMarks(doc, defs, states, inner, 'base').lines).toHaveLength(3);
    expect(dividerChunks(defs, states, 'right').map((c) => c.type)).toEqual(['conflict', 'added']);
  });
  it('有行内差异时淡化整行', () => {
    const m = paneMarks(doc, defs, states, inner, 'base');
    expect(m.lines[1].editor).toBe('faded');
    expect(m.inline).toEqual([{ from: 24, to: 26, type: 'conflict' }]);
  });
  it('处理完的一侧只留点线', () => {
    const next = states.map((s, i) => (i === 1 ? { ...s, left: true } : s));
    expect(paneMarks(doc, defs, next, inner, 'left').lines[1]).toMatchObject({ editor: 'none', border: 'dotted' });
    expect(paneMarks(doc, defs, next, inner, 'base').lines[1].editor).toBe('faded');
    expect(dividerChunks(defs, next, 'left')[1].resolved).toBe(true);
  });
});

describe('导航', () => {
  it('左栏跳过只有右侧改动的', () => {
    expect(neighbor(defs, states, 'left', 4, 1)).toBe(-1);
    expect(neighbor(defs, states, 'base', 4, 1)).toBe(2);
    expect(neighbor(defs, states, 'base', 0, 1)).toBe(0);
  });
  it('跳过已解决的', () => {
    const next = states.map((s, i) => (i === 1 ? { ...s, left: true, right: true } : s));
    expect(neighbor(defs, next, 'base', 1, 1)).toBe(2);
    expect(neighbor(defs, next, 'base', 11, -1)).toBe(2);
    expect(neighbor(defs, next, 'base', 8, -1)).toBe(0);
    expect(neighbor(defs, next, 'base', 1, -1)).toBe(-1);
  });
  it('选区命中', () => {
    expect(touches([[3, 4]], [3, 3])).toBe(true);
    expect(touches([[2, 3]], [3, 5])).toBe(false);
    expect(touches([[2, 4]], [3, 5])).toBe(true);
  });
});
