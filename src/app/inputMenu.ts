/** 输入框的右键菜单与其余区域的默认菜单屏蔽（WebView 自带菜单含“重新加载”等无关项）。 */
import { openContextMenu } from '@/ui';
import { editEntries } from './menu';
import { formatShortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import { canEdit, edit } from './editing';

const EDITABLE = 'input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable=true], .cm-content, .selectable';

export function installContextMenus() {
  // 冒泡阶段最后处理：各面板自己的菜单已经 preventDefault。
  window.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    const el = (e.target as Element).closest<HTMLElement>(EDITABLE);
    if (!el) return;
    if (el.matches('.selectable')) {
      const text = window.getSelection()?.toString();
      if (text) openContextMenu(e, [{ text: tr('Copy', '复制'), icon: 'copy', shortcut: formatShortcut('Mod+C'), run: () => edit('copy') }]);
      return;
    }
    if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus();
    openContextMenu(e, [
      ...editEntries(),
      '-',
      { text: tr('Select All', '全选'), shortcut: formatShortcut('Mod+A'), disabled: !canEdit('selectAll'), run: () => edit('selectAll') },
    ]);
  });
}
