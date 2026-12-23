/** 工具窗口的激活跟踪、整体隐藏与拉伸。 */
import { create } from 'zustand';
import { activateToolWindow, setToolWindowVisible, toggleMaximized, useLayout } from '@/state/layout';
import type { ToolWindowId } from '@/state/layout';
import { getSettings, setUiState } from '@/state/settings';

/** 持有焦点的工具窗口；焦点在编辑区时为 null。菜单、弹窗获得焦点时保持不变。 */
export const useActiveToolWindow = create<{ active: ToolWindowId | null; last: ToolWindowId | null }>(() => ({ active: null, last: null }));

export function trackToolWindows() {
  useLayout.subscribe((s, p) => {
    if (s.visible === p.visible) return;
    // 同一侧只显示一个工具窗口：后打开的替换先打开的。
    if (s.visible.commit && s.visible.files) setToolWindowVisible(p.visible.commit ? 'commit' : 'files', false);
    const { active } = useActiveToolWindow.getState();
    if (active && !s.visible[active]) {
      useActiveToolWindow.setState({ active: null });
      // 被隐藏的面板带走了焦点，交还给编辑区，否则快捷键失去上下文。
      // 浏览器要到下一次渲染才把焦点移出已隐藏的元素，因此两种情况都要判断。
      setTimeout(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el.closest(`[data-tool-window="${active}"]`)) focusEditorArea();
      });
    }
  });
  document.addEventListener('focusin', (e) => {
    const t = e.target as Element;
    const id = t.closest<HTMLElement>('[data-tool-window]')?.dataset.toolWindow as ToolWindowId | undefined;
    const s = useActiveToolWindow.getState();
    if (id) {
      if (s.active !== id || s.last !== id) useActiveToolWindow.setState({ active: id, last: id });
    } else if (t.closest('[data-editor-area]') && s.active) useActiveToolWindow.setState({ active: null });
  });
}

/** 焦点交给编辑区；没有编辑器时返回 false。 */
export function focusEditor(): boolean {
  const area = document.querySelector<HTMLElement>('[data-editor-area] [data-editor-active]');
  if (!area) return false;
  const target = area.querySelector<HTMLElement>('[data-editor-focus], .cm-content, [tabindex="0"]') ?? area;
  target.focus();
  return true;
}

/** 当前应受“活动工具窗口”类动作影响的窗口。 */
export function activeToolWindow(): ToolWindowId | null {
  const { active } = useActiveToolWindow.getState();
  return active && useLayout.getState().visible[active] ? active : null;
}

export function hideToolWindow(id: ToolWindowId) {
  setToolWindowVisible(id, false);
}

const focusEditorArea = () => focusEditor() || document.querySelector<HTMLElement>('[data-editor-area]')?.focus();

const HIDDEN = 'layout.hiddenByHideAll';

export const anyToolWindowVisible = () => Object.values(useLayout.getState().visible).some(Boolean);
export const canRestoreWindows = () => !!(getSettings().ui[HIDDEN] as string[] | undefined)?.length;

/** 隐藏全部；再次执行时恢复刚才隐藏的那些。 */
export function hideAllOrRestore() {
  const visible = (Object.entries(useLayout.getState().visible) as [ToolWindowId, boolean][]).filter(([, v]) => v).map(([id]) => id);
  if (visible.length) {
    setUiState(HIDDEN, visible);
    visible.forEach((id) => setToolWindowVisible(id, false));
    focusEditor();
  } else {
    ((getSettings().ui[HIDDEN] as ToolWindowId[] | undefined) ?? []).forEach((id) => setToolWindowVisible(id, true));
    setUiState(HIDDEN, undefined);
  }
}

export function maximizeActive() {
  const id = activeToolWindow() ?? useActiveToolWindow.getState().last;
  if (id && useLayout.getState().visible[id]) toggleMaximized(id);
}

export function jumpToLast() {
  const { active, last } = useActiveToolWindow.getState();
  if (active) focusEditor();
  else activateToolWindow(last ?? 'git');
}

export type Edge = 'left' | 'right' | 'bottom';
/** 各侧尺寸占内容区的比例，与 IDEA 的 WindowInfo.weight 一致。 */
export const SIZE_KEY: Record<Edge, string> = { left: 'layout.leftWeight', right: 'layout.rightWeight', bottom: 'layout.bottomWeight' };
export const DEFAULT_WEIGHT: Record<Edge, number> = { left: 0.33, right: 0.25, bottom: 0.5 };
export const EDGE_OF: Record<ToolWindowId, Edge> = { commit: 'left', files: 'left', git: 'bottom', notifications: 'right' };

export const clampWeight = (w: number) => Math.max(0.1, Math.min(0.85, w));

export function stretch(dir: 'left' | 'right' | 'up' | 'down') {
  const id = activeToolWindow();
  if (!id) return;
  const edge = EDGE_OF[id];
  const horizontal = dir === 'left' || dir === 'right';
  if ((edge === 'bottom') === horizontal) return;
  const grow = edge === 'left' ? dir === 'right' : edge === 'right' ? dir === 'left' : dir === 'up';
  const cur = (getSettings().ui[SIZE_KEY[edge]] as number | undefined) ?? DEFAULT_WEIGHT[edge];
  setUiState(SIZE_KEY[edge], clampWeight(cur + (grow ? 0.03 : -0.03)));
}
