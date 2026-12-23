import { describe, expect, it, vi } from 'vitest';
import { closeHandler, isBrowserKey } from './window';

describe('关闭窗口', () => {
  it('确认期间的重复请求不再询问，拒绝后可重新请求', async () => {
    let answer!: (v: boolean) => void;
    const ask = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const close = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const request = closeHandler(ask, close, cancel);
    const first = request();
    await Promise.all([request(), request()]);
    expect(ask).toHaveBeenCalledTimes(1);
    answer(false);
    await first;
    expect([close.mock.calls.length, cancel.mock.calls.length]).toEqual([0, 1]);
    const again = request();
    answer(true);
    await again;
    expect(ask).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('确认过程出错后仍可再次关闭', async () => {
    const ask = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(true);
    const close = vi.fn(async () => {});
    const request = closeHandler(ask, close, async () => {});
    await expect(request()).rejects.toThrow('x');
    await request();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

it('浏览器快捷键：拦下刷新与打印，放过编辑键与 AltGr', () => {
  const key = (code: string, m = '') => isBrowserKey({ code, ctrlKey: m.includes('c'), altKey: m.includes('a'), metaKey: false });
  for (const [c, m] of [['F5', ''], ['F5', 'c'], ['KeyR', 'c'], ['KeyP', 'c'], ['KeyF', 'c'], ['KeyG', 'c'], ['Equal', 'c'], ['ArrowLeft', 'a']]) expect(key(c, m), c + m).toBe(true);
  for (const [c, m] of [['KeyC', 'c'], ['KeyV', 'c'], ['KeyZ', 'c'], ['KeyA', 'c'], ['KeyR', ''], ['KeyP', 'ca'], ['ArrowLeft', 'c']]) expect(key(c, m), c + m).toBe(false);
});
