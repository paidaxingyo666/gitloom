/** 分栏：左右或上下两块，拖动调整，双击复位。 */
import { useLayoutEffect, useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import './Splitter.css';
import { cx, usePersisted } from './util';

export interface SplitterProps {
  /** horizontal：左右排列；vertical：上下排列。 */
  direction: 'horizontal' | 'vertical';
  first: ReactNode;
  second: ReactNode;
  /** ratio：第一块占比 0..1（窗口缩放时按比例）；px：固定块的像素尺寸。 */
  unit?: 'ratio' | 'px';
  /** unit 为 px 时尺寸固定的一块，默认 first。 */
  fixed?: 'first' | 'second';
  defaultSize: number;
  /** settings.ui 中的持久化键。 */
  storageKey?: string;
  minFirst?: number;
  minSecond?: number;
  /** 折叠某一块；被折叠的内容仍保持挂载。 */
  collapsed?: 'first' | 'second' | null;
  /** line：1px 分隔线；gap：岛屿之间的 6px 空隙；none：只有可拖区域。 */
  divider?: 'line' | 'gap' | 'none';
  onResize?: (size: number) => void;
  className?: string;
  style?: CSSProperties;
}

export function clampSplit(size: number, total: number, minFirst: number, minSecond: number, fixed: 'first' | 'second'): number {
  const [own, other] = fixed === 'first' ? [minFirst, minSecond] : [minSecond, minFirst];
  // 空间不足时先保证固定块的最小值。
  return Math.max(own, Math.min(size, total - other));
}

export function Splitter(p: SplitterProps) {
  const { unit = 'ratio', fixed = 'first', minFirst = 50, minSecond = 50, divider = 'line' } = p;
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = usePersisted(p.storageKey, p.defaultSize);
  const horizontal = p.direction === 'horizontal';
  const thickness = divider === 'gap' ? 6 : divider === 'line' ? 1 : 0;
  const side = unit === 'ratio' ? 'first' : fixed;

  const total = () => (horizontal ? root.current!.clientWidth : root.current!.clientHeight) - thickness;
  // 直接写 CSS 变量，拖动过程中不触发 React 渲染，大列表才能跟手。
  const apply = (px: number) => root.current!.style.setProperty('--split', `${px}px`);
  const toPx = (s: number) => clampSplit(unit === 'ratio' ? s * total() : s, total(), minFirst, minSecond, side);

  useLayoutEffect(() => {
    const el = root.current!;
    const update = () => total() > 0 && apply(toPx(size));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size, unit, side, minFirst, minSecond, horizontal, thickness]);

  const start = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const bar = e.currentTarget;
    const at = horizontal ? e.clientX : e.clientY;
    const from = parseFloat(root.current!.style.getPropertyValue('--split'));
    let px = from;
    let moved = false;
    bar.setPointerCapture(e.pointerId);
    document.documentElement.classList.add(horizontal ? 'resizing-h' : 'resizing-v');
    const move = (m: PointerEvent) => {
      const d = (horizontal ? m.clientX : m.clientY) - at;
      moved ||= Math.abs(d) > 1;
      if (moved) apply((px = clampSplit(from + (side === 'first' ? d : -d), total(), minFirst, minSecond, side)));
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      document.documentElement.classList.remove('resizing-h', 'resizing-v');
      if (!moved) return;
      const next = unit === 'ratio' ? px / total() : Math.round(px);
      setSize(next);
      p.onResize?.(next);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', up, { once: true });
  };

  const pane = (which: 'first' | 'second', node: ReactNode) => (
    <div
      className={cx('split-pane', p.collapsed === which && 'split-hidden')}
      style={!p.collapsed && side === which ? { flex: '0 0 var(--split)' } : undefined}
    >
      {node}
    </div>
  );

  return (
    <div ref={root} className={cx('splitter', `splitter-${p.direction}`, p.className)} style={p.style}>
      {pane('first', p.first)}
      {!p.collapsed && (
        <div
          role="separator"
          aria-orientation={horizontal ? 'vertical' : 'horizontal'}
          className={cx('split-bar', `split-bar-${divider}`)}
          onPointerDown={start}
          onDoubleClick={() => {
            setSize(p.defaultSize);
            p.onResize?.(p.defaultSize);
          }}
        />
      )}
      {pane('second', p.second)}
    </div>
  );
}
