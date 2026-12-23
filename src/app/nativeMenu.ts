/**
 * macOS 原生菜单栏。菜单属于整个应用，由获得焦点的窗口接管；
 * 结构变化时重建，仅启用/勾选状态变化时原地更新，避免打断用户正在浏览的菜单。
 */
import { getAction, runAction, shortcutsOf } from '@/actions/registry';
import { isTauri } from '@/api/client';
import { lang } from '@/i18n';
import { isMac } from '@/platform';
import { useDialogs } from '@/state/dialogs';
import { useSettingsStore } from '@/state/settings';
import { actionView, isModalOpen } from '@/ui';
import type { MenuEntry } from '@/ui';
import { mainMenu } from './menu';
import type { NativeHints } from './menu';

export interface NativeNode {
  /** 顶层菜单在同一父节点下的位置路径，作为更新时的键。 */
  key: string;
  kind: 'item' | 'check' | 'submenu' | 'separator' | 'predefined';
  text: string;
  enabled: boolean;
  checked?: boolean;
  accelerator?: string;
  predefined?: NativeHints['predefined'];
  children?: NativeNode[];
  run?: () => void;
}

const KEY_NAME: Record<string, string> = { Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight' };
const MOD_NAME: Record<string, string> = { Mod: 'Cmd', Meta: 'Cmd', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift' };

export function toAccelerator(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const parts = s.split('+');
  const key = parts.pop()!;
  // 不带修饰键的键（F12 除外）若登记为菜单快捷键，会抢走输入框里的普通按键。
  if (!parts.length && !/^F\d+$/.test(key)) return undefined;
  return [...parts.map((p) => MOD_NAME[p] ?? p), KEY_NAME[key] ?? key].join('+');
}

/** 求值为与 Tauri 无关的树：隐藏不可见项、合并分隔符。 */
export function resolveMenu(entries: MenuEntry[], path: string, modal: boolean): NativeNode[] {
  const out: NativeNode[] = [];
  entries.forEach((e, i) => {
    if (!e) return;
    const key = `${path}/${typeof e === 'string' ? (e === '-' ? `sep${i}` : e) : 'action' in e ? e.action : i}`;
    if (e === '-') {
      if (out.length && out[out.length - 1].kind !== 'separator') out.push({ key, kind: 'separator', text: '', enabled: true });
      return;
    }
    if (typeof e === 'string' || 'action' in e) {
      const id = typeof e === 'string' ? e : e.action;
      const v = actionView(id);
      const a = getAction(id);
      if (!v?.visible || !a) return;
      out.push({
        key, kind: v.checked === undefined ? 'item' : 'check', text: (typeof e === 'object' && e.text) || v.text, enabled: v.enabled && (!modal || id === 'app.quit'), checked: v.checked,
        accelerator: toAccelerator(shortcutsOf(a)[0]), run: () => void runAction(id),
      });
    } else if ('submenu' in e) {
      if (typeof e.submenu === 'function') return;
      const children = resolveMenu(e.submenu, key, modal);
      if (children.length) out.push({ key, kind: 'submenu', text: e.text, enabled: !e.disabled, children });
    } else if ('run' in e) {
      const h = e as typeof e & NativeHints;
      if (e.visible === false) return;
      out.push(
        h.predefined
          ? { key, kind: 'predefined', text: e.text, enabled: true, predefined: h.predefined }
          : { key, kind: 'item', text: e.text, enabled: !e.disabled && (!modal || !!h.inModal), accelerator: toAccelerator(h.accelerator), run: () => void e.run() },
      );
    }
  });
  while (out.length && out[out.length - 1].kind === 'separator') out.pop();
  return out;
}

const structure = (nodes: NativeNode[]): unknown => nodes.map((n) => [n.key, n.kind, n.text, n.accelerator, n.children && structure(n.children)]);
const flat = (nodes: NativeNode[]): NativeNode[] => nodes.flatMap((n) => [n, ...(n.children ? flat(n.children) : [])]);

let built = '';
let live = new Map<string, { enabled: boolean; checked?: boolean; setEnabled: (v: boolean) => Promise<void>; setChecked?: (v: boolean) => Promise<void> }>();
let runs = new Map<string, () => void>();
let dispose: (() => Promise<void>) | null = null;
let busy = false;
let dirty = false;

const tree = (): NativeNode[] => {
  const modal = isModalOpen();
  return mainMenu().map((m) => ({ key: m.id, kind: 'submenu', text: m.text, enabled: true, children: resolveMenu(m.items, m.id, modal) }));
};

async function build(nodes: NativeNode[]) {
  const api = await import('@tauri-apps/api/menu');
  const items = new Map<string, NonNullable<ReturnType<typeof live.get>>>();
  const resources: { close(): Promise<void> }[] = [];
  const create = async (n: NativeNode): Promise<any> => {
    const action = () => {
      const i = items.get(n.key);
      // 系统在点击时已自行翻转勾选；清掉记录，下次同步必定按动作状态写回。
      if (i && n.kind === 'check') i.checked = undefined;
      runs.get(n.key)?.();
    };
    let r;
    if (n.kind === 'separator') r = await api.PredefinedMenuItem.new({ item: 'Separator' });
    else if (n.kind === 'predefined') r = await api.PredefinedMenuItem.new({ item: n.predefined!, text: n.text });
    else if (n.kind === 'submenu') r = await api.Submenu.new({ text: n.text, enabled: n.enabled, items: await Promise.all(n.children!.map(create)) });
    else if (n.kind === 'check') {
      const c = await api.CheckMenuItem.new({ text: n.text, enabled: n.enabled, checked: n.checked, accelerator: n.accelerator, action });
      items.set(n.key, { enabled: n.enabled, checked: n.checked, setEnabled: (v) => c.setEnabled(v), setChecked: (v) => c.setChecked(v) });
      r = c;
    } else {
      const c = await api.MenuItem.new({ text: n.text, enabled: n.enabled, accelerator: n.accelerator, action });
      items.set(n.key, { enabled: n.enabled, setEnabled: (v) => c.setEnabled(v) });
      r = c;
    }
    resources.push(r);
    return r;
  };
  const menu = await api.Menu.new({ items: await Promise.all(nodes.map(create)) });
  await menu.setAsAppMenu();
  const old = dispose;
  live = items;
  dispose = async () => {
    for (const r of [...resources, menu]) await r.close().catch(() => {});
  };
  await old?.();
}

async function sync(force = false) {
  if (busy) {
    dirty = true;
    return;
  }
  busy = true;
  try {
    const nodes = tree();
    const all = flat(nodes);
    runs = new Map(all.filter((n) => n.run).map((n) => [n.key, n.run!]));
    const sig = JSON.stringify([lang(), structure(nodes)]);
    if (force || sig !== built) {
      await build(nodes);
      built = sig;
      return;
    }
    for (const n of all) {
      const i = live.get(n.key);
      if (!i) continue;
      if (i.enabled !== n.enabled) await i.setEnabled((i.enabled = n.enabled));
      if (n.checked !== undefined && i.checked !== n.checked) await i.setChecked?.((i.checked = n.checked));
    }
  } finally {
    busy = false;
    if (dirty) {
      dirty = false;
      void sync();
    }
  }
}

export function initNativeMenu() {
  if (!isTauri || !isMac) return;
  const refresh = () => document.hasFocus() && void sync().catch((e) => console.error('menu', e));
  void sync(true).catch((e) => console.error('menu', e));
  // 其他窗口可能换掉了应用菜单，重新获得焦点时必须重设。
  window.addEventListener('focus', () => void sync(true).catch((e) => console.error('menu', e)));
  useDialogs.subscribe(refresh);
  useSettingsStore.subscribe(refresh);
  document.addEventListener('focusin', refresh);
  setInterval(refresh, 1000);
}
