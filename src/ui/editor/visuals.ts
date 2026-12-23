/** 编辑器的附加显示：右边距线、缩进参考线、空白符、只读提示，以及行内底色的高度校正。 */
import { type Extension, Facet, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, highlightWhitespace, showTooltip } from '@codemirror/view';

/** 在第 column 列处画竖线；用背景实现，不参与布局也不挡鼠标。 */
export function rightMarginLine(column: number): Extension {
  if (column <= 0) return [];
  return EditorView.contentAttributes.of({ class: 'ged-margin', style: `--ged-margin: ${column}ch` });
}

export const whitespace: Extension = highlightWhitespace();

const guideDeco: Decoration[] = [];
const guides = (n: number) => (guideDeco[n] ??= Decoration.line({ class: 'ged-guides', attributes: { style: `--ged-guides: ${n}` } }));

function indentOf(text: string, tab: number): number {
  let col = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32) col++;
    else if (c === 9) col += tab - (col % tab);
    else return col;
  }
  return -1;
}

/** 缩进参考线：画在每级缩进处，不含第 0 列；空行取上下非空行中较小的缩进。 */
export const indentGuides: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view);
    }
    build(view: EditorView) {
      const { doc, tabSize } = view.state;
      const list: Range<Decoration>[] = [];
      for (const { from, to } of view.visibleRanges) {
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(to).number;
        let above = 0;
        for (let n = first; n <= last; n++) {
          const line = doc.line(n);
          let col = indentOf(line.length > 400 ? line.text.slice(0, 400) : line.text, tabSize);
          if (col < 0) {
            let below = 0;
            for (let k = n + 1; k <= Math.min(n + 50, doc.lines); k++) {
              below = indentOf(doc.line(k).text.slice(0, 400), tabSize);
              if (below >= 0) break;
            }
            col = Math.min(above, Math.max(below, 0)) + 1;
          } else above = col;
          const levels = Math.ceil(col / tabSize) - 1;
          if (levels > 0) list.push(guides(levels).range(line.from));
        }
      }
      return Decoration.set(list);
    }
  },
  { decorations: (p) => p.decorations },
);

/** 行内 span 的底色只覆盖字体自身高度；量出差值后用内边距补满整行。 */
export const inlinePad: Extension = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      this.measure();
      document.fonts?.ready.then(() => this.measure());
    }
    update(u: ViewUpdate) {
      if (u.geometryChanged && !u.docChanged && !u.viewportChanged) this.measure();
    }
    measure() {
      const { view } = this;
      view.requestMeasure({
        key: this,
        read: () => {
          const probe = document.createElement('span');
          probe.textContent = 'x';
          probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;display:inline-block;';
          const inner = document.createElement('span');
          inner.textContent = 'x';
          probe.replaceChildren(inner);
          // 量尺放在 scrollDOM 内以继承字体，但不进入 contentDOM，免得触发 DOM 变更监听。
          probe.style.font = getComputedStyle(view.contentDOM).font;
          probe.style.lineHeight = getComputedStyle(view.contentDOM).lineHeight;
          view.scrollDOM.append(probe);
          const pad = (probe.getBoundingClientRect().height - inner.getBoundingClientRect().height) / 2;
          probe.remove();
          return pad;
        },
        write: (pad) => view.contentDOM.style.setProperty('--ged-pad', `${Math.max(0, pad)}px`),
      });
    }
  },
);

export interface ReadOnlyNotice {
  text: string;
  /** 链接文字与动作，例如“启用编辑”。 */
  action?: string;
  onAction?: () => void;
}

const showNotice = StateEffect.define<boolean>();
export const readOnlyNotice = Facet.define<ReadOnlyNotice, ReadOnlyNotice | null>({ combine: (v) => v[0] ?? null });

/** 在只读编辑器里键入时，于光标处提示。 */
export const readOnlyHint: Extension = [
  StateField.define<boolean>({
    create: () => false,
    update(v, tr) {
      for (const e of tr.effects) if (e.is(showNotice)) return e.value;
      return v && !tr.selection && !tr.docChanged;
    },
    provide: (f) =>
      showTooltip.computeN([f, 'selection', readOnlyNotice], (s) => {
        const n = s.facet(readOnlyNotice);
        if (!s.field(f) || !n) return [];
        return [
          {
            pos: s.selection.main.head,
            above: true,
            create() {
              const dom = document.createElement('div');
              dom.className = 'ged-hint';
              dom.setAttribute('role', 'alert');
              dom.append(n.text);
              if (n.action) {
                const a = document.createElement('button');
                a.type = 'button';
                a.className = 'ged-hint-link';
                a.textContent = n.action;
                a.onclick = () => n.onAction?.();
                dom.append(' ', a);
              }
              return { dom };
            },
          },
        ];
      }),
  }),
  EditorView.domEventHandlers({
    keydown(e, view) {
      if (!view.state.readOnly || !view.state.facet(readOnlyNotice) || e.ctrlKey || e.metaKey || e.altKey) return false;
      if (e.key === 'Escape') view.dispatch({ effects: showNotice.of(false) });
      else if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter') view.dispatch({ effects: showNotice.of(true) });
      return false;
    },
    blur(_e, view) {
      // 点击提示里的链接会先使编辑器失焦，推迟隐藏以便点击生效。
      setTimeout(() => view.dom.isConnected && view.dispatch({ effects: showNotice.of(false) }), 200);
    },
  }),
];
