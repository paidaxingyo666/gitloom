/** 对齐模式的占位块。块级挂件必须来自 StateField，不能来自 ViewPlugin。 */
import { type Extension, Facet, StateEffect, StateField, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { lineStart } from './lines';
import type { Spacer } from './types';

/** 当前行高（像素），由 CodeEditor 按字号写入。 */
export const lineHeightFacet = Facet.define<number, number>({ combine: (v) => v[0] ?? 22 });

export class SpacerWidget extends WidgetType {
  constructor(
    readonly px: number,
    readonly type: string | undefined,
  ) {
    super();
  }
  eq(o: SpacerWidget) {
    return o.px === this.px && o.type === this.type;
  }
  get estimatedHeight() {
    return this.px;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = this.type ? `ged-spacer ged-spacer--fill ged-c--${this.type}` : 'ged-spacer';
    el.style.height = `${this.px}px`;
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
}

export const setSpacers = StateEffect.define<readonly Spacer[]>();

function build(doc: Text, spacers: readonly Spacer[], lh: number): DecorationSet {
  return Decoration.set(
    spacers
      .filter((s) => (s.px ?? s.lines ?? 0) > 0)
      .map((s) => {
        const end = s.beforeLine >= doc.lines;
        const widget = new SpacerWidget(s.px ?? s.lines! * lh, s.type);
        return Decoration.widget({ widget, block: true, side: end ? 1 : -1 }).range(lineStart(doc, s.beforeLine));
      }),
    true,
  );
}

const spacerField = StateField.define<{ deco: DecorationSet; spacers: readonly Spacer[] }>({
  create: () => ({ deco: Decoration.none, spacers: [] }),
  update(v, tr) {
    const lh = tr.state.facet(lineHeightFacet);
    for (const e of tr.effects) if (e.is(setSpacers)) return { spacers: e.value, deco: build(tr.newDoc, e.value, lh) };
    if (!v.spacers.length) return v;
    if (lh !== tr.startState.facet(lineHeightFacet) && !tr.docChanged) return { spacers: v.spacers, deco: build(tr.newDoc, v.spacers, lh) };
    return tr.docChanged ? { ...v, deco: v.deco.map(tr.changes) } : v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

export const spacersExtension: Extension = spacerField;
