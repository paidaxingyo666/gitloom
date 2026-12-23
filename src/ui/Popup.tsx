/** 锚定浮层：定位、翻转、外部点击与 Esc 关闭、可嵌套、可调整大小。 */
import { useLayoutEffect, useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import './Popup.css';
import { useFocusScope, useLayer } from './layers';
import type { DismissReason } from './layers';
import { computePosition } from './position';
import type { Placement, Rect } from './position';
import { cx, focusables, isolateEvents, usePersisted } from './util';

export type Anchor = Element | RefObject<Element | null> | Rect | null;

export function anchorElement(a: Anchor | undefined): Element | null {
  if (!a) return null;
  if (a instanceof Element) return a;
  return 'current' in a ? a.current : null;
}

export function anchorRect(a: Anchor | undefined): Rect | null {
  const el = anchorElement(a);
  if (el) return el.getBoundingClientRect();
  return a && 'left' in a ? a : null;
}

export interface PopupProps {
  /** 锚点元素、ref 或矩形；为空时居中。 */
  anchor?: Anchor;
  placement?: Placement;
  gap?: number;
  onClose: (reason: DismissReason) => void;
  /** 打开时聚焦内部第一个可聚焦元素（或 data-autofocus），默认 true。 */
  autoFocus?: boolean;
  /** 与锚点等宽（最小宽度）。 */
  matchWidth?: boolean;
  /** 同组浮层互相不触发外部点击关闭。 */
  group?: unknown;
  /** 允许拖动右下角调整大小；给出 sizeKey 时记忆尺寸。 */
  resizable?: boolean;
  sizeKey?: string;
  minWidth?: number;
  minHeight?: number;
  className?: string;
  style?: CSSProperties;
  role?: string;
  'aria-label'?: string;
  /** 窗口失活时是否关闭，默认 true。 */
  closeOnWindowBlur?: boolean;
  children: ReactNode;
}

export function focusFirst(root: HTMLElement) {
  if (root.contains(document.activeElement) && document.activeElement !== root) return;
  const target = root.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(root)[0] ?? root;
  target.focus({ preventScroll: true });
}

export function Popup(p: PopupProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = usePersisted<{ w: number; h: number } | null>(p.sizeKey && `popup.${p.sizeKey}`, null);
  const z = useLayer(ref, {
    anchor: () => anchorElement(p.anchor),
    group: p.group,
    dismiss: (r) => {
      if (r !== 'blur' || p.closeOnWindowBlur !== false) p.onClose(r);
    },
  });
  useFocusScope(ref, p.autoFocus !== false && focusFirst);

  // 调用方常在 render 里新建矩形，按值比较以免每次渲染都重新定位。
  const anchorKey = p.anchor && 'left' in p.anchor && !(p.anchor instanceof Element) ? `${p.anchor.left},${p.anchor.top},${p.anchor.right},${p.anchor.bottom}` : p.anchor;
  const latest = useRef(p);
  latest.current = p;
  useLayoutEffect(() => {
    const el = ref.current!;
    let side: Placement | undefined;
    const place = () => {
      const { anchor, placement = 'bottom-start', gap = 0, matchWidth } = latest.current;
      const rect = anchorRect(anchor);
      if (matchWidth && rect) el.style.minWidth = `${rect.right - rect.left}px`;
      el.style.maxHeight = '';
      const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
      const box = { width: el.offsetWidth, height: el.offsetHeight };
      const pos = rect ? computePosition(rect, box, viewport, side ?? placement, gap) : computePosition({ left: 0, top: 0, right: 0, bottom: 0 }, box, viewport, 'center');
      // 内容变化后留在原来那一侧，避免过滤时上下跳动。
      side = rect ? pos.placement : undefined;
      el.style.left = `${pos.left}px`;
      el.style.top = `${pos.top}px`;
      el.style.maxHeight = `${pos.maxHeight}px`;
      el.style.maxWidth = `${pos.maxWidth}px`;
    };
    place();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    ro?.observe(el);
    window.addEventListener('resize', place);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchorKey]);

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = ref.current!;
    const grip = e.currentTarget;
    const from = { x: e.clientX, y: e.clientY, w: el.offsetWidth, h: el.offsetHeight };
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      el.style.width = `${Math.max(p.minWidth ?? 160, from.w + m.clientX - from.x)}px`;
      el.style.height = `${Math.max(p.minHeight ?? 80, from.h + m.clientY - from.y)}px`;
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      setSize({ w: el.offsetWidth, h: el.offsetHeight });
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', up, { once: true });
  };

  return createPortal(
    <div
      {...isolateEvents}
      ref={ref}
      className={cx('popup', p.className)}
      role={p.role ?? 'dialog'}
      aria-label={p['aria-label']}
      tabIndex={-1}
      style={{ minHeight: p.resizable ? p.minHeight : undefined, ...p.style, ...(size && p.resizable ? { width: size.w, height: size.h } : null), zIndex: z }}
    >
      {p.children}
      {p.resizable && <div className="popup-grip" onPointerDown={startResize} />}
    </div>,
    document.body,
  );
}
