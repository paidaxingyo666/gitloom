import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerActions } from '@/actions/registry';
import { resolveMenu, toAccelerator } from './nativeMenu';

describe('native menu', () => {
  beforeEach(() => {
    registerActions(
      { id: 't.a', text: () => 'A', shortcut: { mac: 'Mod+Shift+K', win: 'Mod+Shift+K' }, run: vi.fn() },
      { id: 't.hidden', text: () => 'H', isVisible: () => false, run: vi.fn() },
      { id: 't.check', text: () => 'C', isChecked: () => true, isEnabled: () => false, run: vi.fn() },
    );
  });
  it('快捷键转换；不接受裸键，以免抢走输入', () => {
    expect(toAccelerator('Mod+Alt+Up')).toBe('Cmd+Alt+ArrowUp');
    expect(toAccelerator('Mod+Shift+BracketRight')).toBe('Cmd+Shift+BracketRight');
    expect(toAccelerator('Delete')).toBeUndefined();
    expect(toAccelerator('F12')).toBe('F12');
    expect(toAccelerator('')).toBeUndefined();
  });
  it('去掉隐藏项与多余分隔符，空子菜单不显示', () => {
    const r = resolveMenu(['-', 't.a', '-', 't.hidden', '-', 't.check', { text: 'Empty', submenu: ['t.hidden'] }, '-'], 'x', false);
    expect(r.map((n) => n.kind)).toEqual(['item', 'separator', 'check']);
    expect(r[0].accelerator).toBe('Cmd+Shift+K');
    expect(r[2]).toMatchObject({ checked: true, enabled: false });
  });
  it('有对话框时只保留标记过的条目可用', () => {
    const r = resolveMenu(['t.a', { text: 'Undo', run: vi.fn(), inModal: true } as never], 'x', true);
    expect(r.map((n) => n.enabled)).toEqual([false, true]);
  });
});
