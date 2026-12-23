/**
 * 主菜单结构：macOS 原生菜单栏与 Windows 汉堡菜单共用这一份定义，条目状态来自动作表。
 */
import { getAction } from '@/actions/registry';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { formatShortcut } from '@/actions/registry';
import { useLayout } from '@/state/layout';
import type { MenuEntry, MenuItem, MenuSubmenu } from '@/ui';
import { currentFile } from './actions/git';
import { canEdit, edit } from './editing';
import type { EditCommand } from './editing';
import { displayPath } from './paths';
import { setUiState, useUiState, getSettings, patchSettings } from '@/state/settings';
import { openProjectPath, useRecent } from './projects';

/** 原生菜单额外需要的信息；汉堡菜单忽略这些字段。 */
export interface NativeHints {
  /** `Mod+C` 形式。动作条目的快捷键取自动作表，不需要给出。 */
  accelerator?: string;
  /** 由系统实现的条目（剪贴板类命令只有系统菜单项能可靠作用于 WebView）。 */
  predefined?: 'Cut' | 'Copy' | 'Paste' | 'SelectAll' | 'Hide' | 'HideOthers' | 'ShowAll' | 'Services' | 'BringAllToFront';
  /** 模态对话框打开时仍可用。 */
  inModal?: boolean;
}

export interface TopMenu {
  id: 'app' | 'file' | 'edit' | 'view' | 'git' | 'window' | 'help';
  text: string;
  items: MenuEntry[];
}

/** Windows 主菜单的显示方式：汉堡按钮、并入工具栏、独立一行。 */
export type MenuMode = 'hamburger' | 'toolbar' | 'separate';
const MODE = 'shell.mainMenu';
export const useMenuMode = () => useUiState<MenuMode>(MODE, 'hamburger')[0];
const menuModes = (): MenuSubmenu => {
  const cur = (getSettings().ui[MODE] as MenuMode | undefined) ?? 'hamburger';
  const item = (mode: MenuMode, text: string): MenuItem => ({ text, checked: cur === mode, run: () => setUiState(MODE, mode) });
  return {
    text: tr('Main Menu', '主菜单'),
    submenu: [item('hamburger', tr('Under Hamburger Button', '在汉堡按钮下')), item('toolbar', tr('Merged with Main Toolbar', '与主工具栏合并')), item('separate', tr('In Separate Toolbar', '在单独的工具栏中'))],
  };
};

/** 只引用已登记的动作，功能未接入时菜单里不出现死条目。 */
const only = (entries: MenuEntry[]): MenuEntry[] => entries.filter((e) => typeof e !== 'string' || e === '-' || !!getAction(e));

const editItem = (cmd: EditCommand, en: string, zh: string, mac: string, win: string, predefined?: NativeHints['predefined'], icon?: string): MenuItem & NativeHints => ({
  text: tr(en, zh), icon, shortcut: formatShortcut(isMac ? mac : win), accelerator: mac, predefined, inModal: true, disabled: !canEdit(cmd), run: () => edit(cmd),
});

/** 输入框右键菜单也用它。 */
export const editEntries = (): (MenuItem & NativeHints)[] => [
  editItem('cut', 'Cut', '剪切', 'Mod+X', 'Ctrl+X', 'Cut', 'cut'),
  editItem('copy', 'Copy', '复制', 'Mod+C', 'Ctrl+C', 'Copy', 'copy'),
  editItem('paste', 'Paste', '粘贴', 'Mod+V', 'Ctrl+V', 'Paste', 'paste'),
];

const system = (predefined: NonNullable<NativeHints['predefined']>, text: string): MenuItem & NativeHints => ({ text, predefined, inModal: true, run: () => {} });

const recent = (): MenuSubmenu => ({
  text: tr('Recent Projects', '最近的项目'),
  submenu: useRecent.getState().items.filter((r) => r.exists).slice(0, 20).map((r) => ({ text: displayPath(r.path), run: () => void openProjectPath(r.path) })),
});

const FILE_WRAP = 'fileEditor.softWrap';
/** 作用于活动的编辑器标签：文件标签只有自动换行一项，差异标签三项都有。 */
function activeEditorMenu(): MenuSubmenu {
  const { editors, activeEditor } = useLayout.getState();
  const tab = editors.find((e) => e.id === activeEditor);
  const isFile = !!tab?.props?.file && !tab.props.request;
  const { diff, ui } = getSettings();
  const toggle = (text: string, key: 'softWraps' | 'showWhitespaces' | 'showLineNumbers', disabled: boolean): MenuItem => ({ text, checked: diff[key], disabled, run: () => patchSettings({ diff: { [key]: !diff[key] } }) });
  return {
    text: tr('Active Editor', '活动编辑器'), disabled: !tab,
    submenu: [
      isFile ? { text: tr('Soft-Wrap', '自动换行'), checked: !!ui[FILE_WRAP], run: () => setUiState(FILE_WRAP, !ui[FILE_WRAP]) } : toggle(tr('Soft-Wrap', '自动换行'), 'softWraps', false),
      toggle(tr('Show Whitespaces', '显示空白字符'), 'showWhitespaces', isFile),
      toggle(tr('Show Line Numbers', '显示行号'), 'showLineNumbers', isFile),
    ],
  };
}

export function mainMenu(): TopMenu[] {
  const file = currentFile();
  const menus: (TopMenu | false)[] = [
    isMac && {
      id: 'app', text: 'GitLoom',
      items: ['app.about', '-', 'app.settings', '-', system('Services', tr('Services', '服务')), '-', system('Hide', tr('Hide GitLoom', '隐藏 GitLoom')), system('HideOthers', tr('Hide Others', '隐藏其他')), system('ShowAll', tr('Show All', '全部显示')), '-', 'app.quit'],
    },
    {
      id: 'file', text: tr('File', '文件'),
      items: only(['app.newWindow', 'project.open', 'project.clone', 'project.init', recent(), 'project.close', '-', !isMac && 'app.settings', 'app.reload', '-', 'app.exit']),
    },
    {
      id: 'edit', text: tr('Edit', '编辑'),
      items: [
        editItem('undo', 'Undo', '撤销', 'Mod+Z', 'Ctrl+Z', undefined, 'undo'),
        editItem('redo', 'Redo', '重做', 'Mod+Shift+Z', 'Ctrl+Shift+Z', undefined, 'redo'),
        '-',
        ...editEntries(),
        ...only(['file.copyPath']),
        editItem('delete', 'Delete', '删除', '', '', undefined, 'delete'),
        '-',
        editItem('find', 'Find…', '查找…', '', 'Ctrl+F'),
        '-',
        editItem('selectAll', 'Select All', '全选', 'Mod+A', 'Ctrl+A', 'SelectAll'),
      ],
    },
    {
      id: 'view', text: tr('View', '视图'),
      items: [
        { text: tr('Tool Windows', '工具窗口'), submenu: only(['toolWindow.commit', 'toolWindow.files', 'toolWindow.git', 'toolWindow.notifications']) },
        {
          text: tr('Appearance', '外观'),
          submenu: only(['view.fullscreen', 'view.compact', '-', 'view.zoomIn', 'view.zoomOut', 'view.zoomReset', '-', 'view.editorFontUp', 'view.editorFontDown', '-', 'view.statusBar', !isMac && menuModes()]),
        },
        '-',
        ...only(['diff.compareWithClipboard']),
        'view.quickSwitch',
        '-',
        activeEditorMenu(),
      ],
    },
    {
      id: 'git', text: 'Git',
      items: only([
        'git.commit', 'git.push', 'git.update', 'git.pull', 'git.fetch', 'git.unshallow', '-',
        'git.merge', 'git.abortMerge', 'git.rebase', 'git.continueRebase', 'git.skipRebase', 'git.abortRebase', 'git.resolveConflicts', '-',
        'git.branches', 'git.newBranch', 'git.newTag', 'git.checkoutRevision', 'git.resetHead', 'git.cleanupBranches', '-',
        'git.newWorktree', 'git.worktrees', '-',
        'git.showLog',
        { text: tr('Patch', '补丁'), submenu: only(['git.createPatch', 'git.applyPatch', 'git.applyPatchClipboard', '-', 'shelf.importPatches']) },
        { text: tr('Uncommitted Changes', '未提交的更改'), submenu: only(['git.shelve', 'git.shelveSilently', 'git.saveToShelf', 'git.showShelf', '-', 'git.stash', 'git.stashSilently', 'git.unstash', 'git.showStash', '-', 'git.rollback']) },
        file && { text: tr('Current File', '当前文件'), submenu: only(['file.commit', 'file.add', '-', 'file.annotate', 'file.showDiff', 'file.compareWithRevision', 'file.compareWithBranch', '-', 'file.showHistory', 'file.showHistoryForSelection', '-', 'file.rollback']) },
        '-',
        'git.manageRemotes', { action: 'project.clone', text: tr('Clone…', '克隆…') }, '-',
        'git.operations', '-',
        'git.abortRevert', 'git.continueCherryPick', 'git.abortCherryPick',
      ]),
    },
    {
      id: 'window', text: tr('Window', '窗口'),
      items: only([
        'window.minimize', 'window.zoom', '-', 'window.next', 'window.previous', '-',
        { text: tr('Active Tool Window', '活动工具窗口'), submenu: only(['toolWindow.hideActive', 'toolWindow.hideAll', 'toolWindow.last', 'toolWindow.maximize', '-', 'toolWindow.stretchLeft', 'toolWindow.stretchRight', 'toolWindow.stretchTop', 'toolWindow.stretchBottom']) },
        { text: tr('Editor Tabs', '编辑器标签'), submenu: only(['tab.next', 'tab.previous', 'tab.list', '-', 'tab.close', 'tab.closeOthers', 'tab.closeAll']) },
        isMac && '-', isMac && system('BringAllToFront', tr('Bring All to Front', '前置全部窗口')),
      ]),
    },
    { id: 'help', text: tr('Help', '帮助'), items: only(['app.findAction', 'app.keymap', '-', 'app.showDataDir', !isMac && '-', !isMac && 'app.about']) },
  ];
  return menus.filter((m): m is TopMenu => !!m);
}
