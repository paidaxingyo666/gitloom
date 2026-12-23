/** 与具体 Git 功能无关的全局动作：项目、窗口、视图、标签。 */
import { getAction, registerActions } from '@/actions/registry';
import type { Action, Shortcut } from '@/actions/registry';
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { reloadChanges } from '@/state/changes';
import { activateEditor, closeEditor, closeGitTab, toggleToolWindow, useLayout } from '@/state/layout';
import { reloadRepos, useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { choose } from '@/ui';
import { openAbout } from '../About';
import { findAction } from '../findAction';
import { closeCurrentProject } from '../projects';
import { guardAction } from '../serviceUtil';
import { KEYMAP_KEY, currentKeymap } from '../shortcuts';
import { hasSlot } from '../slots';
import { previewTheme } from '@/theme/theme';
import { editorActions } from './editor';
import { activeToolWindow, anyToolWindowVisible, canRestoreWindows, focusEditor, hideAllOrRestore, hideToolWindow, jumpToLast, maximizeActive, stretch, useActiveToolWindow } from '../toolWindows';
import { closeWindow, cycleWindow, minimizeWindow, openWindow, quitApp, toggleFullscreen, toggleMaximizeWindow, useAppWindows, useWindowState } from '../window';

const hasProject = () => !!useProject.getState().project;

interface Def {
  id: string;
  en: string;
  zh: string;
  icon?: string;
  shortcut?: Shortcut;
  enabled?: () => boolean;
  visible?: () => boolean;
  checked?: () => boolean;
  inTextFields?: boolean;
  hidden?: boolean;
  run: () => unknown;
}
const make = (d: Def): Action => ({
  id: d.id, text: () => tr(d.en, d.zh), icon: d.icon, shortcut: d.shortcut, isEnabled: d.enabled, isVisible: d.visible, isChecked: d.checked,
  inTextFields: d.inTextFields, hidden: d.hidden, run: guardAction(d.run),
});

// ── 标签：焦点在 Git 工具窗口时操作它的标签，否则操作编辑区标签 ──
const commitTabs = () => (['changes', hasSlot('shelfTab') && 'shelf', hasSlot('stashTab') && 'stash'] as const).filter(Boolean) as ('changes' | 'shelf' | 'stash')[];

function tabContext(): { ids: string[]; active: string | null; select: (id: string) => void } {
  const s = useLayout.getState();
  switch (activeToolWindow()) {
    case 'git': return { ids: s.gitTabs.map((t) => t.id), active: s.activeGitTab, select: (id) => useLayout.setState({ activeGitTab: id }) };
    case 'commit': return { ids: commitTabs(), active: s.commitTab, select: (id) => useLayout.setState({ commitTab: id as 'changes' }) };
    default: return { ids: s.editors.map((e) => e.id), active: s.activeEditor, select: activateEditor };
  }
}
function stepTab(d: 1 | -1) {
  const c = tabContext();
  if (c.ids.length < 2) return;
  const i = c.ids.indexOf(c.active ?? '');
  c.select(c.ids[(i + d + c.ids.length) % c.ids.length]);
}
async function closeActiveEditor() {
  const s = useLayout.getState();
  if (s.activeEditor && (await closeEditor(s.activeEditor))) requestAnimationFrame(() => focusEditor());
}
async function closeTab() {
  const s = useLayout.getState();
  if (activeToolWindow() === 'git') {
    const t = s.gitTabs.find((x) => x.id === s.activeGitTab);
    // 固定标签上不误关编辑区标签；IDEA 中同样没有反应。
    if (t?.closable) closeGitTab(t.id);
    return;
  }
  if (s.activeEditor) return closeActiveEditor();
  // 没有可关闭的标签时，macOS 惯例是关闭窗口。
  if (isMac && !hasProject()) await closeWindow();
}

async function refreshAll() {
  const p = useProject.getState().project;
  if (!p) return;
  await runTask(tr('Refreshing…', '正在刷新…'), (taskId) => rpc('repo.refresh', { project: p.id, taskId }));
  await Promise.all([reloadRepos(), reloadChanges(true)]);
}

const zoom = (d: number) => {
  const { uiFontSize, editorFontSize } = getSettings().appearance;
  const clamp = (v: number) => Math.max(9, Math.min(24, v));
  return patchSettings({ appearance: d ? { uiFontSize: clamp(uiFontSize + d), editorFontSize: clamp(editorFontSize + d) } : { uiFontSize: 13, editorFontSize: 13 } });
};
const editorZoom = (d: number) => patchSettings({ appearance: { editorFontSize: Math.max(8, Math.min(40, getSettings().appearance.editorFontSize + d)) } });

/** 先选类别再选方案；主题在移动高亮时即时预览，取消则恢复。 */
async function quickSwitch() {
  const cur = getSettings().appearance.theme;
  const keymap = currentKeymap();
  const name = isMac ? 'macOS' : 'Windows';
  const v = await choose<string>({
    title: tr('Switch', '切换'),
    items: [
      { value: 'theme', text: tr('Theme', '主题'), children: (['system', 'dark', 'light'] as const).map((t) => ({ value: `theme:${t}`, text: themeName(t), checked: t === cur })) },
      {
        value: 'keymap', text: tr('Keymap', '键位方案'),
        children: [
          { value: 'keymap:default', text: name, checked: !keymap.custom },
          ...(Object.keys(keymap.map).length ? [{ value: 'keymap:custom', text: tr(`${name} copy`, `${name} 副本`), checked: keymap.custom }] : []),
        ],
      },
    ],
    onActive: (value) => previewTheme(value.startsWith('theme:') ? (value.slice(6) as typeof cur) : null),
  });
  previewTheme(null);
  if (v?.startsWith('theme:')) await patchSettings({ appearance: { theme: v.slice(6) as typeof cur } });
  else if (v?.startsWith('keymap:')) setUiState(KEYMAP_KEY, JSON.stringify({ ...keymap, custom: v === 'keymap:custom' }));
}
export const themeName = (t: 'system' | 'dark' | 'light') => (t === 'system' ? tr('Sync with OS', '跟随系统') : t === 'dark' ? tr('Dark', '深色') : tr('Light', '浅色'));

const statusBarVisible = () => getSettings().ui['shell.statusBar'] !== false;

const defs: Def[] = [
  // 文件
  { id: 'project.open', en: 'Open…', zh: '打开…', icon: 'open', run: () => services.openProjectDialog() },
  { id: 'project.clone', en: 'Clone Repository…', zh: '克隆仓库…', run: () => services.openCloneDialog() },
  { id: 'project.init', en: 'Create Git Repository…', zh: '创建 Git 仓库…', run: () => services.initRepository() },
  { id: 'project.close', en: 'Close Project', zh: '关闭项目', enabled: hasProject, run: closeCurrentProject },
  { id: 'app.newWindow', en: 'New Window', zh: '新建窗口', shortcut: { mac: 'Mod+Shift+N', win: 'Ctrl+Shift+N' }, run: () => openWindow() },
  { id: 'app.settings', en: 'Settings…', zh: '设置…', icon: 'settings', shortcut: { mac: 'Mod+Comma', win: 'Ctrl+Alt+S' }, run: () => services.openSettings() },
  { id: 'app.reload', en: 'Reload All from Disk', zh: '从磁盘重新加载', icon: 'refresh', shortcut: { mac: 'Mod+Alt+Y', win: 'Ctrl+Alt+Y' }, enabled: hasProject, run: refreshAll },
  { id: 'app.exit', en: 'Exit', zh: '退出', visible: () => !isMac, run: quitApp },
  { id: 'app.quit', en: 'Quit GitLoom', zh: '退出 GitLoom', shortcut: { mac: 'Mod+Q' }, visible: () => isMac, run: quitApp },
  { id: 'app.about', en: 'About GitLoom', zh: '关于 GitLoom', run: openAbout },
  { id: 'app.findAction', en: 'Find Action…', zh: '查找操作…', icon: 'search', shortcut: { mac: 'Mod+Shift+A', win: 'Ctrl+Shift+A' }, hidden: true, run: findAction },
  { id: 'app.keymap', en: 'Keyboard Shortcuts', zh: '键盘快捷键', run: () => services.openSettings('keymap') },
  { id: 'app.showDataDir', en: isMac ? 'Show Settings Folder in Finder' : 'Show Settings Folder in Explorer', zh: isMac ? '在访达中显示设置目录' : '在资源管理器中显示设置目录', run: async () => rpc('app.revealInFileManager', { path: (await rpc('app.info', {})).dataDir }) },

  // 工具窗口
  { id: 'toolWindow.commit', en: 'Commit', zh: '提交', icon: 'twCommit', shortcut: { mac: 'Mod+0', win: 'Alt+0' }, enabled: hasProject, run: () => toggleToolWindow('commit') },
  { id: 'toolWindow.files', en: 'Files', zh: '文件', icon: 'folder', shortcut: { mac: 'Mod+1', win: 'Alt+1' }, enabled: hasProject, visible: () => hasSlot('filesToolWindow'), run: () => toggleToolWindow('files') },
  { id: 'toolWindow.git', en: 'Git', zh: 'Git', icon: 'twVcs', shortcut: { mac: 'Mod+9', win: 'Alt+9' }, enabled: hasProject, run: () => toggleToolWindow('git') },
  { id: 'toolWindow.notifications', en: 'Notifications', zh: '通知', icon: 'twNotifications', enabled: hasProject, run: () => toggleToolWindow('notifications') },
  { id: 'toolWindow.hideActive', en: 'Hide Active Tool Window', zh: '隐藏当前工具窗口', shortcut: { mac: 'Shift+Escape', win: 'Shift+Escape' }, inTextFields: true, enabled: () => !!(activeToolWindow() ?? lastVisible()), run: () => { const id = activeToolWindow() ?? lastVisible(); if (id) hideToolWindow(id); } },
  { id: 'toolWindow.hideAll', en: 'Hide All Tool Windows', zh: '隐藏所有工具窗口', shortcut: { mac: 'Mod+Shift+F12', win: 'Ctrl+Shift+F12' }, enabled: () => hasProject() && (anyToolWindowVisible() || canRestoreWindows()), run: hideAllOrRestore },
  { id: 'toolWindow.maximize', en: 'Maximize Tool Window', zh: '最大化工具窗口', shortcut: { mac: 'Mod+Shift+Quote', win: 'Ctrl+Shift+Quote' }, enabled: () => hasProject() && anyToolWindowVisible(), checked: () => !!useLayout.getState().maximized, run: maximizeActive },
  { id: 'toolWindow.last', en: 'Jump to Last Tool Window', zh: '跳到上一个工具窗口', shortcut: { mac: 'F12', win: 'F12' }, enabled: hasProject, run: jumpToLast },
  { id: 'toolWindow.stretchLeft', en: 'Stretch to Left', zh: '向左拉伸', shortcut: { mac: 'Ctrl+Alt+Left', win: 'Ctrl+Alt+Shift+Left' }, enabled: () => !!activeToolWindow(), run: () => stretch('left') },
  { id: 'toolWindow.stretchRight', en: 'Stretch to Right', zh: '向右拉伸', shortcut: { mac: 'Ctrl+Alt+Right', win: 'Ctrl+Alt+Shift+Right' }, enabled: () => !!activeToolWindow(), run: () => stretch('right') },
  { id: 'toolWindow.stretchTop', en: 'Stretch to Top', zh: '向上拉伸', shortcut: { mac: 'Ctrl+Alt+Up', win: 'Ctrl+Alt+Shift+Up' }, enabled: () => !!activeToolWindow(), run: () => stretch('up') },
  { id: 'toolWindow.stretchBottom', en: 'Stretch to Bottom', zh: '向下拉伸', shortcut: { mac: 'Ctrl+Alt+Down', win: 'Ctrl+Alt+Shift+Down' }, enabled: () => !!activeToolWindow(), run: () => stretch('down') },

  // 标签
  { id: 'tab.next', en: 'Select Next Tab', zh: '选择下一个标签', shortcut: { mac: ['Mod+Shift+BracketRight', 'Ctrl+Right'], win: 'Alt+Right' }, enabled: () => tabContext().ids.length > 1, run: () => stepTab(1) },
  { id: 'tab.previous', en: 'Select Previous Tab', zh: '选择上一个标签', shortcut: { mac: ['Mod+Shift+BracketLeft', 'Ctrl+Left'], win: 'Alt+Left' }, enabled: () => tabContext().ids.length > 1, run: () => stepTab(-1) },
  { id: 'tab.list', en: 'Show List of Tabs', zh: '显示标签列表', shortcut: { mac: 'Ctrl+Shift+Down', win: 'Alt+Down' }, enabled: () => tabContext().ids.length > 1, run: showTabList },
  { id: 'tab.close', en: 'Close Tab', zh: '关闭标签', shortcut: { mac: 'Mod+W', win: 'Ctrl+F4' }, run: closeTab },
  { id: 'tab.closeActive', en: 'Close Active Tab', zh: '关闭活动标签', shortcut: { mac: 'Ctrl+Shift+F4', win: 'Ctrl+Shift+F4' }, enabled: () => !!useLayout.getState().activeEditor, run: closeActiveEditor },
  { id: 'tab.closeAll', en: 'Close All Tabs', zh: '关闭所有标签', enabled: () => useLayout.getState().editors.length > 0, run: async () => (await import('../projects')).closeAllEditors() },
  { id: 'tab.closeOthers', en: 'Close Other Tabs', zh: '关闭其他标签', enabled: () => useLayout.getState().editors.length > 1, run: async () => (await import('../projects')).closeAllEditors(useLayout.getState().activeEditor ?? undefined) },

  // 视图
  { id: 'view.fullscreen', en: 'Enter Full Screen', zh: '进入全屏', shortcut: { mac: 'Ctrl+Mod+F' }, checked: () => useWindowState.getState().fullscreen, run: toggleFullscreen },
  { id: 'view.compact', en: 'Compact Mode', zh: '紧凑模式', checked: () => getSettings().appearance.compactMode, run: () => patchSettings({ appearance: { compactMode: !getSettings().appearance.compactMode } }) },
  { id: 'view.statusBar', en: 'Status Bar', zh: '状态栏', checked: statusBarVisible, run: () => setUiState('shell.statusBar', !statusBarVisible()) },
  { id: 'view.zoomIn', en: 'Zoom In', zh: '放大', run: () => zoom(1) },
  { id: 'view.zoomOut', en: 'Zoom Out', zh: '缩小', run: () => zoom(-1) },
  { id: 'view.zoomReset', en: 'Reset Zoom', zh: '重置缩放', run: () => zoom(0) },
  { id: 'view.editorFontUp', en: 'Increase Editor Font Size', zh: '增大编辑器字号', shortcut: { mac: 'Ctrl+Shift+Period', win: 'Alt+Shift+Period' }, run: () => editorZoom(1) },
  { id: 'view.editorFontDown', en: 'Decrease Editor Font Size', zh: '减小编辑器字号', shortcut: { mac: 'Ctrl+Shift+Comma', win: 'Alt+Shift+Comma' }, run: () => editorZoom(-1) },
  { id: 'view.quickSwitch', en: 'Quick Switch Scheme…', zh: '快速切换方案…', shortcut: { mac: 'Ctrl+Backquote', win: 'Ctrl+Backquote' }, run: quickSwitch },
  { id: 'view.contextMenu', en: 'Show Context Menu', zh: '显示上下文菜单', shortcut: { win: 'Shift+F10' }, hidden: true, enabled: () => !!document.activeElement, run: () => void document.activeElement?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) },

  // 窗口
  { id: 'window.minimize', en: 'Minimize', zh: '最小化', shortcut: { mac: 'Mod+M' }, run: minimizeWindow },
  { id: 'window.zoom', en: 'Zoom', zh: '缩放', visible: () => isMac, run: toggleMaximizeWindow },
  { id: 'window.next', en: 'Next Project Window', zh: '下一个项目窗口', shortcut: { mac: 'Mod+Alt+Backquote', win: 'Ctrl+Alt+BracketRight' }, enabled: () => useAppWindows.getState().windows.length > 1, run: () => cycleWindow(1) },
  { id: 'window.previous', en: 'Previous Project Window', zh: '上一个项目窗口', shortcut: { mac: 'Mod+Alt+Shift+Backquote', win: 'Ctrl+Alt+BracketLeft' }, enabled: () => useAppWindows.getState().windows.length > 1, run: () => cycleWindow(-1) },
];

/** 焦点不在任何工具窗口时，“隐藏当前工具窗口”作用于最近用过且仍可见的那个。 */
function lastVisible() {
  const { last } = useActiveToolWindow.getState();
  return last && useLayout.getState().visible[last] ? last : null;
}

function showTabList() {
  const c = tabContext();
  const strip = document.querySelector(activeToolWindow() ? `[data-tool-window="${activeToolWindow()}"] .tabs` : '[data-editor-area] .tabs');
  const titles = new Map([...(strip?.querySelectorAll<HTMLElement>('[data-tab]') ?? [])].map((e) => [e.dataset.tab!, e.querySelector('.tab-title')?.textContent ?? '']));
  void choose({ items: c.ids.map((id) => ({ value: id, text: titles.get(id) ?? id })), selected: c.active ?? undefined, anchor: strip, minWidth: 220 }).then((id) => id && c.select(id));
}

export function registerAppActions() {
  registerActions(...defs.filter((d) => !getAction(d.id)).map(make), ...editorActions());
}

