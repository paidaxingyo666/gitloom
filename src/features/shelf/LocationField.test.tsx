import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLanguage } from '@/i18n';
import { useSettingsStore } from '@/state/settings';
import { LocationDialog } from './LocationField';

// 盘符路径在各平台上都要按绝对路径处理，才能同时测两种分隔符。
vi.mock('@/app/paths', async (load) => ({ ...(await load<object>()), isAbsolute: (p: string) => p.startsWith('C:') }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
beforeEach(() => {
  setLanguage('en');
  useSettingsStore.setState({ settings: { ui: {} } as any });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

const input = () => document.querySelector<HTMLInputElement>('input.field-input')!;
const invalid = (v: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), v);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input().getAttribute('aria-invalid') === 'true';
};

it.each(['/', '\\'])('当前搁置目录之内的不可选，仅前缀相同的可选（分隔符 %s）', (sep) => {
  const at = (...parts: string[]) => ['C:', ...parts].join(sep);
  act(() => root.render(<LocationDialog location={{ current: at('s', 'shelf-1'), defaultDir: at('data'), custom: at('s') }} close={() => {}} />));
  expect(input().getAttribute('aria-invalid')).not.toBe('true');
  expect([at('s', 'shelf-1'), at('s', 'shelf-1', 'sub'), at('s', 'shelf-10'), at('t')].map(invalid)).toEqual([true, true, false, false]);
});
