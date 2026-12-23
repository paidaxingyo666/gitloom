/**
 * 工具提示。全局只有一个实例：控件只挂几个事件处理函数，不产生逐个组件的状态。
 * 用法：`<button {...tip('Refresh', { shortcut })}>`，或包裹式 `<Tooltip content="…"><X/></Tooltip>`。
 */
import { cloneElement, useLayoutEffect, useRef } from 'react';
import type { FocusEvent, MouseEvent, ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import './Tooltip.css';
import { computePosition } from './position';
import type { Placement } from './position';
import { cx, isFocusVisible } from './util';

export interface TipOptions {
  shortcut?: string;
  /** 给出描述或链接时按 HelpTooltip 样式显示（粗体标题 + 说明）。 */
  description?: ReactNode;
  link?: { text: string; run: () => void };
  placement?: Placement;
  /** 只有文本被截断时才显示。 */
  onlyIfTruncated?: boolean;
}

interface Tip extends TipOptions {
  el: Element;
  content: ReactNode;
}

const useTip = create<{ tip: Tip | null }>(() => ({ tip: null }));

const SHOW_DELAY = 500;
const RESHOW_DELAY = 60;
const HIDE_DELAY = 150;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let hiddenAt = 0;
let overTip = false;
let installed = false;

export function hideTooltip() {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  if (!useTip.getState().tip) return;
  hiddenAt = Date.now();
  overTip = false;
  useTip.setState({ tip: null });
}

function install() {
  if (installed) return;
  installed = true;
  const inside = (e: Event) => e.target instanceof Element && !!e.target.closest('.tooltip');
  for (const n of ['pointerdown', 'keydown', 'wheel'] as const) document.addEventListener(n, (e) => inside(e) || hideTooltip(), { capture: true, passive: true });
  window.addEventListener('blur', hideTooltip);
  // 触发元素被移除时不会有 mouseleave。
  document.addEventListener('mousemove', () => {
    const t = useTip.getState().tip;
    if (t && !t.el.isConnected) hideTooltip();
  });
}

export function showTooltip(el: Element, content: ReactNode, opts: TipOptions = {}, delay = Date.now() - hiddenAt < 300 ? RESHOW_DELAY : SHOW_DELAY) {
  install();
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  if (!content) return;
  showTimer = setTimeout(() => {
    if (!el.isConnected || (opts.onlyIfTruncated && el.scrollWidth <= el.clientWidth)) return;
    useTip.setState({ tip: { el, content, ...opts } });
  }, delay);
}

function scheduleHide() {
  clearTimeout(showTimer);
  const t = useTip.getState().tip;
  if (!t) return;
  clearTimeout(hideTimer);
  // 带链接的提示要给鼠标移入留时间。
  hideTimer = setTimeout(() => !overTip && hideTooltip(), t.link ? HIDE_DELAY * 2 : HIDE_DELAY);
}

export function tip(content: ReactNode, opts?: TipOptions) {
  if (!content) return {};
  return {
    onMouseEnter: (e: MouseEvent) => showTooltip(e.currentTarget, content, opts),
    onMouseLeave: scheduleHide,
    onFocus: (e: FocusEvent) => {
      if (e.currentTarget === e.target && isFocusVisible(e.currentTarget) && !e.currentTarget.matches('input, textarea')) showTooltip(e.currentTarget, content, opts, SHOW_DELAY);
    },
    onBlur: scheduleHide,
  };
}

export function Tooltip({ content, children, ...opts }: TipOptions & { content: ReactNode; children: ReactElement<any> }) {
  const h = tip(content, opts) as Record<string, (e: any) => void>;
  const own = children.props as Record<string, any>;
  const merged = Object.fromEntries(
    Object.entries(h).map(([k, f]) => [
      k,
      (e: any) => {
        own[k]?.(e);
        f(e);
      },
    ]),
  );
  return cloneElement(children, merged);
}

export function TooltipHost() {
  const t = useTip((s) => s.tip);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !t) return;
    const pos = computePosition(
      t.el.getBoundingClientRect(),
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      t.placement ?? 'bottom-start',
      6,
    );
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [t]);
  if (!t) return null;
  const help = !!(t.description || t.link);
  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className={cx('tooltip', help && 'tooltip-help')}
      onMouseEnter={() => (overTip = true)}
      onMouseLeave={() => {
        overTip = false;
        scheduleHide();
      }}
    >
      <div className="tooltip-title">
        <span>{t.content}</span>
        {t.shortcut && <span className="tooltip-shortcut">{t.shortcut}</span>}
      </div>
      {t.description && <div className="tooltip-desc">{t.description}</div>}
      {t.link && (
        <button
          type="button"
          className="link tooltip-link"
          tabIndex={-1}
          onClick={() => {
            hideTooltip();
            t.link!.run();
          }}
        >
          {t.link.text}
        </button>
      )}
    </div>,
    document.body,
  );
}
