import { describe, expect, it } from 'vitest';
import type { GraphElement } from '@/api/contract';
import { graphCellWidth, hitTest, metrics, shapes } from './graph';

const round = (n: number) => Math.round(n * 1000) / 1000;

describe('metrics', () => {
  // 规格 6.2 的期望值。
  it.each([
    [22, 1, 11, 15, 8, 1, 3, 7, 3, 11, 5, 2],
    [22, 2, 10.5, 15.5, 8, 1.5, 2.5, 7.5, 3.5, 11.5, 5.5, 2],
    [24, 1, 11, 17, 8, 1, 3, 7, 3, 13, 6, 2],
    [24, 2, 11.5, 16.5, 8.5, 1.5, 2.5, 8.5, 4, 12.5, 6, 2],
    [26, 1, 13, 17, 9, 1, 3, 9, 4, 13, 6, 2],
    [26, 1.25, 12, 18.4, 8.8, 0.8, 2.4, 8.8, 4, 13.6, 6.4, 1.6],
    [26, 1.5, 12.667, 18, 9.333, 0.667, 2, 8.667, 4, 14, 6.667, 2],
    [26, 2, 12.5, 18.5, 9, 1.5, 2.5, 8.5, 4, 13.5, 6.5, 2],
  ])('H=%d s=%d', (h, s, ...want) => {
    const m = metrics(h, s);
    expect([m.center, m.colWidth, m.colCenter, m.line, m.selLine, m.diameter, m.radius, m.headDiameter, m.headRadius, m.headDelta].map(round)).toEqual(want);
  });
});

const node = (pos: number): GraphElement => ({ t: 'node', id: 0, pos, color: 1 });
const edge = (o: Partial<Extract<GraphElement, { t: 'edge' }>>): GraphElement => ({ t: 'edge', id: 1, pos: 0, otherPos: 0, dir: 'down', style: 'solid', color: 1, ...o });

describe('图形', () => {
  const m = metrics(26, 2);
  it('竖直虚线按行高取节距', () => {
    const [s] = shapes([edge({ style: 'dashed' })], m);
    expect(s).toMatchObject({ dash: '15 11', offset: 7.5 });
  });
  it('带箭头的虚线画成实线，终止边留出空隙', () => {
    const [s] = shapes([edge({ style: 'dashed', arrow: true, terminal: true })], m);
    expect(s).toMatchObject({ t: 'line', y2: 26 - 3 });
    expect((s as any).dash).toBeUndefined();
    expect((s as any).arrow).toHaveLength(6);
  });
  it('相邻两行的斜线在行边界相接', () => {
    const [a] = shapes([edge({ pos: 0, otherPos: 1 })], m) as any[];
    const [b] = shapes([edge({ pos: 1, otherPos: 0, dir: 'up' })], m) as any[];
    const at = (s: any, y: number) => s.x1 + ((s.x2 - s.x1) * (y - s.y1)) / (s.y2 - s.y1);
    expect(at(a, 26)).toBeCloseTo(at(b, 0), 6);
  });
  it.each([22, 24, 26].flatMap((h) => [1, 1.25, 1.5, 2].map((s) => [h, s] as const)))('H=%d s=%d：竖线与斜线跨行相接，线宽为奇数个设备像素', (h, s) => {
    const m = metrics(h, s);
    const at = (l: any, y: number) => l.x1 + ((l.x2 - l.x1) * (y - l.y1)) / (l.y2 - l.y1);
    for (const [from, to] of [[0, 0], [2, 2], [0, 1], [1, 0], [0, 3], [4, 1]]) {
      const [a, b] = [shapes([edge({ pos: from, otherPos: to })], m)[0], shapes([edge({ pos: to, otherPos: from, dir: 'up' })], m)[0]] as any[];
      if (from === to) expect([a.y2, b.y2, a.x1]).toEqual([h, 0, b.x1]);
      else expect(at(a, h)).toBeCloseTo(at(b, 0), 6);
    }
    for (const w of [m.line, m.diameter]) expect(Math.round(w * s) % 2).toBe(1);
  });
  it('占宽按 min(6, 推荐宽度) 与本行元素取大', () => {
    expect(graphCellWidth([], 5, 26)).toBe(0);
    expect(graphCellWidth([node(0)], 1, 26)).toBe(18 + 2);
    expect(graphCellWidth([node(0)], 9, 26)).toBe(Math.trunc((6 * 16 * 26) / 22) + 2);
    expect(graphCellWidth([node(0), edge({ pos: 0, otherPos: 3 })], 1, 26)).toBe(Math.trunc((2.5 * 16 * 26) / 22) + 2);
  });
  it('命中：节点优先，其次边，空白为 null', () => {
    const g = [edge({}), node(0)];
    expect(hitTest(g, m, 9, 12.5)?.t).toBe('node');
    expect(hitTest(g, m, 9, 24)?.t).toBe('edge');
    expect(hitTest(g, m, 9, 3)).toBeNull();
    expect(hitTest(g, m, 60, 12)).toBeNull();
  });
});
