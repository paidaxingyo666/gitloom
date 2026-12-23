/**
 * 应用内拖放。不用 HTML5 拖放：Tauri 在 Windows 上启用系统文件拖入后，WebView2 内的 HTML5 拖放事件会失效，
 * WKWebView 的拖影也无法定制。这里基于鼠标事件，两端行为一致。
 */
import { useEffect, useRef, type RefObject } from 'react';
import { isMac } from '@/platform';
import './tree.css';

export interface DragPayload {
  /** 数据种类，放置目标据此判断是否接受，例如 `changes`。 */
  kind: string;
  data: any;
  /** 跟随指针显示的文字。 */
  label: string;
  /** 按住复制修饰键（macOS Option，Windows Ctrl）。拖动过程中持续更新，放下时为最终值。 */
  copy?: boolean;
}

export interface DropTarget {
  /** 指针在目标上方时持续调用（静止时也会，用于自动滚动）；返回是否接受。 */
  over: (payload: DragPayload, at: { x: number; y: number }) => boolean;
  leave?: () => void;
  drop: (payload: DragPayload, at: { x: number; y: number }) => void;
}

const targets = new Map<Element, DropTarget>();
let current: DragPayload | null = null;

/** 正在拖动的内容；没有时为 null。 */
export const activeDrag = () => current;

export function registerDropTarget(el: Element, t: DropTarget): () => void {
  targets.set(el, t);
  return () => {
    if (targets.get(el) === t) targets.delete(el);
  };
}

/** 让元素成为放置目标。接受期间元素带有 data-drop-over 属性。 */
export function useDropTarget(ref: RefObject<HTMLElement | null>, handler: { accepts: (p: DragPayload) => boolean; onDrop: (p: DragPayload) => void } | null) {
  const latest = useRef(handler);
  latest.current = handler;
  const enabled = !!handler;
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const leave = () => el.removeAttribute('data-drop-over');
    const off = registerDropTarget(el, {
      over: (p) => {
        const ok = !!latest.current?.accepts(p);
        if (ok) el.setAttribute('data-drop-over', '');
        else leave();
        return ok;
      },
      leave,
      drop: (p) => {
        leave();
        latest.current?.onDrop(p);
      },
    });
    return () => {
      leave();
      off();
    };
  }, [ref, enabled]);
}

/** 在 mousedown 中调用：移动超过阈值后开始拖放。getPayload 返回 null 则不拖。 */
export function beginDrag(down: { clientX: number; clientY: number }, getPayload: () => DragPayload | null) {
  let ghost: HTMLElement | null = null;
  let over: DropTarget | null = null;
  let accepted = false;
  let raf = 0;
  const at = { x: down.clientX, y: down.clientY };

  const update = () => {
    let hit: DropTarget | null = null;
    accepted = false;
    for (let el = document.elementFromPoint(at.x, at.y); el; el = el.parentElement) {
      const t = targets.get(el);
      if (t && t.over(current!, at)) {
        hit = t;
        accepted = true;
        break;
      }
    }
    if (over && over !== hit) over.leave?.();
    over = hit;
    ghost!.classList.toggle('dnd-denied', !accepted);
    ghost!.style.transform = `translate(${at.x + 12}px, ${at.y + 12}px)`;
    raf = requestAnimationFrame(update);
  };

  let copying = false;
  const setCopy = (e: MouseEvent | KeyboardEvent) => {
    copying = isMac ? e.altKey : e.ctrlKey;
    if (current) current.copy = copying;
  };
  const move = (e: MouseEvent) => {
    setCopy(e);
    at.x = e.clientX;
    at.y = e.clientY;
    if (current || Math.hypot(at.x - down.clientX, at.y - down.clientY) < 5) return;
    current = getPayload();
    if (!current) return stop();
    current.copy = copying;
    ghost = document.createElement('div');
    ghost.className = 'dnd-ghost';
    ghost.textContent = current.label;
    document.body.appendChild(ghost);
    document.documentElement.classList.add('dnd-active');
    update();
  };
  const finish = (drop: boolean) => {
    // 放下前的最后一次移动可能还没轮到动画帧，按松开的位置重新判定目标。
    if (drop && current) {
      cancelAnimationFrame(raf);
      update();
    }
    const payload = current;
    const target = over;
    const ok = accepted;
    stop();
    if (!payload) return;
    // 拖动结束后浏览器仍会派发 click，不应再改变选择。
    const swallow = (e: MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
    target?.leave?.();
    if (drop && target && ok) target.drop(payload, at);
  };
  const up = (e: MouseEvent) => {
    setCopy(e);
    finish(true);
  };
  const cancel = () => finish(false);
  const key = (e: KeyboardEvent) => {
    setCopy(e);
    if (e.key !== 'Escape' || !current) return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  };
  const stop = () => {
    current = null;
    cancelAnimationFrame(raf);
    ghost?.remove();
    document.documentElement.classList.remove('dnd-active');
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    window.removeEventListener('blur', cancel);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('keyup', setCopy, true);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', key, true);
  window.addEventListener('keyup', setCopy, true);
}
