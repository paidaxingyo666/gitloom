/** 把动作定义求值为界面状态，并让工具栏随状态变化刷新。 */
import { useSyncExternalStore } from 'react';
import { formatShortcut, getAction, isActionEnabled, shortcutsOf } from '@/actions/registry';

export interface ActionView {
  id: string;
  text: string;
  description?: string;
  icon?: string;
  shortcut: string;
  visible: boolean;
  enabled: boolean;
  /** undefined 表示不是勾选型动作。 */
  checked?: boolean;
}

export function actionView(id: string): ActionView | null {
  const a = getAction(id);
  if (!a) return null;
  const s = shortcutsOf(a)[0];
  return {
    id,
    text: a.text(),
    description: a.description?.(),
    icon: a.icon,
    shortcut: s ? formatShortcut(s) : '',
    visible: a.isVisible?.() ?? true,
    enabled: isActionEnabled(a),
    checked: a.isChecked?.(),
  };
}

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/** 动作的可用状态是普通函数，没有订阅源；与 IDEA 一样在用户操作后及定时重新求值。 */
export function refreshActions() {
  listeners.forEach((l) => l());
}
const later = () => setTimeout(refreshActions, 0);
const tick = () => {
  if (!document.hidden) refreshActions();
};
const EVENTS = ['focusin', 'pointerup', 'keyup'] as const;

function subscribe(cb: () => void) {
  listeners.add(cb);
  // 动作常在父组件的 effect 里注册，晚于子组件订阅；补一次求值以免首帧缺按钮。
  later();
  if (!timer) {
    timer = setInterval(tick, 500);
    EVENTS.forEach((e) => document.addEventListener(e, later));
  }
  return () => {
    listeners.delete(cb);
    if (!listeners.size) {
      clearInterval(timer);
      timer = undefined;
      EVENTS.forEach((e) => document.removeEventListener(e, later));
    }
  };
}

/** 订阅一组动作的状态；只有实际变化才触发重渲染。 */
export function useActionViews(ids: string[]): (ActionView | null)[] {
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(ids.map(actionView)));
  return JSON.parse(snapshot);
}

export function useActionView(id: string): ActionView | null {
  return useActionViews([id])[0];
}
