/**
 * 动作系统（对应 IDEA 的 AnAction / keymap）。菜单、工具栏、快捷键、Find Action 共用同一份定义。
 *
 * 快捷键格式：`Mod+Shift+K`。Mod 在 macOS 为 ⌘、Windows 为 Ctrl；另有 Ctrl、Alt、Shift、Meta。
 * 键名用 KeyboardEvent.code 的简写：字母 A-Z、数字 0-9、F1-F12、Enter、Escape、Delete、Backspace、
 * Up/Down/Left/Right、Space、Slash、Backslash、Minus、Equal、BracketLeft、BracketRight、Comma、Period、Backquote、Quote。
 */
import { isMac } from '@/platform';

export interface Shortcut {
  mac?: string | string[];
  win?: string | string[];
}

export interface Action {
  id: string;
  /** 每次显示时求值，因此可随语言与状态变化。 */
  text: () => string;
  description?: () => string;
  icon?: string;
  shortcut?: Shortcut;
  /**
   * 作用域：焦点位于带 `data-context="<context>"` 的元素内时快捷键才生效；
   * 省略则为全局。内层作用域优先于外层，作用域优先于全局。
   */
  context?: string;
  isVisible?: () => boolean;
  isEnabled?: () => boolean;
  /** 勾选型动作的当前状态。 */
  isChecked?: () => boolean;
  /** 在文本输入框内也响应快捷键；带 Mod/F 键的组合默认响应，普通按键默认不响应。 */
  inTextFields?: boolean;
  /** 不出现在 Find Action 中。 */
  hidden?: boolean;
  run: () => void | Promise<void>;
}

const actions = new Map<string, Action>();

/** 注册动作；返回注销函数。相同 id 后注册者覆盖前者（组件挂载期间的上下文动作）。 */
export function registerActions(...list: Action[]): () => void {
  const prev = list.map((a) => actions.get(a.id));
  list.forEach((a) => actions.set(a.id, a));
  return () =>
    list.forEach((a, i) => {
      if (actions.get(a.id) !== a) return;
      const p = prev[i];
      if (p) actions.set(a.id, p);
      else actions.delete(a.id);
    });
}

export const getAction = (id: string) => actions.get(id);
export const allActions = () => [...actions.values()];

export function isActionEnabled(a: Action): boolean {
  return (a.isVisible?.() ?? true) && (a.isEnabled?.() ?? true);
}

export function runAction(id: string): boolean {
  const a = actions.get(id);
  if (!a || !isActionEnabled(a)) return false;
  void a.run();
  return true;
}

/** 用户修改过的快捷键（仅当前平台）：动作 id → 全部组合；空数组表示已移除。 */
let overrides: Record<string, string[]> = {};
export const setShortcutOverrides = (o: Record<string, string[]>) => void (overrides = o);

export const shortcutsOf = (a: Pick<Action, 'shortcut'> & { id?: string }): string[] => (a.id !== undefined && overrides[a.id]) || defaultShortcutsOf(a);

export function defaultShortcutsOf(a: Pick<Action, 'shortcut'>): string[] {
  const s = isMac ? a.shortcut?.mac : a.shortcut?.win;
  return s === undefined ? [] : Array.isArray(s) ? s : [s];
}

const MAC_SYMBOL: Record<string, string> = {
  Mod: '⌘', Meta: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Enter: '↩', Escape: '⎋', Delete: '⌦', Backspace: '⌫',
  Up: '↑', Down: '↓', Left: '←', Right: '→', Space: '␣', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Backquote: '`', Quote: "'",
};
const WIN_NAME: Record<string, string> = {
  Mod: 'Ctrl', Meta: 'Win', Escape: 'Esc', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Backquote: '`', Quote: "'",
};
const MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod', 'Meta'];

/** 供菜单与提示显示。 */
export function formatShortcut(s: string): string {
  const parts = s.split('+');
  const key = parts.pop()!;
  if (isMac) {
    const mods = MAC_ORDER.filter((m) => parts.includes(m)).map((m) => MAC_SYMBOL[m]);
    return mods.join('') + (MAC_SYMBOL[key] ?? key);
  }
  return [...parts, key].map((p) => WIN_NAME[p] ?? p).join('+');
}

export function shortcutText(id: string): string {
  const a = actions.get(id);
  const s = a && shortcutsOf(a)[0];
  return s ? formatShortcut(s) : '';
}

function keyName(e: KeyboardEvent): string {
  const c = e.code;
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);
  if (/^Digit\d$/.test(c)) return c.slice(5);
  if (/^Numpad\d$/.test(c)) return c.slice(6);
  if (/^Arrow/.test(c)) return c.slice(5);
  if (c === 'NumpadEnter') return 'Enter';
  if (c === 'NumpadAdd') return 'Equal';
  if (c === 'NumpadSubtract') return 'Minus';
  return c;
}

/** 事件的规范化形式，例如 `Mod+Shift+K`。 */
export function eventShortcut(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (isMac ? e.metaKey : e.ctrlKey) mods.push('Mod');
  if (isMac && e.ctrlKey) mods.push('Ctrl');
  if (!isMac && e.metaKey) mods.push('Meta');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return [...mods, keyName(e)].join('+');
}

/** 统一修饰键的名称与次序，供比较。 */
export const normalizeShortcut = (s: string) => {
  const p = s.split('+');
  const key = p.pop()!;
  const map = (m: string) => (m === 'Meta' && isMac ? 'Mod' : m === 'Ctrl' && !isMac ? 'Mod' : m);
  const mods = p.map(map);
  return [...['Mod', 'Ctrl', 'Meta', 'Alt', 'Shift'].filter((m) => mods.includes(m)), key].join('+');
};

function isTextField(el: Element | null): boolean {
  return !!el?.closest('input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable=true], .cm-content');
}

/** 安装全局快捷键处理。对话框打开时只响应 context 位于对话框内的动作。 */
export function installKeymap(isModalOpen: () => boolean) {
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    // Windows 上 AltGr 会报告为 Ctrl+Alt，那是在输入字符而不是按快捷键。
    if (!isMac && e.getModifierState('AltGraph')) return;
    const pressed = eventShortcut(e);
    const target = (document.activeElement ?? document.body) as HTMLElement;
    const matches = [...actions.values()].filter((a) => shortcutsOf(a).some((s) => normalizeShortcut(s) === pressed));
    if (!matches.length) return;
    const contexts: string[] = [];
    for (let el: HTMLElement | null = target; el; el = el.parentElement) if (el.dataset.context) contexts.push(...el.dataset.context.split(' '));
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !/^F\d+$/.test(keyName(e));
    const usable = matches
      .filter((a) => (a.context ? contexts.includes(a.context) : !isModalOpen()))
      .filter((a) => a.inTextFields || !(plain && isTextField(target)))
      .sort((a, b) => rank(a, contexts) - rank(b, contexts));
    const hit = usable.find(isActionEnabled);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    void hit.run();
  });
}

const rank = (a: Action, contexts: string[]) => (a.context ? contexts.indexOf(a.context) : contexts.length);
