/** 通知：右下角气泡 + 通知工具窗口中的历史。 */
import { create } from 'zustand';
import { toRpcError } from '@/api/client';
import { errorMessage } from '@/api/errorMessage';
import { tr } from '@/i18n';
import { activateToolWindow, useLayout } from './layout';
import { getSettings, setUiState } from './settings';

export type NotificationType = 'info' | 'warning' | 'error';

export interface NotificationAction {
  text: string;
  run: () => void | Promise<void>;
  /** 点击后保留通知；默认点击后关闭。 */
  keepOpen?: boolean;
}

export interface NotificationInput {
  type?: NotificationType;
  title?: string;
  /** 纯文本，可含换行。 */
  content?: string;
  actions?: NotificationAction[];
  /** 相同 key 的旧通知会被替换。 */
  key?: string;
  /** 给出后带有“不再显示”动作，选中后同一标识的通知不再出现；可在设置的“不再询问”中恢复。 */
  dontShowAgain?: string;
  /** 显示在通知窗口的“建议”一栏。 */
  suggestion?: boolean;
  /** 不自动消失。默认普通通知 10 秒、错误与带动作的通知 300 秒后收起。 */
  sticky?: boolean;
}

export interface Notification extends NotificationInput {
  id: number;
  type: NotificationType;
  time: number;
  /** 气泡仍在显示。 */
  balloon: boolean;
  read: boolean;
}

export const useNotifications = create<{ items: Notification[] }>(() => ({ items: [] }));

let seq = 0;

export function notify(n: NotificationInput): number {
  const id = ++seq;
  if (n.dontShowAgain) {
    const mute = `doNotAsk.notify.${n.dontShowAgain}`;
    if (getSettings().ui[mute]) return id;
    n = { ...n, actions: [...(n.actions ?? []), { text: tr("Don't show again", '不再显示'), run: () => (setUiState(mute, true), removeNotification(id)) }] };
  }
  const item: Notification = { ...n, id, type: n.type ?? 'info', time: Date.now(), balloon: true, read: false };
  useNotifications.setState((s) => ({ items: [...s.items.filter((i) => !n.key || i.key !== n.key), item].slice(-200) }));
  if (!n.sticky) expire(id, item.type === 'error' || n.actions?.length ? 300_000 : 10_000);
  return id;
}

/** 窗口在前台时才开始计时，避免用户离开期间错过通知。 */
function expire(id: number, ms: number) {
  if (document.hasFocus()) setTimeout(() => closeBalloon(id), ms);
  else window.addEventListener('focus', () => expire(id, ms), { once: true });
}

export function closeBalloon(id: number) {
  useNotifications.setState((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, balloon: false } : i)) }));
}

export function removeNotification(idOrKey: number | string) {
  useNotifications.setState((s) => ({ items: s.items.filter((i) => i.id !== idOrKey && i.key !== idOrKey) }));
}

export function showConsole() {
  useLayout.setState({ activeGitTab: 'console' });
  activateToolWindow('git');
}

/** 统一的错误提示；用户取消不提示。返回 true 表示确实是错误。 */
export function notifyError(title: string, e: unknown, actions?: NotificationAction[]): boolean {
  const err = toRpcError(e);
  if (err.canceled) return false;
  // git 自身的报错在控制台里有完整命令与输出。
  const details: NotificationAction[] = err.code === 'git' && !actions?.some((a) => a.text === tr('Show details in console', '在控制台中查看详情')) ? [{ text: tr('Show details in console', '在控制台中查看详情'), run: showConsole }] : [];
  notify({ type: 'error', title, content: errorMessage(err), actions: [...(actions ?? []), ...details] });
  return true;
}
