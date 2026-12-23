/** 浮层定位：纯计算，便于测试。 */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export type Side = 'top' | 'bottom' | 'left' | 'right';
export type Placement = Side | `${Side}-start` | `${Side}-end` | 'center';

export interface Position {
  left: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
  placement: Placement;
}

const OPPOSITE: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));

export function computePosition(
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: Placement,
  gap = 0,
  margin = 4,
): Position {
  const maxW = viewport.width - margin * 2;
  const maxH = viewport.height - margin * 2;
  if (placement === 'center') {
    const w = Math.min(size.width, maxW);
    const h = Math.min(size.height, maxH);
    return { left: Math.round((viewport.width - w) / 2), top: Math.round((viewport.height - h) / 2), maxWidth: maxW, maxHeight: maxH, placement };
  }
  let [side, align] = placement.split('-') as [Side, 'start' | 'end' | undefined];
  const room: Record<Side, number> = {
    top: anchor.top - gap - margin,
    bottom: viewport.height - anchor.bottom - gap - margin,
    left: anchor.left - gap - margin,
    right: viewport.width - anchor.right - gap - margin,
  };
  const vertical = side === 'top' || side === 'bottom';
  const need = vertical ? size.height : size.width;
  if (need > room[side] && room[OPPOSITE[side]] > room[side]) side = OPPOSITE[side];

  // 子菜单两侧都放不下时允许盖住锚点，宽度不能被压缩到不可读。
  const maxHeight = vertical ? Math.max(room[side], 60) : maxH;
  const h = Math.min(size.height, maxHeight);
  const w = Math.min(size.width, maxW);
  let left: number;
  let top: number;
  if (vertical) {
    top = side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - h;
    left = align === 'start' ? anchor.left : align === 'end' ? anchor.right - w : (anchor.left + anchor.right - w) / 2;
  } else {
    left = side === 'right' ? anchor.right + gap : anchor.left - gap - w;
    top = align === 'start' ? anchor.top : align === 'end' ? anchor.bottom - h : (anchor.top + anchor.bottom - h) / 2;
  }
  return {
    left: Math.round(clamp(left, margin, viewport.width - margin - w)),
    top: Math.round(clamp(top, margin, viewport.height - margin - h)),
    maxWidth: maxW,
    maxHeight,
    placement: (align ? `${side}-${align}` : side) as Placement,
  };
}

/** 右键菜单：以鼠标点为锚，向右下展开；放不下时向左、向上翻，与系统菜单一致。 */
export function pointRect(x: number, y: number): Rect {
  return { left: x, top: y, right: x, bottom: y };
}
