/** 通用代码编辑器：React 负责把属性同步为 CodeMirror 的状态，编辑过程本身不经过 React。 */
import { bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { history, isolateHistory } from '@codemirror/commands';
import { Compartment, EditorSelection, EditorState, type Extension, type StateEffect, Transaction } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, highlightSpecialChars, keymap, rectangularSelection, crosshairCursor, tooltips } from '@codemirror/view';
import { type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { services } from '@/services';
import { useSettingsStore } from '@/state/settings';
import { type LineStatusOptions, LineStatusPopup } from './LineStatusPopup';
import { minimalChange, replaceLinesChange } from './edits';
import { geometryEvents } from './events';
import type { FoldModel } from './foldModel';
import { foldingExtension, revealLine } from './folding';
import { openGotoLine } from './gotoLine';
import { gutterColumns, gutterFields, gutterStructure, setGutterState } from './gutters';
import { editorKeymap } from './keymap';
import { isTooBigToHighlight, languageFor, syntaxColors } from './language';
import { clamp, lineAt, lineEnd, lineStart } from './lines';
import { type LineStatusCallbacks, adjacentStatus, currentWork, lineStatusExtension, lineStatusField, rollbackStatuses, setLineStatus, statusesInSelection } from './lineStatus';
import { marksExtension, selectedLines, setInlineMarks, setLineMarks, showCaretRow } from './marks';
import { scrollTrack, setStripes, stripeState } from './scrollbar';
import { openFind, openReplace, searchExtension } from './search';
import { lineHeightFacet, setSpacers, spacersExtension } from './spacers';
import type { GutterSlot, InlineMark, LineMark, LineNumberColumn, LineRange, Spacer, StripeMark } from './types';
import { type ReadOnlyNotice, indentGuides, inlinePad, readOnlyHint, readOnlyNotice, rightMarginLine, whitespace } from './visuals';
import './editor.css';

export interface CodeEditorHandle {
  readonly view: EditorView;
  getText(): string;
  focus(): void;
  /** 光标所在行（0 起）。 */
  cursorLine(): number;
  /** 每个选区覆盖的行。 */
  selectedLines(): LineRange[];
  setCursor(line: number, column?: number): void;
  /** 滚动到某行；会展开挡住它的折叠块。 */
  scrollToLine(line: number, opts?: { align?: 'center' | 'start' | 'nearest'; moveCursor?: boolean; column?: number }): void;
  /** 用 lines 替换行区间，作为单独一步可撤销的编辑。 */
  replaceLines(range: LineRange, lines: readonly string[], userEvent?: string): void;
  openFind(): void;
  openReplace(): void;
  openGotoLine(): void;
}

export interface CodeEditorProps {
  value: string;
  /** 用户编辑后触发；外部传入 value 引起的变化不触发。 */
  onChange?(text: string): void;
  /** 变化时视为换了文档：重建状态并清空撤销历史。缺省用 fileName。 */
  docKey?: string;
  /** 用于选择语法高亮。 */
  fileName?: string;
  readOnly?: boolean;
  /** 在只读编辑器中键入时的提示。 */
  readOnlyNotice?: ReadOnlyNotice;
  /** true 为普通行号；也可给出多列自定义行号。 */
  lineNumbers?: boolean | readonly LineNumberColumn[];
  gutters?: readonly GutterSlot[];
  /** 镜像布局：滚动条在最左、装订线在右侧，用于并排视图左栏。 */
  mirrored?: boolean;
  softWrap?: boolean;
  showWhitespace?: boolean;
  showIndentGuides?: boolean;
  /** 右边距列；0 或缺省不显示。 */
  rightMargin?: number;
  /** 光标行背景，默认显示；差异视图应关闭。 */
  caretRow?: boolean;
  tabSize?: number;
  lineMarks?: readonly LineMark[];
  inlineMarks?: readonly InlineMark[];
  spacers?: readonly Spacer[];
  stripes?: readonly StripeMark[];
  folds?: { model: FoldModel; side: number };
  lineStatus?: LineStatusOptions;
  /** 右侧滚动条与概览条，默认显示。 */
  track?: boolean;
  /** 高度随内容增长，不出现竖直滚动。 */
  autoHeight?: boolean;
  /** 额外扩展；引用变化时重新配置，请保持稳定。 */
  extensions?: Extension;
  ariaLabel?: string;
  autoFocus?: boolean;
  className?: string;
  onReady?(handle: CodeEditorHandle | null): void;
  onCursorLine?(line: number): void;
  onContextMenu?(e: MouseEvent, handle: CodeEditorHandle): void;
  onFocusChange?(focused: boolean): void;
  ref?: Ref<CodeEditorHandle>;
}

/** JetBrains Mono 的度量乘以行距 1.2；取整到设备像素，避免 125% / 150% 缩放下行间出现细缝。 */
export const lineHeightOf = (fontSize: number, dpr = 1) => Math.round(Math.ceil((Math.ceil(fontSize * 1.02) + Math.ceil(fontSize * 0.3)) * 1.2) * dpr) / dpr;

/** 当前字号下的行高；窗口移到不同缩放的显示器时会触发 resize。 */
export function useLineHeight(fontSize: number): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const update = () => setDpr(window.devicePixelRatio || 1);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return lineHeightOf(fontSize, dpr);
}

function detectIndent(text: string): string {
  const head = text.slice(0, 20_000);
  const m = /^(\t| {2,8})\S/m.exec(head);
  return !m ? '    ' : m[1] === '\t' ? '\t' : ' '.repeat(Math.min(m[1].length, 4));
}

const EMPTY: readonly never[] = [];
const PLAIN_NUMBERS: readonly LineNumberColumn[] = [{ id: 'line', number: (l) => l + 1 }];

/** 需要整体重新配置的部分各占一个 Compartment。 */
const makeCompartments = () => ({
  language: new Compartment(),
  editable: new Compartment(),
  view: new Compartment(),
  gutters: new Compartment(),
  folds: new Compartment(),
  status: new Compartment(),
  track: new Compartment(),
  metrics: new Compartment(),
  extra: new Compartment(),
});

export function CodeEditor(props: CodeEditorProps) {
  const {
    value, docKey, fileName, readOnly = false, lineNumbers = true, gutters = EMPTY, mirrored = false, softWrap = false, showWhitespace = false,
    showIndentGuides = false, rightMargin = 0, caretRow = true, tabSize = 4, lineMarks = EMPTY, inlineMarks = EMPTY, spacers = EMPTY, stripes = EMPTY,
    folds, lineStatus, track = true, autoHeight = false, extensions, ariaLabel, className,
  } = props;
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const handleRef = useRef<CodeEditorHandle | null>(null);
  const comps = useRef<ReturnType<typeof makeCompartments> | null>(null);
  comps.current ??= makeCompartments();
  const c = comps.current;
  const latest = useRef(props);
  latest.current = props;
  /** 最近一次经 onChange 交出或由 value 写入的文本。 */
  const known = useRef(value);
  const [popup, setPopup] = useState<{ index: number; y: number | null; seq: number } | null>(null);
  const popupRef = useRef(popup);
  popupRef.current = popup;

  const fontSize = useSettingsStore((s) => s.settings?.appearance.editorFontSize ?? 13);
  const fontFamily = useSettingsStore((s) => s.settings?.appearance.editorFont ?? '');
  const lineHeight = useLineHeight(fontSize);

  const closePopup = useCallback((focus: boolean) => {
    setPopup(null);
    if (focus) viewRef.current?.focus();
  }, []);

  const openStatus = useCallback((index: number, y: number | null) => setPopup((p) => ({ index, y, seq: (p?.seq ?? 0) + 1 })), []);

  const stepStatus = useCallback((dir: 1 | -1): boolean => {
    const view = viewRef.current;
    if (!view) return false;
    const { doc } = view.state;
    const list = view.state.field(lineStatusField, false) ?? [];
    const cur = popupRef.current && list[popupRef.current.index];
    const from = cur ? currentWork(doc, cur)[0] : lineAt(doc, view.state.selection.main.head);
    const i = adjacentStatus(doc, list, from, dir);
    if (i < 0) return false;
    const line = Math.min(currentWork(doc, list[i])[0], doc.lines - 1);
    setPopup(null);
    revealLine(view, line);
    const pos = lineStart(doc, line);
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    // 等滚动与测量落定后再按新位置弹出。
    requestAnimationFrame(() => openStatus(i, null));
    return true;
  }, []);

  const rollback = useCallback((indexes: readonly number[]) => {
    const view = viewRef.current;
    const o = latest.current.lineStatus;
    if (!view || !o || !indexes.length || view.state.readOnly) return false;
    const list = view.state.field(lineStatusField);
    if (o.onRollback) o.onRollback(indexes.map((i) => ({ ...list[i].range, work: currentWork(view.state.doc, list[i]) })));
    else rollbackStatuses(view, indexes, o.baseText);
    closePopup(true);
    return true;
  }, []);

  const statusCallbacks = useRef<LineStatusCallbacks>({
    onOpen(i, y) {
      // 弹窗打开期间快捷键仍由编辑器处理，需要它持有焦点。
      viewRef.current?.focus();
      openStatus(i, y);
    },
    onStep: (d) => stepStatus(d),
    onRollback: () => rollback(popupRef.current ? [popupRef.current.index] : statusesInSelection(viewRef.current!.state)),
  });

  const copyText = (text: string) => {
    const f = latest.current.lineStatus?.onCopy;
    if (f) return f(text);
    void Promise.resolve()
      .then(() => services.copyToClipboard(text))
      .catch(() => navigator.clipboard?.writeText(text));
  };

  // ── 各 Compartment 的内容 ──
  const editableExt = (): Extension => {
    const n = latest.current.readOnlyNotice;
    return [EditorState.readOnly.of(readOnly), n ? readOnlyNotice.of(n) : []];
  };
  const viewExt = (): Extension => [
    softWrap ? EditorView.lineWrapping : [],
    showWhitespace ? whitespace : [],
    showIndentGuides ? indentGuides : [],
    rightMarginLine(rightMargin),
    showCaretRow.of(caretRow),
    EditorState.tabSize.of(tabSize),
    EditorView.contentAttributes.of({ 'aria-label': ariaLabel ?? fileName ?? '', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
  ];
  const metricsExt = (): Extension => [lineHeightFacet.of(lineHeight), EditorView.theme({ '.cm-content, .cm-gutters': { fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px` } })];
  const gutterState = () => ({
    slots: latest.current.gutters ?? EMPTY,
    numbers: lineNumbers === true ? PLAIN_NUMBERS : lineNumbers || EMPTY,
  });
  const structure = gutterStructure(gutterState());
  const foldModel = folds?.model;
  const foldSideIndex = folds?.side ?? 0;
  const foldExt = (): Extension => (foldModel ? foldingExtension(foldModel, foldSideIndex) : []);
  const statusOn = !!lineStatus;
  const statusExt = (): Extension => (statusOn ? lineStatusExtension(() => statusCallbacks.current) : []);
  const trackExt = (): Extension => (track && !autoHeight ? scrollTrack : stripeState);

  const createState = (text: string): EditorState =>
    EditorState.create({
      doc: text,
      extensions: [
        EditorState.lineSeparator.of('\n'),
        EditorState.allowMultipleSelections.of(true),
        indentUnit.of(detectIndent(text)),
        history({ newGroupDelay: 500 }),
        gutterFields,
        c.gutters.of(gutterColumns(gutterState(), mirrored)),
        c.status.of(statusExt()),
        c.metrics.of(metricsExt()),
        c.editable.of(editableExt()),
        c.view.of(viewExt()),
        highlightSpecialChars(),
        drawSelection({ cursorBlinkRate: 1000 }),
        dropCursor(),
        rectangularSelection(),
        crosshairCursor(),
        indentOnInput(),
        bracketMatching(),
        syntaxColors,
        marksExtension,
        spacersExtension,
        c.folds.of(foldExt()),
        c.track.of(trackExt()),
        inlinePad,
        readOnlyHint,
        searchExtension,
        keymap.of(editorKeymap),
        tooltips({ position: 'absolute' }),
        geometryEvents,
        c.language.of([]),
        c.extra.of(latest.current.extensions ?? []),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            setPopup(null);
            const external = u.transactions.every((t) => t.annotation(Transaction.userEvent) === 'external');
            if (!external && latest.current.onChange) {
              known.current = u.state.doc.toString();
              latest.current.onChange(known.current);
            }
          }
          if (u.selectionSet || u.docChanged) {
            const line = lineAt(u.state.doc, u.state.selection.main.head);
            if (u.docChanged || line !== lineAt(u.startState.doc, u.startState.selection.main.head)) latest.current.onCursorLine?.(line);
          }
          if (u.focusChanged) latest.current.onFocusChange?.(u.view.hasFocus);
        }),
        EditorView.domEventHandlers({
          contextmenu(e) {
            const f = latest.current.onContextMenu;
            if (!f || !handleRef.current) return false;
            f(e, handleRef.current);
            return true;
          },
          copy(e, view) {
            // 弹窗打开且没有选区时，复制旧内容。
            const p = popupRef.current;
            if (!p || !view.state.selection.main.empty) return false;
            const r = view.state.field(lineStatusField, false)?.[p.index]?.range.base;
            if (!r || r[0] === r[1]) return false;
            e.preventDefault();
            e.clipboardData?.setData('text/plain', `${latest.current.lineStatus!.baseText.split('\n').slice(...r).join('\n')}\n`);
            return true;
          },
        }),
      ],
    });

  // ── 视图的创建与销毁 ──
  useLayoutEffect(() => {
    const view = new EditorView({ state: createState(latest.current.value), parent: host.current! });
    known.current = latest.current.value;
    viewRef.current = view;
    const handle = makeHandle(view);
    handleRef.current = handle;
    if (latest.current.autoFocus) view.focus();
    latest.current.onReady?.(handle);
    return () => {
      latest.current.onReady?.(null);
      handleRef.current = null;
      viewRef.current = null;
      view.destroy();
    };
  }, []);
  useImperativeHandle(props.ref, () => handleRef.current!, []);

  /** 首次渲染时状态已含最新配置，跳过后续 effect 的重复派发。 */
  const fresh = useRef(true);
  const reconfigure = (comp: Compartment, ext: () => Extension, deps: readonly unknown[]) =>
    useLayoutEffect(() => {
      if (!fresh.current) viewRef.current!.dispatch({ effects: comp.reconfigure(ext()) });
    }, deps);

  // ── 文档 ──
  const key = docKey ?? fileName ?? '';
  const lastKey = useRef(key);
  const generation = useRef(0);
  useLayoutEffect(() => {
    const view = viewRef.current!;
    if (lastKey.current !== key) {
      lastKey.current = key;
      known.current = value;
      generation.current++;
      setPopup(null);
      view.setState(createState(value));
      view.scrollDOM.scrollTop = 0;
      view.scrollDOM.scrollLeft = 0;
      return;
    }
    if (value === known.current) return;
    const change = minimalChange(view.state.doc.toString(), value);
    known.current = value;
    if (!change) return;
    const { doc, selection } = view.state;
    const changes = view.state.changes(change);
    // 光标在被替换的区间内时按行列保持，否则随文本移动。
    const at = (pos: number) => {
      if (pos <= change.from || pos >= change.to) return changes.mapPos(pos, 1);
      const next = changes.apply(doc);
      const l = doc.lineAt(pos);
      const n = next.line(Math.min(l.number, next.lines));
      return Math.min(n.from + pos - l.from, n.to);
    };
    const { scrollTop, scrollLeft } = view.scrollDOM;
    view.dispatch({ changes, selection: EditorSelection.single(at(selection.main.anchor), at(selection.main.head)), userEvent: 'external', annotations: isolateHistory.of('full') });
    view.scrollDOM.scrollTop = scrollTop;
    view.scrollDOM.scrollLeft = scrollLeft;
  }, [value, key]);

  // ── 配置 ──
  reconfigure(c.editable, editableExt, [readOnly, props.readOnlyNotice]);
  reconfigure(c.view, viewExt, [softWrap, showWhitespace, showIndentGuides, rightMargin, caretRow, tabSize, ariaLabel, fileName]);
  reconfigure(c.metrics, metricsExt, [fontSize, fontFamily, lineHeight]);
  reconfigure(c.gutters, () => gutterColumns(gutterState(), mirrored), [structure, mirrored]);
  reconfigure(c.folds, foldExt, [foldModel, foldSideIndex]);
  reconfigure(c.status, statusExt, [statusOn]);
  reconfigure(c.track, trackExt, [track, autoHeight]);
  reconfigure(c.extra, () => extensions ?? [], [extensions]);

  // ── 数据：换文档后状态被重建，需全部重新写入 ──
  const send = (effect: () => StateEffect<unknown>, deps: readonly unknown[]) =>
    useLayoutEffect(() => {
      viewRef.current!.dispatch({ effects: effect() });
    }, [key, ...deps]);
  send(() => setGutterState.of(gutterState()), [gutters, lineNumbers]);
  send(() => setLineMarks.of({ source: 'main', marks: lineMarks }), [lineMarks]);
  send(() => setInlineMarks.of({ source: 'main', marks: inlineMarks }), [inlineMarks]);
  send(() => setSpacers.of(spacers), [spacers]);
  send(() => setStripes.of({ source: 'main', marks: stripes }), [stripes]);
  send(() => setLineStatus.of(lineStatus?.ranges ?? EMPTY), [lineStatus?.ranges]);

  useLayoutEffect(() => {
    fresh.current = false;
  }, []);

  // ── 语法高亮 ──
  useLayoutEffect(() => {
    const view = viewRef.current!;
    const gen = ++generation.current;
    const apply = (ext: Extension) => gen === generation.current && viewRef.current === view && view.dispatch({ effects: c.language.reconfigure(ext) });
    const lang = !fileName || isTooBigToHighlight(value) ? null : languageFor(fileName);
    if (lang instanceof Promise) void lang.then((l) => apply(l ?? []));
    else apply(lang ?? []);
    return () => void generation.current++;
  }, [key, fileName]);

  const view = viewRef.current;
  const showPopup = popup && view && lineStatus && view.state.field(lineStatusField, false)?.[popup.index];
  const cls = ['ged', mirrored && 'ged--mirrored', autoHeight && 'ged--auto', className].filter(Boolean).join(' ');
  return (
    <div className={cls} data-context="editor" style={{ ['--ged-lh' as string]: `${lineHeight}px`, ['--ged-tab' as string]: tabSize }}>
      <div ref={host} className="ged-host" />
      {showPopup && host.current && (
        <LineStatusPopup
          key={popup.seq}
          view={view}
          host={host.current}
          index={popup.index}
          y={popup.y}
          fileName={fileName}
          options={lineStatus}
          onClose={closePopup}
          onStep={stepStatus}
          onRollback={() => rollback([popup.index])}
          onCopy={copyText}
        />
      )}
    </div>
  );
}

function makeHandle(view: EditorView): CodeEditorHandle {
  const posOf = (line: number, column = 0) => {
    const { doc } = view.state;
    const l = clamp(line, 0, doc.lines - 1);
    return Math.min(lineStart(doc, l) + column, lineEnd(doc, l));
  };
  return {
    view,
    getText: () => view.state.doc.toString(),
    focus: () => view.focus(),
    cursorLine: () => lineAt(view.state.doc, view.state.selection.main.head),
    selectedLines: () => selectedLines(view.state),
    setCursor(line, column) {
      revealLine(view, clamp(line, 0, view.state.doc.lines - 1));
      view.dispatch({ selection: { anchor: posOf(line, column) } });
    },
    scrollToLine(line, { align = 'center', moveCursor = true, column } = {}) {
      revealLine(view, clamp(line, 0, view.state.doc.lines - 1));
      const pos = posOf(line, column);
      view.dispatch({ selection: moveCursor ? { anchor: pos } : undefined, effects: EditorView.scrollIntoView(pos, { y: align, yMargin: align === 'nearest' ? 40 : 0 }) });
    },
    replaceLines(range, lines, userEvent = 'input.replace') {
      const changes = replaceLinesChange(view.state.doc, range, lines);
      if (changes) view.dispatch({ changes, userEvent, annotations: isolateHistory.of('full') });
    },
    openFind: () => void openFind(view),
    openReplace: () => void openReplace(view),
    openGotoLine: () => void openGotoLine(view),
  };
}
