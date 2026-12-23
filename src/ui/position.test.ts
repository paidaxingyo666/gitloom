import { describe, expect, it } from 'vitest';
import { computePosition, pointRect } from './position';

const view = { width: 1000, height: 600 };
const size = { width: 200, height: 300 };

describe('computePosition', () => {
  it('默认放在锚点下方并左对齐', () => {
    const p = computePosition({ left: 100, top: 50, right: 180, bottom: 78 }, size, view, 'bottom-start', 2);
    expect(p).toMatchObject({ left: 100, top: 80, placement: 'bottom-start' });
  });
  it('下方放不下且上方更宽裕时翻转', () => {
    const p = computePosition({ left: 100, top: 500, right: 180, bottom: 528 }, size, view, 'bottom-start', 2);
    expect(p).toMatchObject({ top: 198, placement: 'top-start' });
  });
  it('两侧都放不下时选较大的一侧并限制高度', () => {
    const p = computePosition({ left: 0, top: 350, right: 80, bottom: 370 }, { width: 200, height: 900 }, view, 'bottom-start');
    expect(p.placement).toBe('top-start');
    expect(p.maxHeight).toBe(346);
    expect(p.top).toBe(4);
  });
  it('水平方向平移进窗口', () => {
    expect(computePosition({ left: 950, top: 10, right: 990, bottom: 30 }, size, view, 'bottom-start').left).toBe(796);
    expect(computePosition({ left: 5, top: 10, right: 40, bottom: 30 }, size, view, 'bottom-end').left).toBe(4);
  });
  it('子菜单右侧放不下时翻到左侧', () => {
    expect(computePosition({ left: 700, top: 100, right: 900, bottom: 124 }, size, view, 'right-start', 2)).toMatchObject({ left: 498, top: 100, placement: 'left-start' });
  });
  it('右下角的右键菜单不越界', () => {
    const p = computePosition(pointRect(995, 595), size, view, 'bottom-start');
    expect(p.left + size.width).toBeLessThanOrEqual(view.width);
    expect(p.top + size.height).toBeLessThanOrEqual(view.height);
  });
  it('居中', () => {
    expect(computePosition(pointRect(0, 0), size, view, 'center')).toMatchObject({ left: 400, top: 150 });
  });
});
