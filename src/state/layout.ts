/**
 * 窗口布局：左侧工具窗口（提交/搁置/贮藏）、底部 Git 工具窗口（日志等标签）、中央编辑区标签。
 * 没有打开任何编辑器标签时，底部的 Git 工具窗口自动占满中央区域。
 */
import type { ComponentType } from 'react';
import { create } from 'zustand';
import { setUiState, getSettings } from './settings';

export type ToolWindowId = 'commit' | 'git' | 'notifications' | 'files';

/** 编辑区标签：差异、文件、合并等。 */
export interface EditorTab {
  /** 相同 id 再次打开时激活已有标签并更新 props。 */
  id: string;
  title: string;
  icon?: string;
  tooltip?: string;
  component: ComponentType<any>;
  props: any;
  /** 预览标签（斜体）：下一个预览会替换它。 */
  preview?: boolean;
  /** 返回 false 阻止关闭（例如有未保存内容）。 */
  beforeClose?: () => boolean | Promise<boolean>;
}

/** Git 工具窗口中的标签：主日志固定存在，其余可关闭。 */
export interface GitTab {
  id: string;
  title: string;
  component: ComponentType<any>;
  props: any;
  closable: boolean;
}

interface State {
  visible: Record<ToolWindowId, boolean>;
  maximized: ToolWindowId | null;
  editors: EditorTab[];
  activeEditor: string | null;
  gitTabs: GitTab[];
  activeGitTab: string | null;
  /** 提交工具窗口中的子标签。 */
  commitTab: 'changes' | 'shelf' | 'stash';
}

export const useLayout = create<State>(() => ({
  visible: { commit: true, git: true, notifications: false, files: false },
  maximized: null,
  editors: [],
  activeEditor: null,
  gitTabs: [],
  activeGitTab: null,
  commitTab: 'changes',
}));

export function initLayout() {
  const v = getSettings().ui['layout.visible'];
  if (v) useLayout.setState((s) => ({ visible: { ...s.visible, ...v } }));
}

export function setToolWindowVisible(id: ToolWindowId, visible: boolean) {
  useLayout.setState((s) => ({ visible: { ...s.visible, [id]: visible }, maximized: !visible && s.maximized === id ? null : s.maximized }));
  setUiState('layout.visible', useLayout.getState().visible);
}

/** 显示工具窗口并聚焦其中带 data-tool-window-focus 的元素。 */
export function activateToolWindow(id: ToolWindowId) {
  if (!useLayout.getState().visible[id]) setToolWindowVisible(id, true);
  requestAnimationFrame(() => {
    const w = document.querySelector<HTMLElement>(`[data-tool-window="${id}"]`);
    (w?.querySelector<HTMLElement>('[data-tool-window-focus]') ?? w)?.focus();
  });
}

/** 与 IDEA 的 Alt+N 一致：未显示则显示并聚焦；已聚焦则隐藏；仅可见则聚焦。 */
export function toggleToolWindow(id: ToolWindowId) {
  const visible = useLayout.getState().visible[id];
  const el = document.querySelector(`[data-tool-window="${id}"]`);
  if (visible && el?.contains(document.activeElement)) setToolWindowVisible(id, false);
  else activateToolWindow(id);
}

export function toggleMaximized(id: ToolWindowId) {
  useLayout.setState((s) => ({ maximized: s.maximized === id ? null : id }));
}

export function openEditor(tab: EditorTab) {
  useLayout.setState((s) => {
    const same = s.editors.findIndex((e) => e.id === tab.id);
    let editors: EditorTab[];
    if (same >= 0) editors = s.editors.map((e, i) => (i === same ? { ...tab, preview: e.preview && tab.preview } : e));
    else {
      const old = tab.preview ? s.editors.findIndex((e) => e.preview) : -1;
      editors = old >= 0 ? s.editors.map((e, i) => (i === old ? tab : e)) : [...s.editors, tab];
    }
    return { editors, activeEditor: tab.id };
  });
}

export async function closeEditor(id: string): Promise<boolean> {
  const tab = useLayout.getState().editors.find((e) => e.id === id);
  if (!tab) return true;
  if (tab.beforeClose && !(await tab.beforeClose())) return false;
  useLayout.setState((s) => {
    const i = s.editors.findIndex((e) => e.id === id);
    const editors = s.editors.filter((e) => e.id !== id);
    return { editors, activeEditor: s.activeEditor === id ? (editors[Math.min(i, editors.length - 1)]?.id ?? null) : s.activeEditor };
  });
  return true;
}

export function activateEditor(id: string) {
  useLayout.setState({ activeEditor: id });
}

export function openGitTab(tab: GitTab) {
  useLayout.setState((s) => ({
    gitTabs: s.gitTabs.some((t) => t.id === tab.id) ? s.gitTabs.map((t) => (t.id === tab.id ? tab : t)) : [...s.gitTabs, tab],
    activeGitTab: tab.id,
  }));
  activateToolWindow('git');
}

export function closeGitTab(id: string) {
  useLayout.setState((s) => {
    const i = s.gitTabs.findIndex((t) => t.id === id);
    if (i < 0 || !s.gitTabs[i].closable) return s;
    const gitTabs = s.gitTabs.filter((t) => t.id !== id);
    return { gitTabs, activeGitTab: s.activeGitTab === id ? (gitTabs[Math.max(0, i - 1)]?.id ?? null) : s.activeGitTab };
  });
}

export function setCommitTab(tab: State['commitTab']) {
  useLayout.setState({ commitTab: tab });
  activateToolWindow('commit');
}
