import { services } from '@/services';
import type { Services } from '@/services';
import { notifyError } from '@/state/notifications';
import { tr } from '@/i18n';

/** 某项服务是否已由功能模块提供；动作据此决定可用状态。 */
export function hasService(name: keyof Services): boolean {
  try {
    return !!services[name];
  } catch {
    return false;
  }
}

/** 执行可能失败的操作；失败时弹通知，取消时安静返回。 */
export async function guard(title: string | (() => string), fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    notifyError(typeof title === 'string' ? title : title(), e);
  }
}

export const guardAction = (fn: () => unknown) => () => guard(() => tr('Operation Failed', '操作失败'), fn);
