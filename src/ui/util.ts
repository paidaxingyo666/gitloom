import { useCallback, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { setUiState, useSettingsStore } from '@/state/settings';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

/** 输入法组字中的按键。WebKit 在 compositionend 之后仍会补发一个 keyCode=229 的 Enter。 */
export const isIme = (e: { isComposing?: boolean; keyCode: number }) => !!e.isComposing || e.keyCode === 229;

/**
 * 只阻断 React 树上的冒泡，保留原生冒泡。浮层通过 portal 渲染，否则其中的按键和点击会触发
 * 逻辑父组件（例如树的 onKeyDown）；而全局快捷键依赖原生事件到达 window，不能真正 stopPropagation。
 */
function isolate(e: SyntheticEvent) {
  e.isPropagationStopped = () => true;
}
export const isolateEvents = {
  onKeyDown: isolate, onKeyUp: isolate, onClick: isolate, onDoubleClick: isolate, onAuxClick: isolate, onContextMenu: isolate,
  onMouseDown: isolate, onMouseUp: isolate, onMouseMove: isolate, onMouseOver: isolate, onMouseOut: isolate,
  onPointerDown: isolate, onPointerMove: isolate, onPointerUp: isolate, onFocus: isolate, onBlur: isolate, onWheel: isolate,
  onInput: isolate, onChange: isolate, onPaste: isolate, onCopy: isolate, onCut: isolate, onScroll: isolate,
};

/** 可选持久化的状态：没有 key 或设置尚未加载（例如启动失败页）时退化为组件内状态。 */
export function usePersisted<T>(key: string | undefined, initial: T): [T, (v: T) => void] {
  const [local, setLocal] = useState<T>();
  const stored = useSettingsStore((s) => (key ? (s.settings?.ui[key] as T | undefined) : undefined));
  const set = useCallback(
    (v: T) => {
      if (key && useSettingsStore.getState().settings) setUiState(key, v);
      else setLocal(v);
    },
    [key],
  );
  // 初始值不进状态：同一组件换了 key 时要用新 key 的初始值。
  return [stored ?? local ?? initial, set];
}

/** 焦点是否来自键盘。旧版 WebKit 不认识该伪类，matches 会抛出；那里点击按钮本来也不会聚焦。 */
export function isFocusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

const FOCUSABLE =
  'a[href], button, input, textarea, select, [tabindex], [contenteditable=true]';

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (e) => e.tabIndex >= 0 && !(e as HTMLInputElement).disabled && e.getAttribute('aria-disabled') !== 'true' && e.getClientRects().length > 0,
  );
}
