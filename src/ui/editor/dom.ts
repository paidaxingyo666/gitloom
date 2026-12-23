/** 编辑器内浮层使用的小型 DOM 构造函数（这些元素不在 React 树内）。 */
import { iconElement } from './iconDom';

type Attrs = Record<string, string | boolean | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  el.append(...children);
  return el;
}

export function iconButton(icon: string, title: string, onClick: (e: MouseEvent) => void, className = ''): HTMLButtonElement {
  const b = h('button', { type: 'button', class: `ged-ib ${className}`.trim(), title, 'aria-label': title }, iconElement(icon));
  // 不让按钮抢走输入焦点。
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', onClick);
  return b;
}
