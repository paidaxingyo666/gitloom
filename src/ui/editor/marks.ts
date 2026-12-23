/**
 * 行背景与行内高亮。
 * 行背景画在选区之下的独立图层里，否则不透明底色会盖住选区；
 * 行内高亮必须跟随文字，因此仍用 mark，并在被选中的部分再套一层选区色。
 */
import { type ChangeDesc, type Extension, Facet, type Range, RangeSet, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration, type DecorationSet, EditorView, GutterMarker, RectangleMarker, ViewPlugin, type ViewUpdate, WidgetType, gutterLineClass, layer,
} from '@codemirror/view';
import { lineAt, lineBottom, lineEnd, lineStart, lineTop } from './lines';
import type { InlineMark, LineMark } from './types';

/** 随编辑移动的行区间。 */
export interface TrackedRange {
  from: number;
  to: number;
  empty: boolean;
  /** 空区间位于最后一行之后。 */
  atEnd: boolean;
}

export function trackRange(doc: EditorView['state']['doc'], [s, e]: readonly [number, number]): TrackedRange {
  if (s >= e) return { from: lineStart(doc, s), to: lineStart(doc, s), empty: true, atEnd: s >= doc.lines };
  return { from: lineStart(doc, s), to: lineEnd(doc, e - 1), empty: false, atEnd: false };
}

export function mapTracked<T extends TrackedRange>(r: T, changes: ChangeDesc): T {
  if (r.empty) {
    const p = changes.mapPos(r.from, 1);
    return { ...r, from: p, to: p };
  }
  const from = changes.mapPos(r.from, -1);
  return { ...r, from, to: Math.max(from, changes.mapPos(r.to, 1)) };
}

/** 区间在当前布局中的上下边界。 */
export function trackedY(view: EditorView, r: TrackedRange): { top: number; bottom: number } {
  const doc = view.state.doc;
  if (r.empty) {
    const line = r.atEnd ? doc.lines : lineAt(doc, r.from);
    const y = line === 0 ? lineTop(view, 0) + 1 : lineBottom(view, line - 1);
    return { top: y, bottom: y };
  }
  return { top: lineTop(view, lineAt(doc, r.from)), bottom: lineBottom(view, lineAt(doc, r.to)) };
}

interface TrackedMark extends TrackedRange {
  mark: LineMark;
}

/** main：调用方给出的标记；popup：行状态弹窗打开期间临时叠加的标记。 */
export type MarkSource = 'main' | 'popup';
export const setLineMarks = StateEffect.define<{ source: MarkSource; marks: readonly LineMark[] }>();
export const setInlineMarks = StateEffect.define<{ source: MarkSource; marks: readonly InlineMark[] }>();

class ClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
  eq(o: ClassMarker) {
    return o.elementClass === this.elementClass;
  }
}
const markerCache = new Map<string, ClassMarker>();
function classMarker(c: string) {
  let m = markerCache.get(c);
  if (!m) markerCache.set(c, (m = new ClassMarker(c)));
  return m;
}

function gutterClasses(doc: EditorView['state']['doc'], marks: readonly LineMark[]): RangeSet<GutterMarker> {
  const byLine = new Map<number, string[]>();
  const add = (line: number, cls: string) => {
    const l = byLine.get(line);
    if (l) l.push(cls);
    else byLine.set(line, [cls]);
  };
  for (const m of marks) {
    const [s, e] = m.range;
    const edge = m.border === 'dotted' ? 'dotted' : 'solid';
    if (s >= e) {
      const at = Math.min(s, doc.lines);
      add(at === 0 ? 0 : at - 1, `ged-gl ged-gl--${at === 0 ? 'top' : 'bottom'} ged-c--${m.type} ged-gl--${edge}`);
      continue;
    }
    if (m.separatorBefore) add(s, 'ged-g-sep');
    const fill = m.gutter ?? 'full';
    const last = Math.min(e, doc.lines) - 1;
    for (let l = s; l <= last; l++) {
      if (fill !== 'none') add(l, `ged-g ged-c--${m.type} ged-f--${fill}`);
      if (m.border && l === s) add(l, `ged-gb-top ged-c--${m.type} ged-gl--${edge}`);
      if (m.border && l === last) add(l, `ged-gb-bottom ged-c--${m.type} ged-gl--${edge}`);
    }
  }
  const b = new RangeSetBuilder<GutterMarker>();
  for (const line of [...byLine.keys()].sort((a, c) => a - c)) {
    const pos = lineStart(doc, line);
    b.add(pos, pos, classMarker(byLine.get(line)!.join(' ')));
  }
  return b.finish();
}

interface LineMarksState {
  main: readonly TrackedMark[];
  popup: readonly TrackedMark[];
  gutter: RangeSet<GutterMarker>;
}

const lineMarksField = StateField.define<LineMarksState>({
  create: () => ({ main: [], popup: [], gutter: RangeSet.empty }),
  update(v, tr) {
    let next = v;
    if (tr.docChanged && (v.main.length || v.popup.length)) {
      const map = (l: readonly TrackedMark[]) => l.map((m) => mapTracked(m, tr.changes));
      next = { main: map(v.main), popup: map(v.popup), gutter: v.gutter.map(tr.changes) };
    }
    for (const e of tr.effects) {
      if (!e.is(setLineMarks)) continue;
      const { source, marks } = e.value;
      const tracked = marks.map((mark) => ({ mark, ...trackRange(tr.newDoc, mark.range) }));
      next = source === 'main' ? { ...next, main: tracked, gutter: gutterClasses(tr.newDoc, marks) } : { ...next, popup: tracked };
    }
    return next;
  },
  provide: (f) => gutterLineClass.from(f, (v) => v.gutter),
});

/** 光标行背景。差异编辑器不显示光标行。 */
export const showCaretRow = Facet.define<boolean, boolean>({ combine: (v) => v[0] ?? true });

const markLayer = layer({
  above: false,
  class: 'ged-mark-layer',
  update: (u) =>
    u.docChanged || u.viewportChanged || u.startState.field(lineMarksField) !== u.state.field(lineMarksField) || u.selectionSet || u.startState.facet(showCaretRow) !== u.state.facet(showCaretRow),
  markers(view) {
    const out: RectangleMarker[] = [];
    const left = view.contentDOM.offsetLeft;
    const width = view.contentDOM.offsetWidth;
    const rect = (cls: string, top: number, height: number) => out.push(new RectangleMarker(cls, left, top, width, height));
    const { from, to } = view.viewport;
    if (view.state.facet(showCaretRow)) {
      const l = lineAt(view.state.doc, view.state.selection.main.head);
      const p = lineStart(view.state.doc, l);
      if (p >= from && p <= to) rect('ged-caret-row', lineTop(view, l), lineBottom(view, l) - lineTop(view, l));
    }
    const drawMarks = (marks: readonly TrackedMark[]) => {
      // 按位置有序：二分跳到视口附近。
      let i = 0;
      let hi = marks.length;
      while (i < hi) {
        const mid = (i + hi) >> 1;
        if (marks[mid].to < from - 1) i = mid + 1;
        else hi = mid;
      }
      for (; i < marks.length && marks[i].from <= to + 1; i++) {
        const { mark } = marks[i];
        const { top, bottom } = trackedY(view, marks[i]);
        const line = `ged-c--${mark.type} ged-gl--${mark.border === 'dotted' ? 'dotted' : 'solid'}`;
        if (marks[i].empty) {
          rect(`ged-l-line ${line}`, top - 1, 2);
          continue;
        }
        const fill = mark.editor ?? 'full';
        if (fill !== 'none') rect(`ged-l-bg ged-c--${mark.type} ged-f--${fill}`, top, bottom - top);
        if (mark.border) {
          rect(`ged-l-edge ${line}`, top, 1);
          rect(`ged-l-edge ${line}`, bottom - 1, 1);
        }
        if (mark.separatorBefore) rect('ged-l-edge ged-c--modified ged-gl--solid', top, 1);
      }
    };
    const f = view.state.field(lineMarksField);
    drawMarks(f.main);
    drawMarks(f.popup);
    return out;
  },
});

class EmptyInline extends WidgetType {
  constructor(readonly type: string) {
    super();
  }
  eq(o: EmptyInline) {
    return o.type === this.type;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = `ged-inline-empty ged-c--${this.type}`;
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

const inlineDeco: Record<string, Decoration> = {};
const emptyDeco: Record<string, Decoration> = {};
for (const t of ['added', 'deleted', 'modified', 'conflict']) {
  inlineDeco[t] = Decoration.mark({ class: `ged-inline ged-c--${t}` });
  emptyDeco[t] = Decoration.widget({ widget: new EmptyInline(t), side: -1 });
}

const inlineField = (source: MarkSource) =>
  StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(v, tr) {
      for (const e of tr.effects) {
        if (!e.is(setInlineMarks) || e.value.source !== source) continue;
        const len = tr.newDoc.length;
        const list: Range<Decoration>[] = [];
        for (const m of e.value.marks) {
          // 标记与文档可能差一拍：行号越界算出的偏移不能让整个编辑器崩溃。
          if (!(m.from >= 0 && m.to >= m.from)) continue;
          const from = Math.min(m.from, len);
          const to = Math.min(m.to, len);
          list.push(from >= to ? emptyDeco[m.type].range(from) : inlineDeco[m.type].range(from, to));
        }
        return Decoration.set(list, true);
      }
      return tr.docChanged ? v.map(tr.changes) : v;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
const inlineFields = [inlineField('main'), inlineField('popup')];

const selectedMark = Decoration.mark({ class: 'ged-inline-selected' });

const selectedInline = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged || u.viewportChanged || inlineFields.some((f) => u.startState.field(f) !== u.state.field(f))) this.decorations = this.build(u.view);
    }
    build(view: EditorView): DecorationSet {
      const sets = inlineFields.map((f) => view.state.field(f)).filter((x) => x.size);
      if (!sets.length || view.state.selection.ranges.every((r) => r.empty)) return Decoration.none;
      const list: Range<Decoration>[] = [];
      for (const vis of view.visibleRanges)
        for (const r of view.state.selection.ranges) {
          const from = Math.max(r.from, vis.from);
          const to = Math.min(r.to, vis.to);
          if (from >= to) continue;
          for (const set of sets)
            set.between(from, to, (a, b) => {
              const s = Math.max(a, from);
              const e = Math.min(b, to);
              if (s < e) list.push(selectedMark.range(s, e));
            });
        }
      return Decoration.set(list, true);
    }
  },
  { decorations: (p) => p.decorations },
);

/** 顺序决定层级：mark 图层必须排在 drawSelection 之后。 */
export const marksExtension: Extension = [lineMarksField, inlineFields, selectedInline, markLayer];

/** 选区覆盖到的行（含两端）；仅到达行首的末行不算。 */
export function selectedLines(state: EditorView['state']): [number, number][] {
  return state.selection.ranges.map((r) => {
    const a = lineAt(state.doc, r.from);
    let b = lineAt(state.doc, r.to);
    if (b > a && r.to === lineStart(state.doc, b)) b--;
    return [a, b + 1];
  });
}
