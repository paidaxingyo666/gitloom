/** “转到行:列”弹窗，输入格式同 IDEA：`行` 或 `行:列`，均从 1 起。 */
import { EditorView } from '@codemirror/view';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { h } from './dom';
import { revealLine } from './folding';
import { clamp, lineAt } from './lines';

export function parseLineColumn(text: string): { line: number; column: number } | null {
  const m = /^\s*(\d+)?\s*(?:[:,]\s*(\d+)?)?\s*$/.exec(text);
  if (!m || (!m[1] && !m[2])) return null;
  return { line: m[1] ? Math.max(1, +m[1]) : 0, column: m[2] ? Math.max(1, +m[2]) : 1 };
}

export function openGotoLine(view: EditorView): boolean {
  view.dom.querySelector('.ged-goto')?.remove();
  const doc = view.state.doc;
  const head = view.state.selection.main.head;
  const cur = lineAt(doc, head);
  const input = h('input', { class: 'ged-input', type: 'text', id: 'ged-goto-input', value: `${cur + 1}:${head - doc.line(cur + 1).from + 1}`, autocomplete: 'off' });
  const ok = h('button', { type: 'submit', class: 'ged-btn ged-btn--primary' }, tr('OK', '确定'));
  const cancel = h('button', { type: 'button', class: 'ged-btn' }, tr('Cancel', '取消'));
  const title = tr('Go to Line:Column', '转到行:列');
  const form = h(
    'form',
    { class: 'ged-goto', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'ged-goto-title' }, title),
    h('div', { class: 'ged-goto-row' }, h('label', { for: 'ged-goto-input' }, tr('[Line] [:column]:', '[行] [:列]：')), input),
    h('div', { class: 'ged-goto-buttons' }, ...(isMac ? [cancel, ok] : [ok, cancel])),
  );
  // 移除带焦点的节点会同步触发 focusout，需避免重入。
  let closed = false;
  const remove = () => {
    if (closed) return;
    closed = true;
    form.remove();
  };
  const close = () => {
    remove();
    view.focus();
  };
  cancel.onclick = close;
  form.onsubmit = (e) => {
    e.preventDefault();
    const p = parseLineColumn(input.value);
    if (!p) return input.select();
    const line = clamp((p.line || cur + 1) - 1, 0, view.state.doc.lines - 1);
    revealLine(view, line);
    const l = view.state.doc.line(line + 1);
    const pos = Math.min(l.from + p.column - 1, l.to);
    remove();
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    view.focus();
  };
  form.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      const items: HTMLElement[] = [...form.querySelectorAll<HTMLElement>('input,button')];
      const i = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    }
  });
  form.addEventListener('focusout', (e) => {
    if (!form.contains(e.relatedTarget as Node | null) && document.hasFocus()) remove();
  });
  view.dom.append(form);
  input.focus();
  input.select();
  return true;
}
