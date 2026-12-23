/**
 * 浏览器对元素高度有上限（约 3300 万物理像素，高 DPI 下按倍数缩小）。总高度超过 MAX_HEIGHT 时，
 * 滚动条走压缩后的物理高度，内容仍按真实行高排布：virtual 为内容坐标，physical 为滚动条坐标。
 */
export const MAX_HEIGHT = 10_000_000;

export interface ScrollScale {
  /** 内容真实总高。 */
  total: number;
  /** 滚动区元素的高度。 */
  physical: number;
  viewport: number;
}

export function makeScale(total: number, viewport: number, max = MAX_HEIGHT): ScrollScale {
  return { total, physical: Math.min(total, max), viewport };
}

export const isScaled = (s: ScrollScale) => s.physical < s.total;
export const maxVirtual = (s: ScrollScale) => Math.max(0, s.total - s.viewport);
const maxPhysical = (s: ScrollScale) => Math.max(0, s.physical - s.viewport);

export function toVirtual(s: ScrollScale, physicalTop: number): number {
  const m = maxPhysical(s);
  return !isScaled(s) || m === 0 ? physicalTop : Math.min(1, Math.max(0, physicalTop / m)) * maxVirtual(s);
}

export function toPhysical(s: ScrollScale, virtualTop: number): number {
  const v = Math.min(maxVirtual(s), Math.max(0, virtualTop));
  const m = maxVirtual(s);
  return !isScaled(s) || m === 0 ? v : (v / m) * maxPhysical(s);
}

/** 需要渲染的行区间。起止按 STEP 取整，滚动几行内不必重渲。 */
export function visibleWindow(top: number, viewport: number, rowHeight: number, count: number, overscan: number, step = 8): [number, number] {
  if (count === 0) return [0, 0];
  const first = Math.floor(top / rowHeight) - overscan;
  const last = Math.ceil((top + viewport) / rowHeight) + overscan;
  const from = Math.min(Math.max(0, Math.floor(first / step) * step), Math.max(0, count - 1));
  return [from, Math.min(count, Math.max(from + 1, Math.ceil(last / step) * step))];
}
