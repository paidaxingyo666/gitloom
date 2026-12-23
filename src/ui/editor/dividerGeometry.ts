/** 分隔条连接带与波浪线的几何，对应 DiffDividerDrawUtil 与 DiffLineSeparatorRenderer。 */
import { WAVE_STEP } from './waveStep';

/** CanvasRenderingContext2D 与 Path2D 的公共子集，便于测试。 */
export interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void;
  quadraticCurveTo(x1: number, y1: number, x: number, y: number): void;
  closePath(): void;
}

export interface Trapezium {
  s1: number;
  e1: number;
  s2: number;
  e2: number;
}

/** 空或极窄的一侧归一为 1px 高，保证仍可见。 */
export function normalizeEdge(start: number, end: number): [number, number] {
  return end - start < 2 ? [start - 1, start] : [start, end - 1];
}

const CTRL1 = 0.3;
const CTRL2 = 0.7;

export function fillPath(p: PathSink, w: number, t: Trapezium) {
  const [s1, e1] = normalizeEdge(t.s1, t.e1);
  const [s2, e2] = normalizeEdge(t.s2, t.e2);
  p.moveTo(0, s1);
  p.bezierCurveTo(w * CTRL1, s1, w * CTRL2, s2, w, s2);
  p.lineTo(w, e2 + 1);
  p.bezierCurveTo(w * CTRL2, e2 + 1, w * CTRL1, e1 + 1, 0, e1 + 1);
  p.closePath();
}

/** 上、下、中三条曲线；中线用于防止极细的带子在抗锯齿下断开。 */
export function edgePath(p: PathSink, w: number, t: Trapezium, which: 'top' | 'bottom' | 'middle') {
  const [s1, e1] = normalizeEdge(t.s1, t.e1);
  const [s2, e2] = normalizeEdge(t.s2, t.e2);
  const a = which === 'top' ? s1 : which === 'bottom' ? e1 : (s1 + e1) / 2;
  const b = which === 'top' ? s2 : which === 'bottom' ? e2 : (s2 + e2) / 2;
  p.moveTo(0, a + 0.5);
  p.bezierCurveTo(w * CTRL1, a + 0.5, w * CTRL2, b + 0.5, w, b + 0.5);
}

const WAVE_HEIGHT = 3;

/** 连接两侧折叠行的波浪线。y1、y2 为两侧折叠行顶部。 */
export function connectorPath(p: PathSink, w: number, top1: number, top2: number, lineHeight: number) {
  const step = Math.max(w / 6, 2) || WAVE_STEP;
  const h = WAVE_HEIGHT;
  const align = Math.floor((lineHeight - 2 * h - 2) / 2) + h + 1;
  const y1 = top1 + align;
  const y2 = top2 + align;
  p.moveTo(0, y1);
  if (Math.abs(y2 - y1) / w < 0.2) {
    const mx = w / 2;
    const my = (y1 + y2) / 2;
    if (w > 5 * step) {
      p.quadraticCurveTo(step * 0.5, y1 + h, step, y1 + h);
      p.quadraticCurveTo(step * 1.5, y1 + h, step * 2, my);
      p.quadraticCurveTo(step * 2.5, my - h, mx, my - h);
      p.quadraticCurveTo(w - step * 2.5, my - h, w - step * 2, my);
      p.quadraticCurveTo(w - step * 1.5, y2 + h, w - step, y2 + h);
      p.quadraticCurveTo(w - step * 0.5, y2 + h, w, y2);
    } else p.quadraticCurveTo(mx, my + 2 * h, w, y2);
  } else if (y1 > y2) {
    p.bezierCurveTo(step * 0.125, y1 + h * 0.125, step * 0.125, y1 + h * 0.5, step * 0.5, y1 + h * 0.5);
    p.bezierCurveTo(w - step * 2, y1 + h * 0.5, w - step * 2, y2 + 4 * h, w, y2);
  } else {
    p.bezierCurveTo(step * 2, y1 + 4 * h, step * 2, y2 + h * 0.5, w - step * 0.5, y2 + h * 0.5);
    p.bezierCurveTo(w - step * 0.125, y2 + h * 0.5, w - step * 0.125, y2 + h * 0.125, w, y2);
  }
}

/**
 * 可见的块：两侧都在视口之上的跳过，两侧都在视口之下的停止。
 * 返回 [起, 止) 下标。
 */
export function visibleSlice(
  chunks: readonly { left: readonly [number, number]; right: readonly [number, number] }[],
  left: readonly [number, number],
  right: readonly [number, number],
): [number, number] {
  let lo = 0;
  let hi = chunks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (left[0] > chunks[mid].left[1] && right[0] > chunks[mid].right[1]) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < chunks.length && !(left[1] < chunks[end].left[0] && right[1] < chunks[end].right[0])) end++;
  return [lo, end];
}
