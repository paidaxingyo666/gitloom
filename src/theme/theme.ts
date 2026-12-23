/** 主题切换：根据设置与系统外观设置 <html data-theme>。 */
import { isTauri } from '@/api/client';
import type { Settings } from '@/api/contract';
import { platform } from '@/platform';
import { getSettings, useSettingsStore } from '@/state/settings';
import { useThemeKind } from '@/ui/Icon';

const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

type Theme = Settings['appearance']['theme'];
let preview: Theme | null = null;
/** 临时换用某个主题而不写入设置；传 null 恢复。 */
export function previewTheme(t: Theme | null) {
  if (t === preview) return;
  preview = t;
  apply();
}

function apply() {
  const a = { ...getSettings().appearance, ...(preview && { theme: preview }) };
  const dark = a.theme === 'system' ? (media?.matches ?? true) : a.theme === 'dark';
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.platform = platform;
  root.dataset.compact = String(a.compactMode);
  root.style.setProperty('--font-size', `${a.uiFontSize}px`);
  root.style.setProperty('--font-size-small', `${a.uiFontSize - 1}px`);
  root.style.setProperty('--font-size-mono', `${a.editorFontSize}px`);
  root.style.setProperty('--row-height', a.compactMode ? '22px' : '24px');
  root.style.setProperty('--log-row-height', a.compactMode ? '24px' : '26px');
  if (a.editorFont) root.style.setProperty('--font-mono', `'${a.editorFont.replace(/['"\\]/g, '')}', 'JetBrains Mono Variable', 'SF Mono', Menlo, Consolas, 'PingFang SC', 'Microsoft YaHei UI', monospace`);
  else root.style.removeProperty('--font-mono');
  useThemeKind.setState({ dark });
  if (isTauri) {
    // 让原生窗口边框、菜单与滚动条跟随主题。
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().setTheme(a.theme === 'system' ? null : a.theme));
  }
}

export function initTheme() {
  apply();
  media?.addEventListener('change', apply);
  useSettingsStore.subscribe((s, p) => {
    if (s.settings?.appearance !== p.settings?.appearance) apply();
  });
}
