/** 画布取色：从 CSS 变量解析，换主题后自动失效。 */
import { useThemeKind } from '@/ui/Icon';

const VAR: Record<string, string> = {
  'full-added': '--diff-added-inline',
  'full-deleted': '--diff-deleted-inline',
  'full-modified': '--diff-modified-inline',
  'full-conflict': '--diff-conflict-inline',
  'faded-added': '--diff-added-bg',
  'faded-deleted': '--diff-deleted-bg',
  'faded-modified': '--diff-modified-bg',
  'faded-conflict': '--diff-conflict-bg',
  'stripe-added': '--diff-added-line',
  'stripe-deleted': '--diff-deleted-line',
  'stripe-modified': '--diff-modified-line',
  'stripe-conflict': '--diff-conflict-line',
  'stripe-search': '--ed-search-current',
  'stripe-lst-added': '--lst-added',
  'stripe-lst-modified': '--lst-modified',
  'stripe-lst-deleted': '--lst-deleted',
  'stripe-error': '--fg-error',
  'stripe-warning': '--fg-warning',
  gutter: '--bg-editor',
  wave: '--ged-wave',
};

const cache = new Map<string, string>();
useThemeKind.subscribe(() => cache.clear());

export function colorOf(el: Element, name: string): string {
  let c = cache.get(name);
  if (c === undefined) {
    c = getComputedStyle(el).getPropertyValue(VAR[name] ?? name).trim() || 'transparent';
    cache.set(name, c);
  }
  return c;
}
