import { useSettingsStore } from '@/state/settings';

/** 当前 --row-height 的像素值。订阅外观设置，紧凑模式切换后自动更新。 */
export function useRowHeight(): number {
  useSettingsStore((s) => s.settings?.appearance.compactMode);
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row-height'));
  return v > 0 ? v : 24;
}
