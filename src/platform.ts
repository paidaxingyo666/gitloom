/** 平台判断与快捷键显示。快捷键统一用 `Mod+Shift+K` 描述：Mod 在 macOS 为 ⌘，在 Windows 为 Ctrl。 */
export type Platform = 'macos' | 'windows' | 'linux';

function detect(): Platform {
  if (typeof navigator === 'undefined') return 'macos';
  const forced = new URLSearchParams(globalThis.location?.search ?? '').get('platform');
  if (forced === 'macos' || forced === 'windows' || forced === 'linux') return forced;
  const ua = navigator.userAgent;
  if (ua.includes('Windows')) return 'windows';
  if (ua.includes('Mac')) return 'macos';
  return 'linux';
}

export const platform: Platform = detect();
export const isMac = platform === 'macos';
export const isWindows = platform === 'windows';
