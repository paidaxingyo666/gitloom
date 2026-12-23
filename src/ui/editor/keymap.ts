/** 编辑器按键，默认键位取自 IDEA 的 $default 与 macOS 方案；与 Git 动作冲突的键（如 Mod+D）不占用。 */
import {
  cursorMatchingBracket, deleteLine, indentLess, indentMore, insertNewlineAndIndent, moveLineDown, moveLineUp,
  redo, selectParentSyntax, simplifySelection, standardKeymap, toggleBlockComment, toggleLineComment, undo,
} from '@codemirror/commands';
import { closeSearchPanel, findNext, findPrevious, selectNextOccurrence } from '@codemirror/search';
import { indentUnit } from '@codemirror/language';
import { EditorSelection } from '@codemirror/state';
import type { EditorView, KeyBinding } from '@codemirror/view';
import { openGotoLine } from './gotoLine';
import { openFind, openReplace } from './search';

const editable = (run: (v: EditorView) => boolean) => (v: EditorView) => !v.state.readOnly && run(v);
const both = 'editor search-panel';

/** 有选区时整行缩进，否则补到下一个制表位。 */
function tab(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.some((r) => !r.empty)) return indentMore(view);
  const unit = state.facet(indentUnit);
  view.dispatch(
    state.update(
      state.changeByRange((r) => {
        const col = r.head - state.doc.lineAt(r.head).from;
        const insert = unit === '\t' ? '\t' : ' '.repeat(unit.length - (col % unit.length));
        return { changes: { from: r.head, insert }, range: EditorSelection.cursor(r.head + insert.length) };
      }),
      { scrollIntoView: true, userEvent: 'input.indent' },
    ),
  );
  return true;
}

/** 撤销、重做的另一组键，提交消息框同样适用。 */
export const undoKeymap: readonly KeyBinding[] = [
  { win: 'Alt-Backspace', linux: 'Alt-Backspace', run: undo, shift: redo, preventDefault: true },
  { mac: 'Alt-Shift-Backspace', run: redo, preventDefault: true },
];

export const editorKeymap: readonly KeyBinding[] = [
  { key: 'Mod-f', run: openFind, scope: both, preventDefault: true },
  { win: 'Alt-F3', linux: 'Alt-F3', run: openFind, scope: both },
  { key: 'Mod-r', run: openReplace, scope: both, preventDefault: true },
  { mac: 'Mod-g', win: 'F3', linux: 'F3', run: findNext, shift: findPrevious, scope: both, preventDefault: true },
  { win: 'Ctrl-l', linux: 'Ctrl-l', run: findNext, shift: findPrevious, scope: both, preventDefault: true },
  { key: 'Escape', run: (v) => closeSearchPanel(v) || simplifySelection(v), scope: both },
  { mac: 'Mod-l', win: 'Ctrl-g', linux: 'Ctrl-g', run: openGotoLine, preventDefault: true },
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
  ...undoKeymap,
  { mac: 'Mod-Backspace', win: 'Ctrl-y', linux: 'Ctrl-y', run: editable(deleteLine), preventDefault: true },
  { key: 'Alt-Shift-ArrowUp', run: editable(moveLineUp) },
  { key: 'Alt-Shift-ArrowDown', run: editable(moveLineDown) },
  { key: 'Mod-/', run: editable(toggleLineComment) },
  { mac: 'Mod-Alt-/', win: 'Ctrl-Shift-/', linux: 'Ctrl-Shift-/', run: editable(toggleBlockComment) },
  { mac: 'Ctrl-g', win: 'Alt-j', linux: 'Alt-j', run: selectNextOccurrence, preventDefault: true },
  { mac: 'Alt-ArrowUp', win: 'Ctrl-w', linux: 'Ctrl-w', run: selectParentSyntax, preventDefault: true },
  { mac: 'Ctrl-m', win: 'Ctrl-Shift-m', linux: 'Ctrl-Shift-m', run: cursorMatchingBracket },
  { key: 'Enter', run: editable(insertNewlineAndIndent) },
  // 只读时放行 Tab，让焦点可以离开编辑器。
  { key: 'Tab', run: editable(tab), shift: editable(indentLess) },
  ...standardKeymap.filter((b) => b.key !== 'Enter'),
];
