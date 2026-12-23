import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerActions } from '@/actions/registry';
import { buildMenu, nextRow, typeSelect } from './menuModel';
import { visibleItems } from './Toolbar';
import { actionView } from './actionView';

let off: () => void;
const run = vi.fn();
beforeEach(() => {
  off = registerActions(
    { id: 'a', text: () => 'Alpha', run },
    { id: 'hidden', text: () => 'Hidden', isVisible: () => false, run },
    { id: 'off', text: () => 'Off', isEnabled: () => false, run },
    { id: 'chk', text: () => 'Check', isChecked: () => true, run },
  );
});
afterEach(() => off());
const kinds = (r: ReturnType<typeof buildMenu>) => r.map((x) => (x.kind === 'item' ? x.text : x.kind === 'header' ? `#${x.text}` : '-'));

describe('buildMenu', () => {
  it('去掉首尾与重复分隔符、隐藏动作和假值', () => {
    expect(kinds(buildMenu(['-', 'a', '-', 'hidden', '-', false, 'chk', '-', null]))).toEqual(['Alpha', '-', 'Check']);
  });
  it('没有内容的分组标题被移除，标题前的分隔符被吸收', () => {
    expect(kinds(buildMenu([{ header: 'Empty' }, 'hidden', { header: 'Two' }, 'a', '-', { header: 'Three' }, 'chk', { header: 'Tail' }]))).toEqual(['#Two', 'Alpha', '#Three', 'Check']);
  });
  it('动作状态与覆盖项', () => {
    const [off, chk] = buildMenu([{ action: 'off', text: 'Custom', disabledReason: 'why' }, 'chk', { action: 'off', hideWhenDisabled: true }]);
    expect(off).toMatchObject({ text: 'Custom', disabled: true, hint: 'why' });
    expect(chk).toMatchObject({ checked: true, disabled: false });
  });
  it('空子菜单不显示', () => {
    expect(buildMenu([{ text: 'Sub', submenu: ['hidden'] }])).toEqual([]);
  });
});

describe('键盘选择', () => {
  let rows: ReturnType<typeof buildMenu>;
  beforeEach(() => {
    rows = buildMenu(['a', 'off', '-', 'chk', { text: 'Cherry', run }, { text: 'Compare', run }]);
  });
  it('跳过分隔符与禁用项并循环', () => {
    expect(nextRow(rows, -1, 1)).toBe(0);
    expect(nextRow(rows, 0, 1)).toBe(3);
    expect(nextRow(rows, 0, -1)).toBe(5);
    expect(nextRow(rows, 5, 1)).toBe(0);
    expect(nextRow(buildMenu(['off']), -1, 1)).toBe(-1);
  });
  it('同字母循环，不同字母按前缀', () => {
    expect(typeSelect(rows, -1, 'c')).toBe(3);
    expect(typeSelect(rows, 3, 'c')).toBe(4);
    expect(typeSelect(rows, 5, 'cc')).toBe(3);
    expect(typeSelect(rows, 3, 'co')).toBe(5);
    expect(typeSelect(rows, 0, 'z')).toBe(-1);
  });
});

describe('visibleItems', () => {
  it('过滤工具栏项并合并分隔符', () => {
    const views = new Map(['a', 'hidden', 'off', 'chk'].map((id) => [id, actionView(id)]));
    const keys = (items: Parameters<typeof visibleItems>[0]) => visibleItems(items, views).map((s) => s.key);
    expect(keys(['-', 'a', '-', 'hidden', '-', { action: 'off', hideWhenDisabled: true }, 'chk', { icon: 'x', text: 'B', run }, '-'])).toEqual(['a', 'sep-1', 'chk', 'B']);
  });
});
