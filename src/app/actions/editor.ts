/** 作用于焦点所在编辑器的动作。 */
import { EditorView } from '@codemirror/view';
import type { Action, Shortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import { canReformat, hasFolds, reformat, setAllFolds } from '@/ui/editor';

// findFromDOM 会向下查找，直接传入 body 会得到页面上的第一个编辑器。
const focused = () => {
  const el = document.activeElement?.closest<HTMLElement>('.cm-editor');
  return el ? EditorView.findFromDOM(el) : null;
};

const act = (id: string, context: string, text: () => string, icon: string | undefined, shortcut: Shortcut, enabled: (v: EditorView) => boolean, run: (v: EditorView) => void): Action => ({
  id, context, text, icon, shortcut,
  isEnabled: () => {
    const v = focused();
    return !!v && enabled(v);
  },
  run: () => {
    const v = focused();
    if (v) run(v);
  },
});

export const editorActions = (): Action[] => [
  act('editor.expandAll', 'editor', () => tr('Expand All', '全部展开'), 'expandAll', { mac: 'Mod+Shift+Equal', win: 'Ctrl+Shift+Equal' }, hasFolds, (v) => setAllFolds(v, true)),
  act('editor.collapseAll', 'editor', () => tr('Collapse All', '全部折叠'), 'collapseAll', { mac: 'Mod+Shift+Minus', win: 'Ctrl+Shift+Minus' }, hasFolds, (v) => setAllFolds(v, false)),
  act('commitMessage.reformat', 'commitMessage', () => tr('Reformat Commit Message', '重新格式化提交消息'), undefined, { mac: 'Mod+Alt+L', win: 'Ctrl+Alt+L' }, canReformat, reformat),
];
