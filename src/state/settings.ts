/** 设置的前端镜像。界面自身的小状态（面板宽度、折叠等）用 useUiState 存在 settings.ui 里。 */
import { useCallback } from 'react';
import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { DeepPartial, Settings } from '@/api/contract';
import { setLanguage } from '@/i18n';

interface State {
  settings: Settings | null;
}
export const useSettingsStore = create<State>(() => ({ settings: null }));

/** 本窗口已改、后端尚未确认的界面状态；null 表示删除。 */
const pending: Record<string, unknown> = {};
let patches = 0;

/** 采用后端返回的设置。返回值可能早于本窗口尚未写出的界面状态，不能让旧值盖掉新值。 */
function apply(s: Settings) {
  setLanguage(s.appearance.language);
  useSettingsStore.setState({ settings: Object.keys(pending).length ? merge(s, { ui: pending }) : s });
}

/** 启动时调用一次；完成前不要渲染主界面。 */
export async function loadSettings() {
  apply(await rpc('app.settings', {}));
  on('settings.changed', (s) => patches || apply(s));
}

export function getSettings(): Settings {
  const s = useSettingsStore.getState().settings;
  if (!s) throw new Error('settings not loaded');
  return s;
}

export function useSettings<T>(select: (s: Settings) => T): T {
  return useSettingsStore((s) => select(s.settings!));
}

/** 乐观更新后落盘。 */
export async function patchSettings(patch: DeepPartial<Settings>) {
  const cur = useSettingsStore.getState().settings;
  if (cur) apply(merge(cur, patch));
  patches++;
  let next: Settings | undefined;
  try {
    next = await rpc('app.patchSettings', { patch });
  } finally {
    patches--;
  }
  // 连续修改时只采用最后一次的结果，中间结果缺少后面的改动，会让界面闪回。
  if (!patches) apply(next);
}

function merge<T>(a: T, b: any): T {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return b;
  const out: any = { ...(a as any) };
  for (const k of Object.keys(b)) {
    if (b[k] === null) delete out[k];
    else out[k] = out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? merge(out[k], b[k]) : b[k];
  }
  return out;
}

let timer: ReturnType<typeof setTimeout> | undefined;

/** 立即写出尚未保存的界面状态；窗口关闭前调用。 */
export async function flushUiState() {
  clearTimeout(timer);
  const ui = { ...pending };
  if (!Object.keys(ui).length) return;
  try {
    await rpc('app.patchSettings', { patch: { ui } });
  } finally {
    for (const k of Object.keys(ui)) if (pending[k] === ui[k]) delete pending[k];
  }
}

export function setUiState(key: string, value: unknown) {
  const s = getSettings();
  useSettingsStore.setState({ settings: { ...s, ui: { ...s.ui, [key]: value } } });
  pending[key] = value === undefined ? null : value;
  clearTimeout(timer);
  timer = setTimeout(() => void flushUiState().catch(() => {}), 500);
}

/** 持久化的界面状态，用法同 useState。key 用 `功能.名称` 形式，例如 `log.branchesWidth`。 */
export function useUiState<T>(key: string, initial: T): [T, (v: T) => void] {
  const value = useSettingsStore((s) => s.settings!.ui[key] as T | undefined);
  const set = useCallback((v: T) => setUiState(key, v), [key]);
  return [value === undefined ? initial : value, set];
}
