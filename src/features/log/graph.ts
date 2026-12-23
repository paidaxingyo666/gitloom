/** 提交图单行的几何：像素对齐、图形、占宽、命中测试（PaintParameters、SimpleGraphCellPainter）。 */
import type { GraphElement } from '@/api/contract';

const BASE = 22;
const MAX_WIDTH = 6;
const EPS = 1e-6;

export interface Metrics {
  /** 行高与设备像素比。 */
  h: number;
  s: number;
  center: number;
  colWidth: number;
  colCenter: number;
  line: number;
  selLine: number;
  diameter: number;
  radius: number;
  headDiameter: number;
  headRadius: number;
  headDelta: number;
}

const memo = new Map<string, Metrics>();

/** 圆直径与线宽都取奇数个设备像素，使圆心与竖线落在同一像素上。 */
export function metrics(h: number, s: number): Metrics {
  const key = `${h}|${s}`;
  let m = memo.get(key);
  if (m) return m;
  const odd = (u: number) => {
    let d = Math.floor(u * s + EPS);
    if (d % 2 === 0) d--;
    return d / s;
  };
  const any = (u: number) => Math.floor(u * s + EPS) / s;
  const line = Math.max(odd((1.5 * h) / BASE), 1 / s);
  const diameter = odd((8 * h) / BASE);
  const headDiameter = odd((12 * h) / BASE);
  m = {
    h, s,
    center: odd(h / 2),
    colWidth: odd((16 * h) / BASE),
    colCenter: any((8 * h) / BASE),
    line,
    selLine: Math.max(odd((2.5 * h) / BASE), line + 2 / s),
    diameter,
    radius: any(diameter / 2),
    headDiameter,
    headRadius: any(headDiameter / 2),
    headDelta: any((2 * h) / BASE),
  };
  memo.set(key, m);
  return m;
}

/** 图占用的宽度，即文字起点；每行不同。 */
export function graphCellWidth(graph: readonly GraphElement[], recommended: number, h: number): number {
  if (!graph.length) return 0;
  let m = 0;
  for (const e of graph) m = Math.max(m, e.pos, e.t === 'edge' ? (e.pos + e.otherPos) / 2 : 0);
  m = Math.max(m + 1, Math.min(MAX_WIDTH, recommended));
  return Math.trunc((m * 16 * h) / BASE) + Math.trunc((2 * h) / BASE);
}

export type Shape =
  | { t: 'circle'; id: number; cx: number; cy: number; r: number; color: number; head?: { mid: number; inner: number } }
  | { t: 'line'; id: number; x1: number; y1: number; x2: number; y2: number; color: number; dash?: string; offset?: number; arrow?: [number, number, number, number, number, number] };

const C = Math.sqrt(0.7);
const K = Math.sqrt(0.3);

/** 绘制用的图形；Java2D 会把奇数宽描边归一到像素中心，这里用 half 补上。 */
export function shapes(graph: readonly GraphElement[], m: Metrics): Shape[] {
  const half = 0.5 / m.s;
  const x = (p: number) => m.colWidth * p + m.colCenter + half;
  const cy = m.center + half;
  return graph.map((e): Shape => {
    if (e.t === 'node') {
      const cx = x(e.pos);
      if (!e.head) return { t: 'circle', id: e.id, cx, cy, r: m.diameter / 2, color: e.color };
      return { t: 'circle', id: e.id, cx, cy, r: m.headDiameter / 2, color: e.color, head: { mid: m.headDiameter / 2 - m.headDelta, inner: m.headDiameter / 2 - 2 * m.headDelta } };
    }
    const down = e.dir === 'down';
    const x1 = x(e.pos);
    let x2 = x1;
    let y2: number;
    let tip: [number, number];
    if (e.pos === e.otherPos) {
      const gap = e.terminal ? m.radius / 2 + 1 : 0;
      y2 = down ? m.h - gap : gap;
      tip = [x2, y2];
    } else {
      x2 = x(e.otherPos);
      y2 = down ? m.h + cy : cy - m.h;
      tip = [(x1 + x2) / 2, (cy + y2) / 2];
    }
    const s: Shape = { t: 'line', id: e.id, x1, y1: cy, x2, y2, color: e.color };
    if (e.arrow) {
      const len = Math.hypot(x1 - tip[0], cy - tip[1]) || 1;
      const vx = ((x1 - tip[0]) / len) * 0.3 * m.h;
      const vy = ((cy - tip[1]) / len) * 0.3 * m.h;
      s.arrow = [tip[0] + vx * C - vy * K, tip[1] + vx * K + vy * C, tip[0], tip[1], tip[0] + vx * C + vy * K, tip[1] - vx * K + vy * C];
    } else if (e.style === 'dashed') {
      const len = e.pos === e.otherPos ? m.h : Math.hypot(x2 - x1, y2 - cy);
      const space = m.h / 2 - 2;
      const dash = len / Math.max(1, Math.floor(len / m.h)) - space;
      s.dash = `${dash} ${space}`;
      s.offset = dash / 2;
    }
    return s;
  });
}

/** 指针下的图元素；先节点后边。坐标相对提交列左上角。 */
export function hitTest(graph: readonly GraphElement[], m: Metrics, px: number, py: number): GraphElement | null {
  const x = (p: number) => m.colWidth * p + m.colCenter;
  for (const e of graph) if (e.t === 'node' && Math.hypot(x(e.pos) - px, m.center - py) <= (e.head ? m.headRadius : m.radius)) return e;
  for (const e of graph) {
    if (e.t !== 'edge') continue;
    const [x1, y1, x2] = [x(e.pos), m.center, x(e.otherPos)];
    const y2 = e.dir === 'down' ? m.h + m.center : m.center - m.h;
    if (Math.hypot(x1 - px, y1 - py) + Math.hypot(x2 - px, y2 - py) < Math.hypot(x1 - x2, y1 - y2) + m.line) return e;
  }
  return null;
}
