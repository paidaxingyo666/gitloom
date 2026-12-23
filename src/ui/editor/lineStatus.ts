/** 编辑器左侧的增删改条，绘制规则同 LineStatusMarkerDrawUtil；点击后由 LineStatusPopup 显示工具条。 */
import { type Extension, Prec, StateEffect, StateField, type Text } from '@codemirror/state';
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate, gutter, keymap } from '@codemirror/view';
import { replaceLinesChange } from './edits';
import { onGeometry } from './events';
import { lineAt } from './lines';
import { type TrackedRange, mapTracked, trackRange, trackedY } from './marks';
import { setStripes } from './scrollbar';
import type { LineRange } from './types';

/** 当前文档 [work) 对应基准 [base)；work 为空是删除，base 为空是新增。 */
export interface LineStatusRange {
  work: LineRange;
  base: LineRange;
  /** 仅空白不同。 */
  whitespaceOnly?: boolean;
  /** 属于其他 changelist 或已暂存：只描边。 */
  hollow?: boolean;
  /** 调用方自定数据，回调时原样返回。 */
  data?: unknown;
}

export type LineStatusType = 'added' | 'modified' | 'deleted' | 'whitespace';

export function lineStatusType(r: LineStatusRange): LineStatusType {
  if (r.work[0] === r.work[1]) return 'deleted';
  if (r.base[0] === r.base[1]) return 'added';
  return r.whitespaceOnly ? 'whitespace' : 'modified';
}

export type TrackedStatus = TrackedRange & { range: LineStatusRange };

export const setLineStatus = StateEffect.define<readonly LineStatusRange[]>();

export const lineStatusField = StateField.define<readonly TrackedStatus[]>({
  create: () => [],
  update(v, tr) {
    if (tr.docChanged && v.length) v = v.map((t) => mapTracked(t, tr.changes));
    for (const e of tr.effects) if (e.is(setLineStatus)) v = e.value.map((range) => ({ range, ...trackRange(tr.newDoc, range.work) }));
    return v;
  },
});

/** 当前行区间（已随编辑移动）。 */
export function currentWork(doc: Text, t: TrackedStatus): LineRange {
  if (t.empty) {
    const l = t.atEnd ? doc.lines : lineAt(doc, t.from);
    return [l, l];
  }
  return [lineAt(doc, t.from), lineAt(doc, t.to) + 1];
}

/** 下一处 / 上一处改动的下标；没有则为 -1。 */
export function adjacentStatus(doc: Text, list: readonly TrackedStatus[], line: number, dir: 1 | -1): number {
  if (dir > 0) return list.findIndex((t) => currentWork(doc, t)[0] > line);
  for (let i = list.length - 1; i >= 0; i--) {
    const [s, e] = currentWork(doc, list[i]);
    if (Math.max(e, s + 1) <= line) return i;
  }
  return -1;
}

/** 与选区相交（或光标所在）的改动。 */
export function statusesInSelection(state: EditorView['state']): number[] {
  const { doc } = state;
  const list = state.field(lineStatusField, false) ?? [];
  const out: number[] = [];
  list.forEach((t, i) => {
    const [s, e] = currentWork(doc, t);
    const hit = state.selection.ranges.some((r) => {
      const a = lineAt(doc, r.from);
      const b = lineAt(doc, r.to);
      return s === e ? a <= s && s <= b + 1 : s <= b && a < e;
    });
    if (hit) out.push(i);
  });
  return out;
}

/** 用基准内容替换若干改动块；只改文档，可撤销。 */
export function rollbackStatuses(view: EditorView, indexes: readonly number[], baseText: string) {
  const { doc } = view.state;
  const list = view.state.field(lineStatusField);
  const base = baseText.split('\n');
  const items = [...indexes].sort((a, b) => a - b).map((i) => list[i]);
  const changes = items.flatMap((t) => replaceLinesChange(doc, currentWork(doc, t), base.slice(...t.range.base)) ?? []);
  if (!changes.length) return;
  const set = view.state.changes(changes);
  const rest = list.filter((t) => !items.includes(t)).map((t) => ({ ...t.range, work: currentWork(doc, t) }));
  const deltas = items.map((t) => {
    const [ws, we] = currentWork(doc, t);
    return { at: ws, by: t.range.base[1] - t.range.base[0] - (we - ws) };
  });
  const shift = (r: LineStatusRange) => {
    const d = deltas.reduce((n, x) => (x.at < r.work[0] ? n + x.by : n), 0);
    return { ...r, work: [r.work[0] + d, r.work[1] + d] as LineRange };
  };
  view.dispatch({
    changes: set,
    selection: { anchor: Math.min(set.mapPos(items[0].from, -1), set.newLength) },
    effects: setLineStatus.of(rest.map(shift)),
    scrollIntoView: true,
    userEvent: 'input.rollback',
  });
}

export interface LineStatusCallbacks {
  /** 点击标记：index 为该组第一块，y 为视口坐标。 */
  onOpen(index: number, y: number): void;
  /** 导航快捷键。 */
  onStep(dir: 1 | -1): boolean;
  onRollback(): boolean;
}

class Blank extends GutterMarker {}
const blank = new Blank();

interface Bar {
  index: number;
  y: number;
  h: number;
  type: LineStatusType;
  hollow: boolean;
  group: number;
}

const DELETED_HALF = 5;

export function lineStatusExtension(cb: () => LineStatusCallbacks): Extension {
  return [
    lineStatusField,
    gutter({ class: 'ged-lst', initialSpacer: () => blank }),
    ViewPlugin.fromClass(
      class {
        layer = document.createElement('div');
        off: () => void;
        key = '';
        constructor(readonly view: EditorView) {
          this.layer.className = 'ged-lst-layer';
          this.layer.addEventListener('mousedown', this.onDown);
          this.off = onGeometry(view, (e) => e === 'layout' && this.schedule());
          this.schedule();
        }
        onDown = (e: MouseEvent) => {
          const g = (e.target as HTMLElement).closest<HTMLElement>('[data-first]');
          if (!g || e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          cb().onOpen(Number(g.dataset.first), e.clientY);
        };
        update(u: ViewUpdate) {
          const list = u.state.field(lineStatusField);
          if (u.startState.field(lineStatusField) === list) return;
          this.schedule();
          // 编辑引起的移动由概览条自己映射，只有重新计算后才需要重设。
          if (!u.transactions.some((t) => t.effects.some((e) => e.is(setLineStatus)))) return;
          const { doc } = u.state;
          const marks = list.map((t) => ({ range: currentWork(doc, t), type: `lst-${lineStatusType(t.range) === 'whitespace' ? 'modified' : lineStatusType(t.range)}` as 'lst-added' }));
          queueMicrotask(() => u.view.dom.isConnected && u.view.dispatch({ effects: setStripes.of({ source: 'lst', marks }) }));
        }
        schedule() {
          this.view.requestMeasure({ key: this, read: () => this.read(), write: (b) => this.write(b) });
        }
        read(): Bar[] {
          const { view } = this;
          const { from, to } = view.viewport;
          const out: Bar[] = [];
          let group = -1;
          let end = -1;
          view.state.field(lineStatusField).forEach((t, index) => {
            if (t.to < from - 1 || t.from > to + 1) return;
            const { top, bottom } = trackedY(view, t);
            if (top !== end) group++;
            end = bottom;
            const type = lineStatusType(t.range);
            const bar = t.empty ? { y: Math.max(top, DELETED_HALF) - DELETED_HALF + 1, h: 2 * DELETED_HALF - 2 } : { y: top + 1, h: bottom - top - 2 };
            out.push({ index, type, hollow: !!t.range.hollow, group, ...bar });
          });
          return out;
        }
        write(bars: Bar[]) {
          const column = this.view.scrollDOM.querySelector('.ged-lst');
          if (column && this.layer.parentNode !== column) column.prepend(this.layer);
          const key = JSON.stringify(bars);
          if (key === this.key) return;
          this.key = key;
          const aim = this.view.defaultLineHeight / 3;
          const groups: HTMLElement[] = [];
          for (const b of bars) {
            let g = groups[b.group];
            const pad = b.type === 'deleted' ? aim : 1;
            if (!g) {
              g = groups[b.group] = document.createElement('div');
              g.className = 'ged-lst-group';
              g.dataset.first = String(b.index);
              g.dataset.top = String(b.y - pad);
              g.style.top = `${b.y - pad}px`;
            }
            const top = Number(g.dataset.top);
            g.style.height = `${b.y + b.h + pad - top}px`;
            const el = document.createElement('div');
            el.className = `ged-lst-bar ged-lst-bar--${b.type}${b.hollow ? ' ged-lst-bar--hollow' : ''}`;
            el.style.top = `${b.y - top}px`;
            el.style.height = `${b.h}px`;
            g.append(el);
          }
          this.layer.replaceChildren(...groups);
        }
        destroy() {
          this.off();
          this.layer.remove();
        }
      },
    ),
    Prec.high(
      keymap.of([
        { key: 'Ctrl-Alt-Shift-ArrowUp', run: () => cb().onStep(-1) },
        { key: 'Ctrl-Alt-Shift-ArrowDown', run: () => cb().onStep(1) },
        { key: 'Mod-Alt-z', run: () => cb().onRollback() },
      ]),
    ),
  ];
}
