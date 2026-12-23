import { describe, expect, it } from 'vitest';
import { type PathSink, connectorPath, fillPath, normalizeEdge, visibleSlice } from './dividerGeometry';
import { updateRangeOnModification } from './lines';
import { type RangePair, type ScrollGeometry, alignmentSpacers, anchorOffset, rangeFor, syncedScrollTop, targetOffsets, transferLine } from './syncScrollMath';

const pairs: RangePair[] = [
  { left: [10, 10], right: [10, 14] },
  { left: [20, 26], right: [24, 24] },
  { left: [40, 42], right: [38, 45] },
];

const uniform = (lines: number, lh = 20, viewHeight = 300): ScrollGeometry => ({
  lineCount: lines,
  viewHeight,
  lineTop: (l) => Math.min(l, lines) * lh,
  lineAtY: (y) => Math.max(0, Math.min(lines - 1, Math.floor(y / lh))),
});

describe('滚动映射', () => {
  it('没有差异时一一对应', () => {
    expect(rangeFor([], 7, true, 100, 100)).toEqual({ m1: 7, m2: 8, s1: 7, s2: 8 });
  });
  it('取包含该行的区间', () => {
    expect(rangeFor(pairs, 5, true, 60, 63)).toEqual({ m1: 0, m2: 10, s1: 0, s2: 10 });
    expect(rangeFor(pairs, 23, true, 60, 63)).toEqual({ m1: 20, m2: 26, s1: 24, s2: 24 });
    expect(rangeFor(pairs, 23, false, 63, 60)).toEqual({ m1: 14, m2: 24, s1: 10, s2: 20 });
    expect(rangeFor(pairs, 50, true, 60, 63)).toEqual({ m1: 42, m2: 60, s1: 45, s2: 63 });
  });
  it('行转换在较短一侧截断', () => {
    const r = { m1: 20, m2: 26, s1: 24, s2: 24 };
    expect(transferLine(20, r)).toBe(24);
    expect(transferLine(23, r)).toBe(24);
    expect(transferLine(26, r)).toBe(24);
    expect(transferLine(28, r)).toBe(26);
  });
  it.each([true, false])('滚动单调、连续，且块间等速（主侧为左=%s）', (left) => {
    const [m, s] = left ? [uniform(60), uniform(63)] : [uniform(63), uniform(60)];
    let prev = syncedScrollTop(m, s, 0, pairs, left);
    expect(prev).toBe(0);
    for (let y = 1; y < m.lineCount * 20 - 300; y++) {
      const cur = syncedScrollTop(m, s, y, pairs, left);
      const step = cur - prev;
      expect(step, `y=${y}`).toBeGreaterThanOrEqual(0);
      // 主侧为空、对侧为新增的块：与 IDEA 一致，越过该行后从侧一次跳过整块；对侧较长时在块尾补上差额。其余位置每次至多 1px。
      const jumpAt = pairs.some((p) => {
        const [a, b] = left ? p.left : p.right;
        const [c, d] = left ? p.right : p.left;
        return (a === b ? a + 1 : d - c > b - a ? b : -1) * 20 === y + 100;
      });
      if (!jumpAt) expect(step, `y=${y}`).toBeLessThanOrEqual(1);
      prev = cur;
    }
  });
  it('锚点在 1/3 处对齐', () => {
    // 右侧第 24 行起与左侧第 26 行起对应。
    expect(syncedScrollTop(uniform(60), uniform(63), 30 * 20 - 100, pairs, true)).toBe(28 * 20 - 100);
  });
  it('跳转时两侧区间顶对齐，靠近文件头时不越界', () => {
    const g = (top: number, h: number, maxScroll = 5000) => ({ top, bottom: top + h, lineHeight: 20, viewHeight: 600, maxScroll });
    const [a, b] = targetOffsets([g(1000, 60), g(1200, 40)]);
    expect(1000 - a).toBe(1200 - b);
    expect(1000 - a).toBe(200);
    expect(targetOffsets([g(20, 40), g(300, 40)])).toEqual([0, 280]);
    const end = targetOffsets([g(1000, 60, 900), g(1200, 60, 1150)]);
    expect(end[0]).toBeLessThanOrEqual(900);
    expect(1000 - end[0]).toBe(1200 - end[1]);
  });
  it('动画插值与对齐占位', () => {
    expect(anchorOffset({ m1: 0, m2: 100, s1: 0, s2: 50 }, 50)).toBe(25);
    expect(anchorOffset({ m1: 5, m2: 5, s1: 0, s2: 50 }, 5)).toBe(50);
    expect(alignmentSpacers(pairs)).toEqual({ left: [{ beforeLine: 10, lines: 4 }, { beforeLine: 42, lines: 5 }], right: [{ beforeLine: 24, lines: 6 }] });
  });
});

class Recorder implements PathSink {
  points: number[][] = [];
  moveTo(x: number, y: number) {
    this.points.push([x, y]);
  }
  lineTo(x: number, y: number) {
    this.points.push([x, y]);
  }
  bezierCurveTo(...a: [number, number, number, number, number, number]) {
    this.points.push([a[4], a[5]]);
  }
  quadraticCurveTo(...a: [number, number, number, number]) {
    this.points.push([a[2], a[3]]);
  }
  closePath() {}
}

describe('分隔条几何', () => {
  it('空的一侧收成一条线', () => {
    expect(normalizeEdge(40, 40)).toEqual([39, 40]);
    expect(normalizeEdge(40, 80)).toEqual([40, 79]);
    const r = new Recorder();
    fillPath(r, 24, { s1: 40, e1: 40, s2: 60, e2: 100 });
    expect(r.points).toEqual([[0, 39], [24, 60], [24, 100], [0, 41]]);
  });
  it.each([[10, 10], [10, 200], [200, 10]])('波浪连接线两端落在各自的行上 %i→%i', (a, b) => {
    const r = new Recorder();
    connectorPath(r, 24, a, b, 22);
    expect(r.points[0]).toEqual([0, a + 11]);
    expect(r.points[r.points.length - 1]).toEqual([24, b + 11]);
  });
  it('只绘制可见的块', () => {
    const list = Array.from({ length: 1000 }, (_, i) => ({ left: [i * 10, i * 10 + 2] as [number, number], right: [i * 10, i * 10 + 5] as [number, number] }));
    expect(visibleSlice(list, [500, 530], [500, 530])).toEqual([50, 54]);
    expect(visibleSlice([], [0, 10], [0, 10])).toEqual([0, 0]);
  });
});

describe('编辑后区间更新', () => {
  const edit = { start: 10, end: 12, shift: 3 };
  it.each([
    [[2, 5], [2, 5], false],
    [[20, 22], [23, 25], false],
    [[8, 14], [8, 17], false],
    [[11, 12], [15, 15], true],
    [[8, 11], [8, 10], true],
    [[11, 14], [15, 17], true],
  ] as const)('%j → %j', (from, to, damaged) => {
    expect(updateRangeOnModification([from[0], from[1]], edit)).toEqual({ range: to, damaged });
  });
});
