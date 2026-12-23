import { getAction, isActionEnabled, runAction, shortcutsOf, formatShortcut } from '@/actions/registry';
import { choose as chooseItem } from '@/ui';
import type { ListItem } from '@/ui';

export const actionShortcut = (id: string) => {
  const a = getAction(id);
  const s = a && shortcutsOf(a)[0];
  return s ? formatShortcut(s) : undefined;
};

/** 浮层关闭、焦点归还之后再执行，使动作拿到原来的焦点上下文。 */
export const runActionLater = (id: string) => setTimeout(() => runAction(id), 0);

/** 居中的动作列表：每项带编号，按数字键直接执行。'-' 表示分隔。 */
export function choose(title: string, ids: string[]): Promise<string | undefined> {
  const items: ListItem<string>[] = [];
  let sep = false;
  for (const id of ids) {
    if (id === '-') {
      sep = items.length > 0;
      continue;
    }
    const a = getAction(id);
    if (!a || a.isVisible?.() === false) continue;
    const n = items.length + 1;
    items.push({ value: id, text: `${n <= 9 ? `${n}. ` : ''}${a.text()}`, icon: a.icon, trailing: actionShortcut(id), disabled: !isActionEnabled(a), separatorAbove: sep });
    sep = false;
  }
  return new Promise((resolve) => {
    const onKey = (e: KeyboardEvent) => {
      if (!/^[1-9]$/.test(e.key) || e.metaKey || e.ctrlKey || e.altKey) return;
      const item = items[Number(e.key) - 1];
      if (!item || item.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      // 复用列表自身的键盘流程关闭弹窗。
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      resolve(item.value);
    };
    document.addEventListener('keydown', onKey, true);
    void chooseItem({ title, items, minWidth: 320 }).then((v) => {
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    });
  });
}
