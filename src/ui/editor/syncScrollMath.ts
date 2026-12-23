/** 同步滚动的纯计算部分，算法对应 IDEA 的 BaseSyncScrollable 与 SyncScrollSupport。 */
import type { LineRange } from './types';

/** 两侧对应的一处差异。 */
export interface RangePair {
  left: LineRange;
  right: LineRange;
}

/** 主侧 [m1,m2) 对应从侧 [s1,s2)。 */
export interface Transfer {
  m1: number;
  m2: number;
  s1: number;
  s2: number;
}

/**
 * 取包含主侧 line 的对应区间。边界点依次为 (0,0)、每处差异的起止点、(行数, 行数)，
 * 停在第一个主侧坐标 >= line 的点，返回最近两点。
 */
export function rangeFor(pairs: readonly RangePair[], line: number, masterIsLeft: boolean, masterLines: number, slaveLines: number): Transfer {
  if (!pairs.length) return { m1: line, m2: line + 1, s1: line, s2: line + 1 };
  const mk = masterIsLeft ? 'left' : 'right';
  const sk = masterIsLeft ? 'right' : 'left';
  // 二分定位到第一个终点 >= line 的差异，避免上万处差异时线性扫描。
  let lo = 0;
  let hi = pairs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pairs[mid][mk][1] >= line) hi = mid;
    else lo = mid + 1;
  }
  const prev: LineRange = lo === 0 ? [0, 0] : [pairs[lo - 1][mk][1], pairs[lo - 1][sk][1]];
  if (line <= 0) return { m1: 0, m2: 0, s1: 0, s2: 0 };
  if (lo === pairs.length) return { m1: prev[0], m2: masterLines, s1: prev[1], s2: slaveLines };
  const m = pairs[lo][mk];
  const s = pairs[lo][sk];
  if (m[0] >= line) return { m1: prev[0], m2: m[0], s1: prev[1], s2: s[0] };
  return { m1: m[0], m2: m[1], s1: s[0], s2: s[1] };
}

export function transferLine(line: number, r: Transfer): number {
  if (line === r.m1) return r.s1;
  if (line === r.m2) return r.s2;
  if (line > r.m2) return line - r.m2 + r.s2;
  return Math.min(r.s1 + (line - r.m1), r.s2);
}

/** 滚动计算所需的几何信息；y 相对滚动内容顶端。 */
export interface ScrollGeometry {
  lineCount: number;
  viewHeight: number;
  lineTop(line: number): number;
  lineAtY(y: number): number;
}

/**
 * 求从侧的 scrollTop。锚点位于视口 1/3 高处。
 *
 * IDEA 以可视行为单位换算再补上行内相位，并用“只向前/只向后”规则抑制抖动；
 * 这里直接在像素上做同样的分段映射，折叠、软换行与占位块都已体现在 lineTop 中，
 * 经过从侧较短的块时自然停住，不需要额外的防抖规则。
 */
export function syncedScrollTop(master: ScrollGeometry, slave: ScrollGeometry, masterScrollTop: number, pairs: readonly RangePair[], masterIsLeft: boolean): number {
  const mid = Math.floor(master.viewHeight / 3);
  const y = masterScrollTop + mid;
  const line = master.lineAtY(y);
  let r = rangeFor(pairs, line, masterIsLeft, master.lineCount, slave.lineCount);
  if (pairs.length && line >= r.m2 && line < master.lineCount) {
    // line 恰为区间终点：若后继区间在主侧非空则归后继，避免先前进再退回。
    const next = rangeFor(pairs, line + 1, masterIsLeft, master.lineCount, slave.lineCount);
    if (next.m1 === line && next.m2 > line && next.s1 === r.s2) r = next;
  }
  const m1 = master.lineTop(r.m1);
  const m2 = master.lineTop(r.m2);
  const s1 = slave.lineTop(r.s1);
  const s2 = slave.lineTop(r.s2);
  const target = y >= m2 ? y - m2 + s2 : Math.min(s1 + (y - m1), s2);
  return target - mid;
}

export interface TargetGeometry {
  top: number;
  /** 区间末尾再加一行的底部。 */
  bottom: number;
  lineHeight: number;
  viewHeight: number;
  maxScroll: number;
}

/** 跳转到某处差异时各侧的 scrollTop，对应 SyncScrollSupport.getTargetOffsets。 */
export function targetOffsets(sides: readonly TargetGeometry[]): number[] {
  const height = (g: TargetGeometry) => g.bottom - g.top;
  const gap = (g: TargetGeometry) => 2 * g.lineHeight;
  let shift = Math.min(
    ...sides.map((g) => (2 * gap(g) + height(g) <= g.viewHeight ? Math.min(g.viewHeight - gap(g) - height(g), Math.floor(g.viewHeight / 3)) : gap(g))),
  );
  shift = Math.min(shift, ...sides.map((g) => g.top));
  const offsets = sides.map((g) => g.top - shift);
  if (sides.every((g, i) => g.maxScroll > offsets[i])) return offsets.map((o) => Math.max(o, 0));
  // 某侧已到文件末尾：以它能达到的位置为准重新对齐，但始终露出区间首行。
  shift = Math.max(0, ...sides.map((g) => g.top - g.maxScroll));
  return sides.map((g) => {
    const o = g.top - shift + Math.max(shift + height(g) + gap(g) - g.viewHeight, 0);
    return clampScroll(Math.min(o, g.top - gap(g)), g.maxScroll);
  });
}

const clampScroll = (v: number, max: number) => Math.max(0, Math.min(v, max));

/** 动画跳转期间，从侧按主侧进度插值。 */
export function anchorOffset(a: { m1: number; m2: number; s1: number; s2: number }, y: number): number {
  const p = a.m1 === a.m2 || y === a.m2 ? 1 : (y - a.m1) / (a.m2 - a.m1);
  return a.s1 + Math.trunc((a.s2 - a.s1) * p);
}

/** 每侧对应块等高所需的占位（以行计），用于“对齐变更”模式。 */
export function alignmentSpacers(pairs: readonly RangePair[]): { left: { beforeLine: number; lines: number }[]; right: { beforeLine: number; lines: number }[] } {
  const out = { left: [] as { beforeLine: number; lines: number }[], right: [] as { beforeLine: number; lines: number }[] };
  for (const { left, right } of pairs) {
    const d = left[1] - left[0] - (right[1] - right[0]);
    if (d > 0) out.right.push({ beforeLine: right[1], lines: d });
    else if (d < 0) out.left.push({ beforeLine: left[1], lines: -d });
  }
  return out;
}
