/** 命令式浮层（菜单、列表弹窗）的挂载点。 */
import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { create } from 'zustand';

interface Overlay {
  id: number;
  node: ReactNode;
}
const useOverlays = create<{ items: Overlay[] }>(() => ({ items: [] }));
let seq = 0;

/** 渲染一个浮层，返回关闭函数。 */
export function openOverlay(render: (close: () => void) => ReactNode): () => void {
  const id = ++seq;
  const close = () => useOverlays.setState((s) => (s.items.some((i) => i.id === id) ? { items: s.items.filter((i) => i.id !== id) } : s));
  useOverlays.setState((s) => ({ items: [...s.items, { id, node: render(close) }] }));
  return close;
}

export function OverlayHost() {
  const items = useOverlays((s) => s.items);
  return items.map((i) => <Fragment key={i.id}>{i.node}</Fragment>);
}
