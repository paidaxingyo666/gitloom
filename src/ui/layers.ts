/**
 * 浮层栈：统一处理 Esc、点击外部关闭、窗口失活关闭与层级，对话框、弹窗、菜单共用。
 */
import { useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { isIme } from './util';

export type DismissReason = 'escape' | 'outside' | 'blur';

interface Layer {
  el: () => HTMLElement | null;
  /** 点在锚点上不算外部点击，由触发者自己决定开关。 */
  anchor?: () => Element | null;
  /** 同组浮层（菜单与其子菜单）互相不算外部。 */
  group?: unknown;
  modal?: boolean;
  dismiss: (reason: DismissReason) => void;
}

const layers: Layer[] = [];
let installed = false;
let z = 1000;

export const nextZ = () => ++z;
export const hasLayers = () => layers.length > 0;

function onPointerDown(e: PointerEvent) {
  const t = e.target as Node;
  for (const l of [...layers].reverse()) {
    if (layers.some((o) => (o === l || (l.group !== undefined && o.group === l.group)) && o.el()?.contains(t))) return;
    if (l.modal) return;
    if (!l.anchor?.()?.contains(t)) l.dismiss('outside');
  }
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || isIme(e)) return;
  const top = layers[layers.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top.dismiss('escape');
}

function install() {
  if (installed) return;
  installed = true;
  document.addEventListener('pointerdown', onPointerDown, true);
  // 冒泡阶段：层内控件（快速搜索、补全）先处理 Esc；document 先于 window 上的全局快捷键。
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('blur', () => {
    for (const l of [...layers].reverse()) {
      if (l.modal) break;
      l.dismiss('blur');
    }
  });
}

/** 把元素登记为一层；返回 z-index。 */
export function useLayer(ref: RefObject<HTMLElement | null>, opts: Omit<Layer, 'el'>): number {
  const [zIndex] = useState(nextZ);
  const latest = useRef(opts);
  latest.current = opts;
  useLayoutEffect(() => {
    install();
    const layer: Layer = {
      el: () => ref.current,
      anchor: () => latest.current.anchor?.() ?? null,
      get group() {
        return latest.current.group;
      },
      get modal() {
        return latest.current.modal;
      },
      dismiss: (r) => latest.current.dismiss(r),
    };
    layers.push(layer);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
    };
  }, [ref]);
  return zIndex;
}

/** 打开时移入焦点，关闭时还给之前的元素。 */
export function useFocusScope(ref: RefObject<HTMLElement | null>, focusIn: false | ((root: HTMLElement) => void)) {
  // 渲染时就记下：子元素的 autoFocus 早于本 effect 生效。
  const [prev] = useState(() => document.activeElement as HTMLElement | null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !focusIn) return;
    focusIn(root);
    return () => {
      const cur = document.activeElement;
      if (prev?.isConnected && (!cur || cur === document.body || root.contains(cur))) prev.focus({ preventScroll: true });
    };
    // 只在挂载时移动焦点
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
