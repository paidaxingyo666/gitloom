/**
 * 消息框补全：首行键入 fixu / squ / amen 时建议 `fixup! <最近提交>` 等（仅单仓库），
 * Ctrl+Space 补全改动的文件名。没有依赖 @codemirror/autocomplete，只实现所需的部分。
 */
import { Prec, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, showTooltip, type ViewUpdate } from '@codemirror/view';
import { rpc } from '@/api/client';
import { useChanges } from '@/state/changes';
import { useProject } from '@/state/project';
import { allChanges, nameOf } from './common';

const KINDS = ['fixup! ', 'squash! ', 'amend! '];
const MAX_ROWS = 10;

export interface Completion {
  from: number;
  to: number;
  options: string[];
}

/** 首行前缀补全。line 为首行光标前的文字。 */
export function autosquashOptions(line: string, subjects: readonly string[]): string[] {
  const kind = KINDS.find((k) => {
    const word = k.slice(0, -2);
    const min = word === 'squash' ? 3 : 4;
    return line.length >= min && (word.startsWith(line) || line.startsWith(k.slice(0, -1)));
  });
  if (!kind) return [];
  const rest = line.startsWith(kind) ? line.slice(kind.length).toLowerCase() : '';
  // 目标本身是 fixup! 提交时仍指向最初的提交。
  const plain = [...new Set(subjects.map((s) => s.replace(/^(?:(?:fixup|squash|amend)! )+/, '')))];
  return plain.filter((s) => s.toLowerCase().includes(rest) && kind + s !== line).map((s) => kind + s);
}

export function fileOptions(word: string, paths: readonly string[]): string[] {
  const w = word.toLowerCase();
  return [...new Set(paths.map(nameOf))].filter((n) => n.toLowerCase().startsWith(w) && n !== word).sort();
}

let subjects: { head: string; list: string[] } | null = null;
async function recentSubjects(): Promise<string[]> {
  const { repos, project } = useProject.getState();
  if (repos.length !== 1 || !project || !repos[0].head) return [];
  const { root, head } = repos[0];
  if (subjects?.head === head) return subjects.list;
  const view = await rpc('log.open', { project: project.id, filter: { branches: ['HEAD'], roots: [root], noMerges: true }, options: { sort: 'off', showLongEdges: false } });
  try {
    const rows = await rpc('log.rows', { viewId: view.viewId, version: view.version, from: 0, count: 20 });
    subjects = { head, list: rows.map((r) => r.subject) };
    return subjects.list;
  } finally {
    void rpc('log.close', { viewId: view.viewId }).catch(() => {});
  }
}

interface Shown extends Completion {
  index: number;
}
const show = StateEffect.define<Shown | null>();

const field = StateField.define<Shown | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(show)) return e.value;
    // 光标离开补全处即关闭；键入后由插件重新计算。
    if (!v) return null;
    if (tr.docChanged) return tr.isUserEvent('input.type') || tr.isUserEvent('delete') ? { ...v, to: tr.changes.mapPos(v.to, 1) } : null;
    return tr.selection ? null : v;
  },
  provide: (f) =>
    showTooltip.computeN([f], (s) => {
      const v = s.field(f);
      return v ? [{ pos: v.from, above: false, arrow: false, create: (view) => ({ dom: render(view, v) }) }] : [];
    }),
});

function render(view: EditorView, v: Shown) {
  const dom = document.createElement('ul');
  dom.className = 'cmt-complete';
  dom.setAttribute('role', 'listbox');
  const first = Math.max(0, Math.min(v.index - MAX_ROWS + 1, v.options.length - MAX_ROWS));
  v.options.slice(first, first + MAX_ROWS).forEach((text, i) => {
    const li = document.createElement('li');
    li.textContent = text;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(first + i === v.index));
    li.onmousedown = (e) => {
      e.preventDefault();
      accept(view, first + i);
    };
    dom.append(li);
  });
  return dom;
}

function accept(view: EditorView, index?: number): boolean {
  const v = view.state.field(field);
  if (!v) return false;
  const text = v.options[index ?? v.index];
  view.dispatch({ changes: { from: v.from, to: v.to, insert: text }, selection: { anchor: v.from + text.length }, effects: show.of(null), userEvent: 'input.complete' });
  return true;
}

const move = (dir: 1 | -1) => (view: EditorView) => {
  const v = view.state.field(field);
  if (!v) return false;
  view.dispatch({ effects: show.of({ ...v, index: (v.index + dir + v.options.length) % v.options.length }) });
  return true;
};

/** 首行前缀补全的位置与已输入文字。 */
function headline(s: EditorState): string | null {
  const { head, empty } = s.selection.main;
  const line = s.doc.line(1);
  return empty && head === line.to ? line.text : null;
}

const plugin = ViewPlugin.fromClass(
  class {
    private seq = 0;
    update(u: ViewUpdate) {
      if (!u.docChanged || !u.transactions.some((t) => t.isUserEvent('input.type') || t.isUserEvent('delete'))) return;
      const seq = ++this.seq;
      const { view } = u;
      const text = headline(u.state);
      if (text === null || !/^(fixu|squ|amen)/.test(text)) return void queueMicrotask(() => close(view));
      recentSubjects().then(
        (list) => {
          if (seq !== this.seq || headline(view.state) !== text) return;
          const options = autosquashOptions(text, list);
          view.dispatch({ effects: show.of(options.length ? { from: 0, to: text.length, options, index: 0 } : null) });
        },
        // 补全只是辅助，读取失败时不打扰输入。
        () => {},
      );
    }
    destroy() {
      this.seq = -1;
    }
  },
);

function close(view: EditorView): boolean {
  if (!view.state.field(field, false)) return false;
  view.dispatch({ effects: show.of(null) });
  return true;
}

function completeFile(view: EditorView): boolean {
  const { head } = view.state.selection.main;
  const line = view.state.doc.lineAt(head);
  const word = /[^\s"'`(),:;]*$/.exec(line.text.slice(0, head - line.from))![0];
  const options = fileOptions(word, allChanges(useChanges.getState().snapshot).map((c) => c.path));
  if (options.length) view.dispatch({ effects: show.of({ from: head - word.length, to: head, options, index: 0 }) });
  return true;
}

export const completion: Extension = [
  field,
  plugin,
  Prec.highest(
    keymap.of([
      { key: 'ArrowDown', run: move(1) },
      { key: 'ArrowUp', run: move(-1) },
      { key: 'Enter', run: (v) => accept(v) },
      { key: 'Tab', run: (v) => accept(v) },
      { key: 'Escape', run: close, stopPropagation: true },
      { key: 'Ctrl-Space', run: completeFile },
    ]),
  ),
  EditorView.domEventHandlers({ blur: (_e, view) => void close(view) }),
];
