/** 自定义键位：两个平台各自保存，修改后立即生效。 */
import { setShortcutOverrides } from '@/actions/registry';
import { isMac } from '@/platform';
import { getSettings, useSettingsStore } from '@/state/settings';

export const KEYMAP_KEY = isMac ? 'keymap.mac' : 'keymap.win';

export interface Keymap {
  /** 是否启用自定义方案；停用后改动仍保留，可随时切换回来。 */
  custom: boolean;
  /** 动作 id → 全部快捷键；空数组表示已移除。 */
  map: Record<string, string[]>;
}

/** 保存为字符串：设置按键深合并，对象里删除的条目会残留。 */
export function parseKeymap(raw: unknown): Keymap {
  try {
    const v = JSON.parse(raw as string) as Partial<Keymap>;
    const map = Object.fromEntries(Object.entries(v.map ?? {}).filter(([, k]) => Array.isArray(k) && k.every((s) => typeof s === 'string')));
    return { custom: !!v.custom, map };
  } catch {
    return { custom: false, map: {} };
  }
}

export const currentKeymap = () => parseKeymap(getSettings().ui[KEYMAP_KEY]);

export function initShortcuts() {
  let last: unknown;
  const apply = () => {
    const raw = useSettingsStore.getState().settings?.ui[KEYMAP_KEY];
    if (raw === last) return;
    last = raw;
    const k = parseKeymap(raw);
    setShortcutOverrides(k.custom ? k.map : {});
  };
  apply();
  useSettingsStore.subscribe(apply);
}
