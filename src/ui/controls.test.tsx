import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '@/i18n';
import { useDialogs } from '@/state/dialogs';
import { choose, confirm, ComboBox, DialogHost, messageBox, prompt, SearchField, Toolbar } from './index';
import { filterItems } from './ListPopup';
import { moveActive } from './PopupList';
import { pushHistory } from './SearchField';
import { clampSplit } from './Splitter';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
const render = (n: ReactNode) => act(() => root.render(n));
const key = (el: Element | null, k: string, init: KeyboardEventInit = {}) => act(() => void el!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })));
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text)!;
const click = (el: Element) => act(() => (el as HTMLElement).click());
const type = (el: HTMLInputElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

beforeEach(() => {
  setLanguage('en');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => {
    useDialogs.setState({ stack: [] });
    root.unmount();
  });
  document.body.innerHTML = '';
});

describe('消息框', () => {
  it('confirm 返回 ok / extra / false', async () => {
    render(<DialogHost />);
    const ask = () => {
      let p!: Promise<string | false>;
      act(() => void (p = confirm({ title: 'T', message: 'M', okText: 'Yes', extra: 'No' })));
      return p;
    };
    let p = ask();
    click(button('Yes'));
    expect(await p).toBe('ok');
    p = ask();
    click(button('No'));
    expect(await p).toBe('extra');
    p = ask();
    key(document.activeElement, 'Escape');
    expect(await p).toBe(false);
  });
  it('只有确认按钮的消息框按 Esc 等同确认', async () => {
    render(<DialogHost />);
    let p!: Promise<number>;
    act(() => void (p = messageBox({ title: 'T', message: 'M' })));
    key(document.activeElement, 'Escape');
    expect(await p).toBe(0);
  });
  it('prompt 校验失败时 Enter 无效，输入法组字中的 Enter 不提交', async () => {
    render(<DialogHost />);
    let p!: Promise<string | undefined>;
    act(() => void (p = prompt({ title: 'T', value: 'x', validate: (v) => (v === 'bad' ? 'nope' : null) })));
    const input = document.querySelector<HTMLInputElement>('.dlg input')!;
    type(input, 'bad');
    key(input, 'Enter');
    expect(document.querySelector('.dlg')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    type(input, 'good');
    key(input, 'Enter', { isComposing: true });
    expect(document.querySelector('.dlg')).toBeTruthy();
    key(input, 'Enter');
    expect(await p).toBe('good');
  });
});

describe('choose', () => {
  const items = [{ value: 1, text: 'one' }, { value: 2, text: 'two' }, { value: 3, text: 'three', children: [{ value: 31, text: 'sub' }] }];
  it('键入过滤后回车；Esc 先清空再取消', async () => {
    render(<DialogHost />);
    let p!: Promise<number | undefined>;
    act(() => void (p = choose({ items })));
    const input = document.querySelector<HTMLInputElement>('.lpopup input')!;
    type(input, 'tw');
    expect(document.querySelectorAll('[role=option]').length).toBe(1);
    key(input, 'Escape');
    expect(document.querySelectorAll('[role=option]').length).toBe(3);
    type(input, 'tw');
    key(input, 'Enter');
    expect(await p).toBe(2);
    act(() => void (p = choose({ items })));
    key(document.querySelector('.lpopup input'), 'Escape');
    expect(await p).toBeUndefined();
  });
});

describe('ComboBox', () => {
  it('键入弹出补全，方向键与回车采纳', () => {
    const onChange = vi.fn();
    const ui = (v: string) => <ComboBox value={v} onChange={onChange} options={['origin/main', 'origin/dev']} />;
    render(ui(''));
    const input = host.querySelector('input')!;
    type(input, 'de');
    render(ui('de'));
    expect(document.querySelectorAll('[role=option]').length).toBe(1);
    key(input, 'ArrowDown');
    key(input, 'Enter');
    expect(onChange).toHaveBeenLastCalledWith('origin/dev');
    expect(document.querySelectorAll('[role=option]').length).toBe(0);
  });
});

describe('SearchField', () => {
  it('Esc 清空，选项开关', () => {
    const onChange = vi.fn();
    const onOptions = vi.fn();
    render(<SearchField value="abc" onChange={onChange} options={{ regex: false }} onOptionsChange={onOptions} />);
    key(host.querySelector('input'), 'Escape');
    expect(onChange).toHaveBeenCalledWith('');
    key(host.querySelector('input'), 'x', { altKey: true, code: 'KeyX' });
    expect(onOptions).toHaveBeenCalledWith({ regex: true });
  });
});

describe('Toolbar', () => {
  it('自定义按钮可点击，禁用项不响应，只有一个 Tab 停靠点', () => {
    const a = vi.fn();
    const b = vi.fn();
    render(<Toolbar items={[{ icon: 'add', text: 'A', run: a }, '-', { icon: 'add', text: 'B', disabled: true, run: b }]} />);
    const [x, y] = host.querySelectorAll('button');
    click(x);
    click(y);
    expect(a).toHaveBeenCalledOnce();
    expect(b).not.toHaveBeenCalled();
    expect(host.querySelectorAll('button[tabindex="0"]').length).toBe(1);
  });
});

describe('纯函数', () => {
  const list = ['a', 'b', 'c'].map((t, i) => ({ item: { value: t, text: t, disabled: i === 1 } }));
  it('moveActive 跳过禁用、循环、翻页到头', () => {
    expect(moveActive(list, 0, 1)).toBe(2);
    expect(moveActive(list, 2, 1)).toBe(0);
    expect(moveActive(list, -1, -1)).toBe(2);
    expect(moveActive(list, 0, 1, 10)).toBe(2);
    expect(moveActive(list, 2, 1, 1, false)).toBe(2);
    expect(moveActive([], 0, 1)).toBe(-1);
  });
  it('filterItems 把分组标题带到组内首个命中项', () => {
    const r = filterItems([{ value: 1, text: 'x', separatorAbove: 'G1' }, { value: 2, text: 'ab' }, { value: 3, text: 'abc' }, { value: 4, text: 'ab4', separatorAbove: true }], 'ab');
    expect(r.map((s) => s.item.separatorAbove)).toEqual(['G1', undefined, undefined]);
  });
  it('clampSplit 保证两侧最小值', () => {
    expect(clampSplit(10, 500, 100, 100, 'first')).toBe(100);
    expect(clampSplit(480, 500, 100, 150, 'first')).toBe(350);
    expect(clampSplit(480, 500, 100, 150, 'second')).toBe(400);
    expect(clampSplit(200, 150, 100, 100, 'first')).toBe(100);
  });
  it('pushHistory 去重置顶', () => {
    expect(pushHistory(['a', 'b'], 'b')).toEqual(['b', 'a']);
    expect(pushHistory(['a'], '  ')).toEqual(['a']);
  });
});
