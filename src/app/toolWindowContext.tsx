/** 标签内容与外壳之间的约定：是否可见、往工具窗口头部放按钮、上报状态栏信息。 */
import { createContext, useContext, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { isFocusVisible } from '@/ui';

interface TabContext {
  /** 当前标签显示在屏幕上（所在工具窗口可见且标签被选中）。 */
  active: boolean;
  headerSlot: HTMLElement | null;
}

export const TabContentContext = createContext<TabContext>({ active: true, headerSlot: null });

/** 标签内容是否正在显示；不可见时可暂停昂贵的刷新。 */
export const useTabActive = () => useContext(TabContentContext).active;

/** 切回已打开的编辑区标签时把焦点移进内容；用方向键在标签间移动时除外。 */
export function useFocusOnActivate(focus: () => void) {
  const active = useTabActive();
  const latest = useRef(focus);
  latest.current = focus;
  const first = useRef(true);
  useEffect(() => {
    // 首次显示时的焦点由打开方决定。
    const opening = first.current;
    first.current = false;
    if (!active || opening) return;
    // 标签在按下鼠标时就切换，浏览器随后才把焦点给标签按钮。
    const t = setTimeout(() => {
      const at = document.activeElement;
      if (!at || at === document.body || (at.closest('[data-editor-area]') && !(at.matches('[role="tab"]') && isFocusVisible(at)))) latest.current();
    });
    return () => clearTimeout(t);
  }, [active]);
}

/** 把工具按钮渲染到所在工具窗口的头部右侧，仅当前标签的会显示。 */
export function ToolWindowActions({ children }: { children: ReactNode }) {
  const { active, headerSlot } = useContext(TabContentContext);
  return active && headerSlot ? createPortal(children, headerSlot) : null;
}

export interface EditorStatus {
  /** 仓库根与相对路径，显示为 “仓库 › 目录 › 文件”。 */
  path?: string;
  /** 1 起的行列。 */
  line?: number;
  column?: number;
  eol?: 'LF' | 'CRLF' | 'CR' | 'Mixed';
  encoding?: string;
  readOnly?: boolean;
}

export const useEditorStatusStore = create<{ status: Record<string, EditorStatus> }>(() => ({ status: {} }));

/** 编辑器标签内容调用：把文件路径、光标位置等交给状态栏。id 为 EditorTab.id。 */
export function useEditorStatus(id: string, status: EditorStatus) {
  const key = JSON.stringify(status);
  useEffect(() => {
    useEditorStatusStore.setState((s) => ({ status: { ...s.status, [id]: JSON.parse(key) as EditorStatus } }));
  }, [id, key]);
  useEffect(
    () => () =>
      useEditorStatusStore.setState((s) => {
        const status = { ...s.status };
        delete status[id];
        return { status };
      }),
    [id],
  );
}
