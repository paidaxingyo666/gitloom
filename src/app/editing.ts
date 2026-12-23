/** 主菜单与输入框右键菜单共用的编辑命令：作用于当前焦点处的输入框或编辑器。 */
import { redo, selectAll, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { isTauri } from '@/api/client';
import { isMac } from '@/platform';

export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'delete' | 'find' | 'selectAll';

type TextControl = HTMLInputElement | HTMLTextAreaElement;

const focused = () => document.activeElement as HTMLElement | null;
const editor = () => {
  const el = focused()?.closest<HTMLElement>('.cm-editor');
  return el ? EditorView.findFromDOM(el) : null;
};
const control = (): TextControl | null => {
  const el = focused();
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(checkbox|radio|button|range|color|file)$/.test(el.type)) ? el : null;
};

export async function writeClipboard(text: string) {
  if (isTauri) await (await import('@tauri-apps/plugin-clipboard-manager')).writeText(text);
  else await navigator.clipboard.writeText(text);
}

export async function readClipboard(): Promise<string> {
  try {
    return isTauri ? await (await import('@tauri-apps/plugin-clipboard-manager')).readText() : await navigator.clipboard.readText();
  } catch {
    // 剪贴板为空或不是文本。
    return '';
  }
}

function selectedText(): string {
  const cm = editor();
  if (cm) return cm.state.selection.ranges.filter((r) => !r.empty).map((r) => cm.state.sliceDoc(r.from, r.to)).join('\n');
  const c = control();
  // 密码框内容不允许复制。
  if (c) return c.type === 'password' ? '' : c.value.slice(c.selectionStart ?? 0, c.selectionEnd ?? 0);
  return window.getSelection()?.toString() ?? '';
}

export const isEditable = () => {
  const cm = editor();
  if (cm) return !cm.state.readOnly;
  const c = control();
  return !!c && !c.readOnly && !c.disabled;
};

/** 命令现在是否有意义，用于菜单置灰。 */
export function canEdit(cmd: EditCommand): boolean {
  switch (cmd) {
    case 'copy': return !!selectedText() || !!focused()?.closest('[role=tree], [role=grid], [role=listbox]');
    case 'cut': case 'delete': return isEditable() && !!selectedText();
    case 'selectAll': return !!editor() || !!control() || !!focused()?.closest('[role=tree], [role=grid], [role=listbox]');
    case 'find': return !!focused()?.closest('[data-tool-window], [data-editor-area]');
    default: return isEditable();
  }
}

/** 列表、树自己处理这些组合键；菜单触发时补发一次按键。 */
function forwardKey(key: string) {
  focused()?.dispatchEvent(new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
}

function replaceSelection(text: string) {
  const cm = editor();
  if (cm) cm.dispatch(cm.state.replaceSelection(text), { userEvent: 'input.paste', scrollIntoView: true });
  // execCommand 是唯一能进入浏览器撤销栈并触发 input 事件的方式。
  else if (text) document.execCommand('insertText', false, text);
  else document.execCommand('delete');
}

export async function edit(cmd: EditCommand): Promise<void> {
  if (!canEdit(cmd)) return;
  const cm = editor();
  switch (cmd) {
    case 'undo': return void (cm ? undo(cm) : document.execCommand('undo'));
    case 'redo': return void (cm ? redo(cm) : document.execCommand('redo'));
    case 'selectAll':
      if (cm) return void selectAll(cm);
      return control() ? control()!.select() : forwardKey('a');
    // 各面板对查找的处理不同（编辑器查找条、日志过滤框、树的快速搜索）。
    case 'find': return forwardKey('f');
    case 'delete': return replaceSelection('');
    case 'copy': {
      const text = selectedText();
      return text ? writeClipboard(text) : forwardKey('c');
    }
    case 'cut': {
      await writeClipboard(selectedText());
      return replaceSelection('');
    }
    case 'paste': {
      const text = await readClipboard();
      if (text) replaceSelection(control() instanceof HTMLInputElement ? text.replace(/[\r\n]+/g, ' ') : text);
    }
  }
}
