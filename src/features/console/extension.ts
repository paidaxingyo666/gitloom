/** 控制台编辑器扩展：按行类型着色，折叠 `-c` 参数。 */
import { RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import type { EditorState, Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { tr } from '@/i18n';
import { configRange } from './format';

const COMMAND = /^\d\d:\d\d:\d\d\.\d{3}: \[/;

/** 从第几行起是 stderr：随文本一起维护，长度等于行数。 */
export const setKinds = StateEffect.define<Uint8Array>();
export const kindsField = StateField.define<Uint8Array>({
  create: () => new Uint8Array(),
  update: (v, t) => t.effects.reduce((acc, e) => (e.is(setKinds) ? e.value : acc), v),
});

const toggleFold = StateEffect.define<number>();
/** 用户展开过的折叠，记录区段起点。 */
const expandedField = StateField.define<Set<number>>({
  create: () => new Set(),
  update(set, t) {
    let s = set;
    if (t.docChanged && s.size) s = new Set([...s].map((p) => t.changes.mapPos(p, 1)));
    for (const e of t.effects) if (e.is(toggleFold)) s = new Set([...s, e.value]);
    return s;
  },
});

class FoldWidget extends WidgetType {
  constructor(readonly pos: number, readonly full: string) {
    super();
  }
  eq(o: FoldWidget) {
    return o.pos === this.pos && o.full === this.full;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span');
    el.className = 'console-fold';
    el.textContent = '-c ...';
    el.title = `${tr('Click to expand', '点击展开')}\n${this.full}`;
    el.onmousedown = (e) => {
      e.preventDefault();
      view.dispatch({ effects: toggleFold.of(this.pos) });
    };
    return el;
  }
  ignoreEvent = () => true;
}

const LINE = [null, Decoration.line({ class: 'console-command' }), Decoration.line({ class: 'console-stderr' })];

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const kinds = view.state.field(kindsField);
  const expanded = view.state.field(expandedField);
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      const deco = LINE[kinds[line.number - 1] ?? 0];
      if (deco) b.add(line.from, line.from, deco);
      const fold = kinds[line.number - 1] === 1 && COMMAND.test(line.text) ? configRange(line.text) : null;
      if (fold && !expanded.has(line.from + fold[0])) {
        b.add(line.from + fold[0], line.from + fold[1], Decoration.replace({ widget: new FoldWidget(line.from + fold[0], line.text.slice(...fold)) }));
      }
      pos = line.to + 1;
    }
  }
  return b.finish();
}

const changed = (a: EditorState, b: EditorState) => a.field(kindsField) !== b.field(kindsField) || a.field(expandedField) !== b.field(expandedField);

export const consoleExtension: Extension = [
  kindsField,
  expandedField,
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || changed(u.startState, u.state)) this.decorations = build(u.view);
      }
    },
    { decorations: (v) => v.decorations },
  ),
];
