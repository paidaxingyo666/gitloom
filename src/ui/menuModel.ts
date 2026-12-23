/** 菜单数据结构与规整规则（分隔符合并、动作求值、键盘选择），与渲染无关。 */
import { getAction, runAction } from '@/actions/registry';
import { actionView } from './actionView';

export interface MenuItem {
  text: string;
  icon?: string;
  /** 已格式化的快捷键文字，例如 `formatShortcut('Mod+D')`。 */
  shortcut?: string;
  /** 右侧灰色补充文字。 */
  trailing?: string;
  checked?: boolean;
  disabled?: boolean;
  /** 禁用原因，悬停时提示。 */
  disabledReason?: string;
  tooltip?: string;
  /** 点击后不关闭菜单（连续勾选）。 */
  keepOpen?: boolean;
  /** false 时不显示。 */
  visible?: boolean;
  run: () => void | Promise<void>;
}

/** 引用动作并覆盖部分外观。 */
export interface MenuActionRef {
  action: string;
  text?: string;
  icon?: string;
  disabledReason?: string;
  keepOpen?: boolean;
  /** 禁用时隐藏而不是变灰。 */
  hideWhenDisabled?: boolean;
}

export interface MenuSubmenu {
  text: string;
  submenu: MenuEntry[] | (() => MenuEntry[] | Promise<MenuEntry[]>);
  icon?: string;
  trailing?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export interface MenuHeader {
  /** 分组标题：带文字的分隔。 */
  header: string;
}

/**
 * 菜单条目：动作 id 字符串、'-' 分隔符、分组标题、子菜单、动作引用或自定义项；
 * 假值会被忽略，便于写 `cond && {...}`。
 */
export type MenuEntry = string | MenuItem | MenuActionRef | MenuSubmenu | MenuHeader | false | null | undefined;

export interface MenuRowItem {
  kind: 'item';
  text: string;
  icon?: string;
  shortcut?: string;
  trailing?: string;
  checked?: boolean;
  disabled: boolean;
  hint?: string;
  keepOpen?: boolean;
  submenu?: MenuSubmenu['submenu'];
  run?: () => void | Promise<void>;
}
export type MenuRow = MenuRowItem | { kind: 'separator' } | { kind: 'header'; text: string };

function toRow(e: Exclude<MenuEntry, false | null | undefined>): MenuRow | null {
  if (e === '-') return { kind: 'separator' };
  if (typeof e === 'string' || 'action' in e) {
    const ref: MenuActionRef = typeof e === 'string' ? { action: e } : e;
    const v = actionView(ref.action);
    if (!v) {
      if (import.meta.env?.DEV) console.warn(`unknown action in menu: ${ref.action}`);
      return null;
    }
    if (!v.visible || (ref.hideWhenDisabled && !v.enabled)) return null;
    return {
      kind: 'item', text: ref.text ?? v.text, icon: ref.icon ?? v.icon, shortcut: v.shortcut, checked: v.checked, disabled: !v.enabled,
      hint: v.enabled ? undefined : ref.disabledReason, keepOpen: ref.keepOpen, run: () => void runAction(ref.action),
    };
  }
  if ('header' in e) return { kind: 'header', text: e.header };
  if ('submenu' in e) {
    const empty = Array.isArray(e.submenu) && !buildMenu(e.submenu).length;
    if (empty && !e.disabled) return null;
    return { kind: 'item', text: e.text, icon: e.icon, trailing: e.trailing, disabled: !!e.disabled, hint: e.disabled ? e.disabledReason : undefined, submenu: e.submenu };
  }
  if (e.visible === false) return null;
  return {
    kind: 'item', text: e.text, icon: e.icon, shortcut: e.shortcut, trailing: e.trailing, checked: e.checked, disabled: !!e.disabled,
    hint: e.disabled ? (e.disabledReason ?? e.tooltip) : e.tooltip, keepOpen: e.keepOpen, run: e.run,
  };
}

/** 求值并去掉首尾、重复的分隔符以及没有内容的分组标题。 */
export function buildMenu(entries: MenuEntry[]): MenuRow[] {
  const out: MenuRow[] = [];
  for (const e of entries) {
    const row = e ? toRow(e) : null;
    if (!row) continue;
    if (row.kind !== 'item') {
      const last = out[out.length - 1];
      if (row.kind === 'separator' && last?.kind !== 'item') continue;
      if (row.kind === 'header' && last && last.kind !== 'item') out.pop();
    }
    out.push(row);
  }
  while (out.length && out[out.length - 1].kind !== 'item') out.pop();
  return out;
}

export const isSelectable = (r: MenuRow | undefined): r is MenuRowItem => r?.kind === 'item' && !r.disabled;

/** 从 from 出发沿 dir 找下一个可选行，循环；没有则返回 -1。 */
export function nextRow(rows: MenuRow[], from: number, dir: 1 | -1): number {
  const n = rows.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from < 0 && dir < 0 ? 0 : from) + dir * k) % n + n) % n;
    if (isSelectable(rows[i])) return i;
  }
  return -1;
}

/** 首字母选择：重复同一字母在匹配项间循环，连续输入则按前缀匹配。 */
export function typeSelect(rows: MenuRow[], active: number, typed: string): number {
  const q = typed.toLowerCase();
  const same = [...q].every((c) => c === q[0]);
  const prefix = same ? q[0] : q;
  const start = same ? active + 1 : Math.max(active, 0);
  for (let k = 0; k < rows.length; k++) {
    const i = (start + k) % rows.length;
    const r = rows[i];
    if (isSelectable(r) && r.text.toLowerCase().startsWith(prefix)) return i;
  }
  return -1;
}

/** 单个动作在注册表中是否存在（供工具栏过滤）。 */
export const hasAction = (id: string) => !!getAction(id);
