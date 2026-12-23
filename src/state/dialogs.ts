/**
 * 模态对话框管理：任何地方都可以 `const r = await openDialog(MyDialog, props)`。
 * 对话框组件接收 `close(result)`；按 Esc 或点取消时以 undefined 关闭。
 */
import type { ComponentType } from 'react';
import { create } from 'zustand';

export interface DialogProps<R> {
  close: (result?: R) => void;
}

export interface DialogEntry {
  id: number;
  component: ComponentType<any>;
  props: any;
  close: (r?: any) => void;
}

export const useDialogs = create<{ stack: DialogEntry[] }>(() => ({ stack: [] }));

let seq = 0;

export function openDialog<P extends DialogProps<any>>(
  component: ComponentType<P>,
  props: Omit<P, 'close'>,
): Promise<(P extends DialogProps<infer R> ? R : never) | undefined> {
  return new Promise((resolve) => {
    const id = ++seq;
    const close = (r?: any) => {
      useDialogs.setState((s) => ({ stack: s.stack.filter((d) => d.id !== id) }));
      resolve(r);
    };
    useDialogs.setState((s) => ({ stack: [...s.stack, { id, component, props, close }] }));
  });
}
