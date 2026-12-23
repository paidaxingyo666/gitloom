/** 把 FoldModel 渲染到某一侧编辑器：收起的块显示为一行波浪线。 */
import { type Extension, Facet, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, GutterMarker, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { tr } from '@/i18n';
import type { FoldModel } from './foldModel';
import { lineAt, lineEnd, lineStart } from './lines';
import { lineHeightFacet } from './spacers';

const waveTitle = (n: number) => tr(`${n} unchanged lines. Click to expand`, `${n} 行未更改，单击展开`);

export class FoldWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly lines: number,
    readonly height: number,
  ) {
    super();
  }
  eq(o: FoldWidget) {
    return o.id === this.id && o.lines === this.lines && o.height === this.height;
  }
  get estimatedHeight() {
    return this.height;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'ged-fold';
    el.dataset.fold = this.id;
    el.title = waveTitle(this.lines);
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', el.title);
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

export class FoldGutterMarker extends GutterMarker {
  constructor(readonly id: string) {
    super();
  }
  elementClass = 'ged-fold-gutter';
  eq(o: FoldGutterMarker) {
    return o.id === this.id;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'ged-fold';
    el.dataset.fold = this.id;
    return el;
  }
}

const setFolds = StateEffect.define<{ id: string; start: number; end: number }[]>();

const foldField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, t) {
    for (const e of t.effects) {
      if (!e.is(setFolds)) continue;
      const doc = t.newDoc;
      const list: Range<Decoration>[] = [];
      for (const f of e.value) {
        const end = Math.min(f.end, doc.lines);
        if (end - f.start < 2) continue;
        const widget = new FoldWidget(f.id, end - f.start, t.state.facet(lineHeightFacet));
        list.push(Decoration.replace({ widget, block: true }).range(lineStart(doc, f.start), lineEnd(doc, end - 1)));
      }
      return Decoration.set(list, true);
    }
    return t.docChanged ? v.map(t.changes) : v;
  },
  provide: (f) => [EditorView.decorations.from(f), EditorView.atomicRanges.of((view) => view.state.field(f))],
});

/** 当前收起的折叠块在文档中的行区间（已随编辑移动）。 */
export function collapsedFolds(view: EditorView): { id: string; start: number; end: number }[] {
  const set = view.state.field(foldField, false);
  const out: { id: string; start: number; end: number }[] = [];
  if (!set) return out;
  for (const it = set.iter(); it.value; it.next()) {
    out.push({ id: (it.value.spec.widget as FoldWidget).id, start: lineAt(view.state.doc, it.from), end: lineAt(view.state.doc, it.to) + 1 });
  }
  return out;
}

/** 覆盖 [from, to] 的折叠；光标恰在折叠边缘时不算。 */
function foldAt(state: EditorView['state'], from: number, to: number): string | null {
  const hits: string[] = [];
  state.field(foldField).between(from, to, (a, b, d) => {
    if (from === to ? from > a && from < b : from < b && to > a) hits.push((d.spec.widget as FoldWidget).id);
  });
  return hits[0] ?? null;
}

interface FoldSide {
  model: FoldModel;
  side: number;
}
const foldSide = Facet.define<FoldSide, FoldSide | null>({ combine: (v) => v[0] ?? null });

/** 展开挡住某行的折叠块，跳转前调用。 */
export function revealLine(view: EditorView, line: number) {
  const s = view.state.facet(foldSide);
  if (!s) return;
  for (let i = 0; i < 4; i++) {
    const f = collapsedFolds(view).find((x) => x.start <= line && line < x.end);
    if (!f) return;
    s.model.expand(f.id);
  }
}

export const hasFolds = (view: EditorView) => !!view.state.facet(foldSide)?.model.groups.length;

/** 有选区时只作用于选区涉及的折叠块。 */
export function setAllFolds(view: EditorView, expanded: boolean) {
  const s = view.state.facet(foldSide);
  if (!s) return;
  const { doc, selection } = view.state;
  const { from, to, empty } = selection.main;
  s.model.setAll(expanded, empty ? undefined : { side: s.side, lines: [lineAt(doc, from), lineAt(doc, to) + 1] });
}

const foldIdOf = (e: Event) => (e.target as HTMLElement).closest?.<HTMLElement>('[data-fold]')?.dataset.fold ?? null;

export function foldingExtension(model: FoldModel, side: number): Extension {
  return [
    foldField,
    foldSide.of({ model, side }),
    ViewPlugin.fromClass(
      class {
        off: () => void;
        alive = true;
        revealing = false;
        constructor(readonly view: EditorView) {
          this.off = model.subscribe((what) => (what === 'folds' ? this.push() : this.paintHover()));
          // 装订线不在 contentDOM 内，事件统一在滚动容器上捕获。
          const d = view.scrollDOM;
          d.addEventListener('mousemove', this.onMove);
          d.addEventListener('mouseleave', this.onLeave);
          d.addEventListener('mousedown', this.onDown, true);
          queueMicrotask(() => this.push());
        }
        onMove = (e: MouseEvent) => model.setHovered(foldIdOf(e));
        onLeave = () => model.setHovered(null);
        onDown = (e: MouseEvent) => {
          const id = foldIdOf(e);
          if (!id || e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          model.expand(id);
        };
        push() {
          if (!this.alive) return;
          const { view } = this;
          const doc = view.state.doc;
          const folds = model
            .visible()
            .flatMap((b) => (b.ranges[side] ? [{ id: b.id, start: b.ranges[side]![0], end: b.ranges[side]![1] }] : []))
            .filter((f) => f.start < doc.lines);
          // 光标落在被收起的区域时移到折叠起点，否则它会不可见。
          const head = view.state.selection.main.head;
          const over = !this.revealing && folds.find((f) => lineStart(doc, f.start) < head && head <= lineEnd(doc, f.end - 1));
          view.dispatch({ effects: setFolds.of(folds), selection: over ? { anchor: lineStart(doc, over.start) } : undefined });
          this.paintHover();
        }
        /** 逐级展开挡住光标的块，期间不移动光标。 */
        reveal() {
          this.revealing = true;
          const { doc, selection } = this.view.state;
          revealLine(this.view, lineAt(doc, selection.main.head));
          this.revealing = false;
        }
        paintHover() {
          this.view.dom.querySelectorAll<HTMLElement>('[data-fold]').forEach((el) => el.classList.toggle('ged-fold--hover', el.dataset.fold === model.hovered));
        }
        update(u: ViewUpdate) {
          if (u.selectionSet) {
            const { from, to } = u.state.selection.main;
            const f = foldAt(u.state, from, to);
            // 查找命中或跳转进入折叠区时自动展开；全选等大范围选择不展开。
            if (f && (from === to || lineAt(u.state.doc, from) === lineAt(u.state.doc, to))) queueMicrotask(() => this.alive && this.reveal());
          }
          if (model.hovered && (u.viewportChanged || u.geometryChanged)) queueMicrotask(() => this.alive && this.paintHover());
        }
        destroy() {
          this.alive = false;
          this.off();
          const d = this.view.scrollDOM;
          d.removeEventListener('mousemove', this.onMove);
          d.removeEventListener('mouseleave', this.onLeave);
          d.removeEventListener('mousedown', this.onDown, true);
        }
      },
    ),
  ];
}
