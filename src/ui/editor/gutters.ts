/** 装订线：行号列（可多列、可留空）与自定义槽位。镜像时整体移到右侧并反转顺序，使行号始终贴着分隔条。 */
import { type Extension, StateEffect, StateField } from '@codemirror/state';
import { type BlockInfo, EditorView, GutterMarker, ViewPlugin, type ViewUpdate, gutter, gutters, highlightActiveLineGutter } from '@codemirror/view';
import { isMac } from '@/platform';
import { FoldGutterMarker, FoldWidget } from './folding';
import { iconElement } from './iconDom';
import { lineAt, lineEnd, lineStart } from './lines';
import { SpacerWidget } from './spacers';
import { WAVE_STEP } from './waveStep';
import type { GutterCell, GutterSlot, LineNumberColumn } from './types';

export interface GutterState {
  slots: readonly GutterSlot[];
  numbers: readonly LineNumberColumn[];
}

export const setGutterState = StateEffect.define<GutterState>();
const setHover = StateEffect.define<{ slot: string; line: number } | null>();

export const gutterField = StateField.define<GutterState>({
  create: () => ({ slots: [], numbers: [] }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setGutterState)) return e.value;
    return v;
  },
});

const hoverField = StateField.define<{ slot: string; line: number } | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setHover)) return e.value;
    return tr.docChanged ? null : v;
  },
});

class CellMarker extends GutterMarker {
  constructor(readonly cell: GutterCell) {
    super();
  }
  eq(o: CellMarker) {
    return o.cell.key === this.cell.key;
  }
  toDOM() {
    const c = this.cell;
    const el = document.createElement('div');
    el.className = c.className ? `ged-cell ${c.className}` : 'ged-cell';
    if (c.title) el.title = c.title;
    if (c.style) Object.assign(el.style, c.style);
    if (c.role) {
      el.setAttribute('role', c.role);
      if (c.title) el.setAttribute('aria-label', c.title);
      if (c.checked !== undefined) el.setAttribute('aria-checked', String(c.checked));
      el.classList.add('ged-cell--active');
    }
    if (c.icon) el.append(iconElement(c.icon));
    if (c.text !== undefined) {
      const t = document.createElement('span');
      t.className = 'ged-cell-text';
      t.textContent = c.text;
      el.append(t);
    }
    for (const p of c.parts ?? []) {
      const t = document.createElement('span');
      t.className = 'ged-cell-part';
      t.style.width = `${p.width}px`;
      if (p.align) t.style.textAlign = p.align;
      t.textContent = p.text;
      el.append(t);
    }
    for (const a of c.actions ?? []) {
      const b = document.createElement('span');
      b.className = 'ged-cell-action';
      b.dataset.action = a.id;
      b.title = a.title;
      b.setAttribute('role', 'button');
      b.setAttribute('aria-label', a.title);
      b.append(iconElement(a.icon));
      el.append(b);
    }
    return el;
  }
}

class NumberMarker extends GutterMarker {
  constructor(readonly text: string) {
    super();
  }
  eq(o: NumberMarker) {
    return o.text === this.text;
  }
  toDOM() {
    return document.createTextNode(this.text);
  }
}

class SizerMarker extends GutterMarker {
  constructor(
    readonly text: string,
    readonly width: number | undefined,
  ) {
    super();
  }
  eq(o: SizerMarker) {
    return o.text === this.text && o.width === this.width;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'ged-cell';
    if (this.width !== undefined) el.style.width = `${this.width}px`;
    el.textContent = this.text;
    return el;
  }
}

class SpacerMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
  eq(o: SpacerMarker) {
    return o.elementClass === this.elementClass;
  }
}

function widgetMarker(_v: EditorView, w: unknown): GutterMarker | null {
  if (w instanceof FoldWidget) return new FoldGutterMarker(w.id);
  if (w instanceof SpacerWidget && w.type) return new SpacerMarker(`ged-spacer--fill ged-c--${w.type}`);
  return null;
}

/** 最近一次按下的键；macOS 的 Ctrl+单击会变成 contextmenu，需据此还原成单击。 */
let lastDown = { button: 0, ctrl: false };

function slotColumn(id: string, side: 'before' | 'after', className: string): Extension {
  const slotOf = (view: EditorView) => view.state.field(gutterField).slots.find((s) => s.id === id);
  const lineOf = (view: EditorView, b: BlockInfo) => lineAt(view.state.doc, b.from);
  const actionOf = (e: Event) => (e.target as HTMLElement).closest?.<HTMLElement>('[data-action]')?.dataset.action;
  const click = (view: EditorView, b: BlockInfo, event: MouseEvent) => {
    const s = slotOf(view);
    if (!s?.onClick) return false;
    s.onClick({ line: lineOf(view, b), event, view, action: actionOf(event) });
    return true;
  };
  return gutter({
    class: `ged-slot ${className}`,
    side,
    lineMarker(view, b) {
      const s = slotOf(view);
      if (!s) return null;
      const line = lineOf(view, b);
      const h = view.state.field(hoverField);
      const cell = s.cell(line, { hovered: h?.slot === id && h.line === line, view });
      return cell && new CellMarker(cell);
    },
    widgetMarker,
    lineMarkerChange(u) {
      if (u.startState.field(gutterField) !== u.state.field(gutterField)) return true;
      const a = u.startState.field(hoverField);
      const b = u.state.field(hoverField);
      return a !== b && (a?.slot === id || b?.slot === id) && !!slotOf(u.view)?.usesHover;
    },
    initialSpacer(view) {
      const s = slotOf(view);
      return new SizerMarker(s?.widest ?? '', s?.width);
    },
    updateSpacer(sp, u) {
      const s = slotOf(u.view);
      const next = new SizerMarker(s?.widest ?? '', s?.width);
      return next.eq(sp as SizerMarker) ? sp : next;
    },
    domEventHandlers: {
      mousedown(_v, _b, e) {
        const m = e as MouseEvent;
        lastDown = { button: m.button, ctrl: m.ctrlKey };
        return true;
      },
      click: (view, b, e) => click(view, b, e as MouseEvent),
      contextmenu(view, b, e) {
        if (isMac && lastDown.ctrl && lastDown.button === 0 && slotOf(view)?.onClick) return click(view, b, e as MouseEvent);
        const s = slotOf(view);
        if (!s?.onContextMenu) return false;
        s.onContextMenu({ line: lineOf(view, b), event: e as MouseEvent, view, action: actionOf(e) });
        return true;
      },
      mousemove(view, b, e) {
        const line = lineOf(view, b);
        const h = view.state.field(hoverField);
        if (h?.slot === id && h.line === line) return false;
        view.dispatch({ effects: setHover.of({ slot: id, line }) });
        slotOf(view)?.onHover?.({ line, event: e as MouseEvent, view });
        return false;
      },
      mouseleave(view) {
        if (view.state.field(hoverField)) view.dispatch({ effects: setHover.of(null) });
        slotOf(view)?.onHover?.(null);
        return false;
      },
    },
  });
}

/** 在行号上按下选中整行，拖动扩展。 */
function selectLines(view: EditorView, anchor: number, head: number) {
  const doc = view.state.doc;
  const down = head >= anchor;
  const from = down ? lineStart(doc, anchor) : lineStart(doc, anchor + 1);
  const to = down ? (head + 1 < doc.lines ? lineStart(doc, head + 1) : lineEnd(doc, head)) : lineStart(doc, head);
  view.dispatch({ selection: { anchor: from, head: to }, userEvent: 'select.pointer' });
}

function numberColumn(id: string, side: 'before' | 'after'): Extension {
  const col = (view: EditorView) => view.state.field(gutterField).numbers.find((c) => c.id === id);
  const widest = (view: EditorView) => '9'.repeat(Math.max(2, String(col(view)?.max ?? view.state.doc.lines).length));
  return gutter({
    class: 'ged-numbers',
    side,
    lineMarker(view, b) {
      const c = col(view);
      const n = c ? c.number(lineAt(view.state.doc, b.from)) : null;
      return n === null ? null : new NumberMarker(String(n));
    },
    widgetMarker,
    lineMarkerChange: (u) => u.startState.field(gutterField) !== u.state.field(gutterField),
    initialSpacer: (view) => new NumberMarker(widest(view)),
    updateSpacer(sp, u) {
      const next = new NumberMarker(widest(u.view));
      return next.eq(sp as NumberMarker) ? sp : next;
    },
    domEventHandlers: {
      mousedown(view, b, e) {
        const m = e as MouseEvent;
        if (m.button !== 0) return false;
        const anchor = lineAt(view.state.doc, b.from);
        view.focus();
        selectLines(view, anchor, anchor);
        const move = (ev: MouseEvent) => {
          const y = ev.clientY - view.documentTop;
          selectLines(view, anchor, lineAt(view.state.doc, view.lineBlockAtHeight(y).from));
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
        return true;
      },
    },
  });
}

/** 波浪线要在各列之间首尾相接，并在贴近分隔条的一侧以固定相位收尾。 */
const wavePhase = (mirrored: boolean) =>
  ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        this.schedule(view);
      }
      update(u: ViewUpdate) {
        if (u.geometryChanged) this.schedule(u.view);
      }
      schedule(view: EditorView) {
        const period = WAVE_STEP * 4;
        view.requestMeasure({
          key: this,
          read: () => {
            const box = view.scrollDOM.getBoundingClientRect();
            const origin = mirrored ? box.left + view.scrollDOM.clientWidth - WAVE_STEP : box.left + WAVE_STEP;
            const els = [...view.scrollDOM.querySelectorAll<HTMLElement>('.cm-gutter')];
            const phase = (x: number) => ((origin - x) % period) + 'px';
            return { cols: els.map((el) => ({ el, x: phase(el.getBoundingClientRect().left) })), content: phase(view.contentDOM.getBoundingClientRect().left + view.scrollDOM.scrollLeft) };
          },
          write: ({ cols, content }) => {
            for (const c of cols) c.el.style.setProperty('--ged-wave-x', c.x);
            view.contentDOM.style.setProperty('--ged-wave-x', content);
            // 列中有可点击的单元格，不能整体对辅助技术隐藏。
            view.scrollDOM.querySelectorAll('.cm-gutters').forEach((g) => g.removeAttribute('aria-hidden'));
            view.scrollDOM.querySelectorAll('.ged-numbers').forEach((g) => g.setAttribute('aria-hidden', 'true'));
          },
        });
      }
    },
  );

/** 列结构（id、位置、是否镜像）决定的扩展；只有结构变化时才需要重新配置。 */
export function gutterColumns(state: GutterState, mirrored: boolean): Extension {
  const side = mirrored ? 'after' : 'before';
  const slot = (s: GutterSlot) => slotColumn(s.id, side, s.className ?? '');
  const cols = [
    ...state.slots.filter((s) => s.place === 'before').map(slot),
    ...state.numbers.map((c) => numberColumn(c.id, side)),
    ...state.slots.filter((s) => s.place !== 'before').map(slot),
  ];
  return [gutters({ fixed: true }), mirrored ? cols.reverse() : cols, highlightActiveLineGutter(), wavePhase(mirrored)];
}

export const gutterStructure = (s: GutterState) =>
  [...s.slots.map((x) => `${x.id}/${x.place ?? 'after'}/${x.className ?? ''}`), '|', ...s.numbers.map((c) => c.id)].join(',');

export const gutterFields: Extension = [gutterField, hoverField];
