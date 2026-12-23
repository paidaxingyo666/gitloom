/** 并排查看器：左编辑器 | 分隔条 | 右编辑器。 */
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Transaction } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import type { LineRange } from '@/api/contract';
import { shortcutText } from '@/actions/registry';
import { tr } from '@/i18n';
import {
  CodeEditor, type CodeEditorHandle, DiffDivider, type GutterSlot, type ReadOnlyNotice, SyncScroller, lineBottom, lineTop, replaceLinesChange,
} from '@/ui/editor';
import { useSpacers } from './align';
import { SideTitle } from './SideTitle';
import { isEmpty, lineStarts, countLines, other, sideMarks, splitLines, dividerChunks, touchesLines, type Chunk, type Side } from './model';
import { caretToPointer, checkModel, checkSlots, columnOf, leaveKeys, onCaret, onEdits, useAnnotateGutter, useFolds, useSteadySlots } from './shared';
import { type ViewerProps, localContext, useCtrlDown } from './viewer';

const SIDES = ['left', 'right'] as const;

/** 箭头的文案：把工作区改动还原为左侧叫 “Revert”，暂存区相关为暂存 / 取消暂存，其余为 “Accept”。 */
export function acceptText({ doc: { file }, editable }: Pick<ViewerProps, 'doc' | 'editable'>, source: Side): string {
  const [l, r] = [file.left.ref.kind, file.right.ref.kind];
  if (r === 'index' && source === 'left') return tr('Unstage', '取消暂存');
  if (l === 'index' && r === 'worktree') return source === 'right' ? tr('Stage', '暂存') : tr('Revert', '还原');
  return source === 'left' && !editable.left && r === 'worktree' ? tr('Revert', '还原') : tr('Accept', '接受');
}

const withShortcut = (text: string, id: string) => {
  const s = shortcutText(id);
  return s ? `${text}\n${s}` : text;
};

export function SideViewer(p: ViewerProps) {
  const { doc, state, view, data, editable, embedded } = p;
  const latest = useRef(p);
  latest.current = p;
  const [handles, setHandles] = useState<Record<Side, CodeEditorHandle | null>>({ left: null, right: null });
  const { left: L, right: R } = handles;
  const [current, setCurrent] = useState<Side>('right');
  const currentRef = useRef<Side>(current);
  currentRef.current = current;
  const align = view.alignChanges || !!embedded;
  const { chunks } = data;
  const texts = { left: state.left!.text, right: state.right!.text };
  const starts = { left: useMemo(() => lineStarts(texts.left), [texts.left]), right: useMemo(() => lineStarts(texts.right), [texts.right]) };
  const counts = { left: countLines(starts.left), right: countLines(starts.right) };

  // 普通键入期间不重算标记，由编辑器随文本平移，避免行内高亮闪动。
  const marks = useMemo(
    () => ({ left: sideMarks(chunks, 'left', starts.left, data.selection, align), right: sideMarks(chunks, 'right', starts.right, data.selection, align) }),
    [data.stamp, align],
  );
  const divider = useMemo(() => dividerChunks(chunks), [chunks]);
  const spacers = useSpacers(align, view.softWraps, chunks, L, R);
  const pairs = useMemo(() => chunks.map((c) => [c.left, c.right] as const), [chunks]);
  const folds = useFolds(`${doc.key}|side`, pairs, [counts.left, counts.right], view, !data.pending);
  useEffect(() => p.onFolds?.(folds), [folds]);

  // ── 同步滚动 ──
  const [scroller, setScroller] = useState<SyncScroller | null>(null);
  const live = useRef({ chunks, sync: view.syncScroll, align });
  live.current = { chunks, sync: view.syncScroll, align };
  useEffect(() => {
    if (!L || !R) return;
    const s = new SyncScroller([L.view, R.view], { pairs: () => live.current.chunks, enabled: () => live.current.sync, aligned: () => live.current.align });
    setScroller(s);
    return () => {
      s.destroy();
      setScroller(null);
    };
  }, [L, R]);

  // ── 编辑与应用 ──
  const applying = useRef<Chunk[] | null>(null);
  const change = useMemo(() => {
    const make = (side: Side) => (text: string) => doc.edit(side, text, !!applying.current);
    return { left: make('left'), right: make('right') };
  }, [doc]);
  const shift = data.shift;
  const extensions = useMemo(() => {
    const make = (side: Side) => [
      onEdits((e) => shift(side, e, applying.current ?? undefined)),
      onCaret((line, column) => currentRef.current === side && latest.current.onCaret(side, line, column)),
      p.onLeave ? leaveKeys((d) => latest.current.onLeave!(d)) : [],
    ];
    return { left: make('left'), right: make('right') };
  }, [shift, !!p.onLeave]);

  const canApply = (source: Side) => editable[other(source)] && !data.pending;
  const apply = useCallback((source: Side, append: boolean, list?: Chunk[]) => {
    const { editable } = latest.current;
    const target = other(source);
    const h = handlesRef.current[target];
    const from = handlesRef.current[source];
    if (!h || !from || !editable[target]) return;
    const chosen = (list ?? selectedChunks()).filter((c) => !c.skipped && !c.partial && !c.damaged && (!append || !isEmpty(c[source])));
    if (!chosen.length) return;
    const src = splitLines(from.getText());
    const { doc: text } = h.view.state;
    const changes = chosen
      .map((c) => replaceLinesChange(text, append ? [c[target][1], c[target][1]] : c[target], src.slice(...c[source])))
      .filter((c) => c !== null);
    applying.current = chosen;
    try {
      h.view.dispatch({ changes, annotations: [Transaction.userEvent.of('input.replace'), isolateHistory.of('full')] });
    } finally {
      applying.current = null;
    }
  }, []);

  const handlesRef = useRef(handles);
  handlesRef.current = handles;
  const selectedLines = (side: Side) => handlesRef.current[side]?.selectedLines() ?? [];
  const selectedChunks = (): Chunk[] => {
    const side = currentRef.current;
    const lines = selectedLines(side);
    const n = handlesRef.current[side]?.view.state.doc.lines ?? 0;
    return live.current.chunks.filter((c) => touchesLines(c[side], lines, n));
  };

  // ── 装订线 ──
  const ctrl = useCtrlDown((s) => s.down);
  const local = localContext(p);
  const checks = useMemo(() => (local && data.fresh ? checkModel(local, data.local!.byHunk, chunks) : null), [data.stamp, data.fresh, data.selection]);
  const annotate = {
    left: useAnnotateGutter(doc.file.left, !!p.annotate?.on.left, () => p.annotate?.toggle('left', false)),
    right: useAnnotateGutter(doc.file.right, !!p.annotate?.on.right, () => p.annotate?.toggle('right', false)),
  };
  // 文末的空区间没有自己的行，图标放在最后一行。
  const leadLine = (line: number) => (line === counts.right - 1 && !checks!.lead.has(line) ? line + (checks!.lead.has(line + 1) ? 1 : 0) : line);
  const checksFor = (side: Side) => (local && checks ? checkSlots(local, checks, (line) => ({ side, line }), (line) => (side === 'right' ? leadLine(line) : null), side) : []);
  // 各处差异的行号随编辑平移，重新计算期间箭头照样可用，可以连续点击。
  const arrowsFor = (side: Side): GutterSlot[] => {
    if (!editable[other(side)]) return [];
    const at = new Map(chunks.filter((c) => !c.skipped && !c.partial && !c.damaged).map((c) => [Math.min(c[side][0], counts[side] - 1), c]));
    const accept = acceptText(p, side);
    const shortcut = side === 'left' ? 'diff.acceptLeft' : 'diff.acceptRight';
    return [
      {
        id: `${side}-arrow`,
        className: 'diff-g-arrow',
        width: 18,
        cell(line) {
          const c = at.get(line);
          if (!c) return null;
          const append = ctrl && c.type === 'modified';
          const from = side === 'left' ? 'Left' : 'Right';
          return {
            key: append ? 'append' : 'accept',
            icon: append ? `appendFrom${from}` : `acceptFrom${from}`,
            role: 'button',
            title: append ? tr('Append', '追加') : withShortcut(accept, shortcut),
          };
        },
        onClick({ line, event }) {
          const c = at.get(line);
          if (c) apply(side, event.ctrlKey && c.type === 'modified', [c]);
        },
      },
    ];
  };
  const boxes = {
    left: useSteadySlots(useMemo(() => (data.fresh ? checksFor('left') : null), [checks, data.fresh]), counts.left, doc.key),
    right: useSteadySlots(useMemo(() => (data.fresh ? checksFor('right') : null), [checks, data.fresh]), counts.right, doc.key),
  };
  const arrowDeps = [chunks, counts.left, counts.right, editable.left, editable.right, ctrl];
  const arrows = { left: useMemo(() => arrowsFor('left'), arrowDeps), right: useMemo(() => arrowsFor('right'), arrowDeps) };
  const gutterOf = (side: Side) => [...(annotate[side] ? [annotate[side]] : []), ...boxes[side], ...arrows[side]];
  const gutters = {
    left: useMemo(() => gutterOf('left'), [annotate.left, boxes.left, arrows.left]),
    right: useMemo(() => gutterOf('right'), [annotate.right, boxes.right, arrows.right]),
  };

  // ── 导航 ──
  const jump = (c: Chunk, animate: boolean) => {
    if (!L || !R) return;
    for (const s of SIDES) handles[s]!.setCursor(Math.min(c[s][0], counts[s] - 1));
    if (embedded) handles[currentRef.current]!.scrollToLine(c[currentRef.current][0], { align: 'center' });
    else scroller?.makeVisible(currentRef.current === 'left' ? 0 : 1, [c.left, c.right], animate);
  };
  useImperativeHandle(p.api, () => ({
    position() {
      const s = currentRef.current;
      return { ranges: chunks.map((c) => c[s]), line: handles[s]?.cursorLine() ?? 0, lastLine: counts[s] - 1 };
    },
    goTo(i, animate = true) {
      const c = chunks[i < 0 ? chunks.length + i : i];
      if (c) jump(c, animate);
    },
    scrollToLine(side, line) {
      handles[side]?.scrollToLine(line);
    },
    focus: () => handles[currentRef.current]?.focus(),
    switchSide() {
      const from = currentRef.current;
      const to = other(from);
      const line = transfer(chunks, from, handles[from]?.cursorLine() ?? 0);
      handles[to]?.setCursor(line, handles[from] ? columnOf(handles[from]!.view) : 0);
      handles[to]?.focus();
    },
    caret() {
      const side = currentRef.current;
      const line = handles[side]?.cursorLine() ?? 0;
      return { side, line, source: side === 'right' ? line : transfer(chunks, 'left', line) };
    },
    editor: () => handles[currentRef.current],
    target() {
      const s = currentRef.current;
      return { left: s === 'left' ? selectedLines('left') : [], right: s === 'right' ? selectedLines('right') : [], counts };
    },
    selected: selectedChunks,
    apply,
    canApply,
    hintRect() {
      const v = handles[currentRef.current]?.view;
      return v ? caretRect(v) : null;
    },
  }));

  // 首次显示某文件：定位到指定行，否则第一处（或最后一处）差异。
  const positioned = useRef('');
  useEffect(() => {
    if (!scroller || !L || !R || data.pending || positioned.current === doc.key) return;
    positioned.current = doc.key;
    if (embedded) return;
    if (p.line !== undefined) R.scrollToLine(p.line);
    else {
      const c = p.start === 'last' ? chunks[chunks.length - 1] : chunks[0];
      if (c) jump(c, false);
    }
  }, [scroller, L, R, data.pending, doc.key]);

  const notice = useMemo<ReadOnlyNotice>(() => ({ text: tr('This view is read-only.', '此视图为只读。') }), []);
  const lockable = { left: doc.file.left.editable, right: doc.file.right.editable };
  const unlockNotice = useMemo<ReadOnlyNotice>(() => ({ ...notice, action: tr('Enable editing', '启用编辑'), onAction: () => latest.current.unlock?.() }), [notice]);
  const ready = useMemo(() => {
    const make = (side: Side) => (h: CodeEditorHandle | null) => setHandles((s) => (s[side] === h ? s : { ...s, [side]: h }));
    return { left: make('left'), right: make('right') };
  }, []);

  const editor = (side: Side) => (
    <CodeEditor
      value={texts[side]}
      docKey={`${doc.key}|${side}`}
      fileName={side === 'left' ? (doc.file.oldPath ?? doc.file.path) : doc.file.path}
      ariaLabel={`${doc.file[side].title} ${doc.file.path}`}
      mirrored={side === 'left'}
      readOnly={!editable[side]}
      readOnlyNotice={p.unlock && lockable[side] ? unlockNotice : notice}
      caretRow={false}
      autoHeight={embedded}
      lineNumbers={view.showLineNumbers}
      showWhitespace={view.showWhitespaces}
      showIndentGuides={view.showIndentGuides}
      softWrap={view.softWraps}
      lineMarks={marks[side].lines}
      inlineMarks={marks[side].inline}
      stripes={marks[side].stripes}
      spacers={spacers[side]}
      gutters={gutters[side]}
      folds={{ model: folds, side: side === 'left' ? 0 : 1 }}
      extensions={extensions[side]}
      onChange={change[side]}
      onReady={ready[side]}
      onContextMenu={(e, h) => {
        setCurrent(side);
        currentRef.current = side;
        caretToPointer(h.view, e);
        p.onMenu(e, side);
      }}
      onFocusChange={(f) => {
        if (f) {
          setCurrent(side);
          currentRef.current = side;
          const h = handlesRef.current[side];
          if (h) p.onCaret(side, h.cursorLine(), columnOf(h.view));
        }
        p.onFocus?.(f);
      }}
    />
  );

  return (
    <div className="diff-side">
      {!embedded && (
        <div className="diff-titles">
          <SideTitle side="left" title={doc.file.left} state={state} readOnly={!editable.left} />
          <div className="diff-titles-gap" />
          <SideTitle side="right" title={doc.file.right} state={state} readOnly={!editable.right} local={local} />
        </div>
      )}
      <div className="diff-side-body">
        {editor('left')}
        <DiffDivider left={L?.view ?? null} right={R?.view ?? null} chunks={divider} folds={{ model: folds, leftSide: 0, rightSide: 1 }} scroller={embedded ? null : scroller} />
        {editor('right')}
      </div>
    </div>
  );
}

/** 光标行换算到对侧：差异之外精确对应，差异之内按偏移并限制在块内。 */
export function transfer(chunks: readonly Pick<Chunk, 'left' | 'right'>[], from: Side, line: number): number {
  const to = other(from);
  let delta = 0;
  for (const c of chunks) {
    const [s, e]: LineRange = c[from];
    if (line < s) break;
    if (line < e) return Math.min(c[to][0] + line - s, Math.max(c[to][0], c[to][1] - 1));
    delta = c[to][1] - e;
  }
  return Math.max(0, line + delta);
}

/** 光标行在屏幕上的矩形；滚出视口时贴边。 */
export function caretRect(v: CodeEditorHandle['view']): DOMRect {
  const line = v.state.doc.lineAt(v.state.selection.main.head).number - 1;
  const box = v.scrollDOM.getBoundingClientRect();
  const top = lineTop(v, line) - v.scrollDOM.scrollTop + box.top;
  const bottom = lineBottom(v, line) - v.scrollDOM.scrollTop + box.top;
  const y = Math.min(Math.max(top, box.top), box.bottom - 30);
  const content = v.contentDOM.getBoundingClientRect();
  return new DOMRect(Math.max(content.left, box.left), y, Math.min(box.width, 260), Math.max(1, Math.min(bottom, box.bottom) - y));
}
