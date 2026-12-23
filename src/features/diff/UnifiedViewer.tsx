/** 统一查看器：两侧合成一份文本，删除行在前、新增行在后；只有主侧的行可以编辑。 */
import { invertedEffects, isolateHistory } from '@codemirror/commands';
import { EditorState, StateEffect, Text, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LineRange } from '@/api/contract';
import { shortcutText } from '@/actions/registry';
import { tr } from '@/i18n';
import { CodeEditor, type CodeEditorHandle, type GutterSlot, type InlineMark, type LineMark, type ReadOnlyNotice, rangeY } from '@/ui/editor';
import { SideTitle } from './SideTitle';
import { acceptText, caretRect } from './SideViewer';
import { type Chunk, type Side, isEmpty, lineIncluded, lineStarts, other, runs, splitLines, touchesLines } from './model';
import { caretToPointer, checkModel, checkSlots, columnOf, leaveKeys, onCaret, useAnnotateGutter, useFolds, useSteadySlots } from './shared';
import { type Unified, buildUnified, editableSpan, fromUnified, sideLine, spliceRows, toUnified, unifiedRange, unifiedRanges } from './unified';
import { type ViewerProps, localContext } from './viewer';

type Rows = Pick<Unified, 'left' | 'right'>;

/**
 * 主侧文本的撤销历史。统一文本随时被重建，逐字的编辑器历史没有意义：文本变化都不记入编辑器历史，
 * 每步只留一个标记，撤销命令（快捷键或系统菜单）弹出标记时再恢复主侧文本。
 */
interface History {
  undo: string[];
  redo: string[];
  time: number;
}

const UNDO_GROUP_MS = 500;
const historyMark = StateEffect.define<null>();
const historyBridge = [
  EditorState.transactionExtender.of((tr) => (tr.docChanged ? { annotations: Transaction.addToHistory.of(false) } : null)),
  invertedEffects.of((tr) => tr.effects.filter((e) => e.is(historyMark))),
];

export function UnifiedViewer(p: ViewerProps) {
  const { doc, state, view, data, editable, embedded } = p;
  const latest = useRef(p);
  latest.current = p;
  const [handle, setHandle] = useState<CodeEditorHandle | null>(null);
  const handleRef = useRef(handle);
  handleRef.current = handle;
  const master: Side = doc.file.left.editable && !doc.file.right.editable ? 'left' : 'right';
  const canEdit = editable[master];
  const texts = { left: state.left!.text, right: state.right!.text };

  // 重新比较完成前沿用旧的合成文本，用户正在键入的内容已在编辑器里。
  const built = useRef<{ key: string; stamp: object | null; u: Unified }>({ key: '', stamp: null, u: EMPTY });
  if (built.current.key !== doc.key || (data.fresh && built.current.stamp !== data.stamp))
    built.current = { key: doc.key, stamp: data.fresh ? data.stamp : null, u: buildUnified(texts.left, texts.right, data.fresh ? data.chunks : [], master) };
  const u = built.current.u;
  const rows = useRef<Rows>(u);
  const [edited, setEdited] = useState(false);
  /** 合成文本与行映射对应两侧的当前内容。 */
  const fresh = data.fresh && !edited && built.current.stamp === data.stamp;

  // ── 重建后保持光标 ──
  const caret = useRef<{ side: Side; line: number; column: number } | null>(null);
  useLayoutEffect(() => {
    rows.current = u;
    setEdited(false);
    const h = handleRef.current;
    const c = caret.current;
    if (h && c && h.view.hasFocus && h.view.state.selection.main.empty) {
      const line = toUnified(u, c.side, c.line);
      if (line !== h.cursorLine()) h.view.dispatch({ selection: { anchor: Math.min(h.view.state.doc.line(line + 1).from + c.column, h.view.state.doc.line(line + 1).to) } });
    }
  }, [u]);

  // ── 编辑 ──
  const history = useRef<History>({ undo: [], redo: [], time: 0 });
  const text = useRef(texts[master]);
  text.current = texts[master];
  /** 本查看器最后写入的主侧文本。 */
  const own = useRef({ key: doc.key, text: texts[master] });
  // 历史存的是整份文本：换了文件，或外部改动载入后，再恢复旧文本就会盖掉新内容。
  useLayoutEffect(() => {
    if (own.current.key === doc.key && own.current.text === texts[master]) return;
    own.current = { key: doc.key, text: texts[master] };
    history.current = { undo: [], redo: [], time: 0 };
  }, [doc.key, texts[master]]);
  const put = useCallback((next: string, now: boolean) => {
    const { doc } = latest.current;
    text.current = next;
    own.current = { key: doc.key, text: next };
    doc.edit(master, next, now);
  }, [master]);

  const write = useCallback((next: string, now: boolean, group: boolean) => {
    const h = history.current;
    const t = Date.now();
    if (!group || t - h.time > UNDO_GROUP_MS || !h.undo.length) {
      h.undo.push(text.current);
      handleRef.current?.view.dispatch({ effects: historyMark.of(null), annotations: isolateHistory.of('full') });
    }
    if (h.undo.length > 200) h.undo.shift();
    h.redo = [];
    h.time = group ? t : 0;
    put(next, now);
  }, [put]);
  const step = (from: 'undo' | 'redo') => {
    const h = history.current;
    const next = h[from].pop();
    if (next === undefined || !latest.current.editable[master]) return;
    h[from === 'undo' ? 'redo' : 'undo'].push(text.current);
    h.time = 0;
    put(next, true);
  };

  const extensions = useMemo(() => {
    const lineSpan = (s: EditorState, from: number, to: number) => [s.doc.lineAt(from).number - 1, s.doc.lineAt(to).number - 1] as const;
    return [
      historyBridge,
      // 删除块与跨越差异边界的编辑一律拒绝。
      EditorState.transactionFilter.of((tr) => {
        if (!tr.docChanged || tr.annotation(Transaction.userEvent) === 'external') return tr;
        let ok = true;
        tr.changes.iterChanges((a, b) => {
          const [l1, l2] = lineSpan(tr.startState, a, b);
          if (editableSpan(rows.current, master, l1, l2) < 0) ok = false;
        });
        return ok ? tr : [];
      }),
      EditorView.updateListener.of((up) => {
        for (const t of up.transactions) {
          if (t.effects.some((e) => e.is(historyMark))) {
            if (t.isUserEvent('undo')) step('undo');
            else if (t.isUserEvent('redo')) step('redo');
          }
          if (!t.docChanged || t.annotation(Transaction.userEvent) === 'external') continue;
          const before = t.startState.doc;
          const starts = lineStarts(text.current);
          const edits: { at: number; to: number; insert: string; l1: number; l2: number; count: number }[] = [];
          t.changes.iterChanges((a, b, _c, _d, ins) => {
            const [l1, l2] = lineSpan(t.startState, a, b);
            const base = starts[editableSpan(rows.current, master, l1, l2)];
            const from = base + a - before.line(l1 + 1).from;
            edits.push({ at: from, to: from + b - a, insert: ins.toString(), l1, l2, count: ins.lines });
          });
          let next = text.current;
          let r = rows.current;
          for (const e of edits.reverse()) {
            next = next.slice(0, e.at) + e.insert + next.slice(e.to);
            r = spliceRows(r, master, e.l1, e.l2, e.count);
          }
          rows.current = r;
          setEdited(true);
          write(next, false, edits.length === 1 && edits[0].insert.length <= 1);
        }
      }),
      onCaret((line, column) => {
        const pos = fromUnified(rows.current, line, 'right');
        caret.current = { ...pos, column };
        latest.current.onCaret(pos.side, pos.line, column);
      }),
      p.onLeave ? leaveKeys((d) => latest.current.onLeave!(d)) : [],
    ];
  }, [master, write, !!p.onLeave]);

  const apply = useCallback((source: Side, append: boolean, list?: Chunk[]) => {
    const { data, editable, state } = latest.current;
    const target = other(source);
    if (!editable[target] || target !== master || !data.fresh) return;
    const chosen = (list ?? selectedChunks()).filter((c) => !c.skipped && !c.partial && !c.damaged && (!append || !isEmpty(c[source])));
    if (!chosen.length) return;
    const src = splitLines(state[source]!.text);
    const out = splitLines(state[target]!.text);
    for (const c of [...chosen].reverse()) out.splice(append ? c[target][1] : c[target][0], append ? 0 : c[target][1] - c[target][0], ...src.slice(...c[source]));
    write(out.join('\n'), true, false);
  }, [master, write]);

  const selectedChunks = (): Chunk[] => {
    const lines = handleRef.current?.selectedLines() ?? [];
    const n = rows.current.left.length;
    return built.current.u.chunks.filter((c) => touchesLines(unifiedRange(c), lines, n)).map((c) => c.chunk);
  };

  // ── 标记 ──
  const starts = useMemo(() => lineStarts(u.text), [u]);
  const marks = useMemo(() => marksOf(u, starts, data.selection), [u, data.selection]);
  const ranges = useMemo(() => unifiedRanges(u), [u]);
  const folds = useFolds(`${doc.key}|unified`, ranges, [u.left.length], view, !data.pending);
  useEffect(() => p.onFolds?.(folds), [folds]);

  // ── 装订线 ──
  const local = localContext(p);
  const annotated: Side = p.annotate?.on.right || !p.annotate?.on.left ? 'right' : 'left';
  const annotate = useAnnotateGutter(doc.file[annotated], !!p.annotate?.on[annotated], () => p.annotate?.toggle(annotated, false));
  const slots = useMemo(() => {
    if (!fresh) return null;
    const out: GutterSlot[] = [];
    if (local) {
      const model = checkModel(local, data.local!.byHunk, data.chunks);
      // 纯删除块在右侧没有行，复选框放在删除块首行。
      const lead = new Map<number, number>();
      for (const c of u.chunks) if (c.chunk.lead && !c.chunk.partial) lead.set(isEmpty(c.added) ? c.removed[0] : c.added[0], c.chunk.right[0]);
      const locate = (line: number) => (u.left[line] >= 0 && u.right[line] >= 0 ? null : fromUnified(u, line, 'right'));
      out.push(...checkSlots(local, model, locate, (line) => lead.get(line) ?? null, 'unified'));
    }
    if (canEdit) {
      const at = new Map(u.chunks.filter(({ chunk: c }) => !c.skipped && !c.partial && !c.damaged).map((c) => [unifiedRange(c)[0], c.chunk]));
      // 源在左为撤销本次修改，源在右为接受新内容。
      const source = other(master);
      const text = source === 'left' ? (doc.file.right.ref.kind === 'index' ? acceptText(p, 'left') : tr('Revert', '还原')) : acceptText(p, 'right');
      const sc = shortcutText(source === 'left' ? 'diff.acceptLeft' : 'diff.acceptRight');
      out.push({
        id: 'unified-apply',
        className: 'diff-g-arrow',
        width: 18,
        cell: (line) => (at.has(line) ? { key: 'apply', icon: source === 'left' ? 'revertChange' : 'checked', role: 'button', title: sc ? `${text}\n${sc}` : text } : null),
        onClick({ line }) {
          const c = at.get(line);
          if (c) apply(source, false, [c]);
        },
      });
    }
    return out;
  }, [u, fresh, data.selection, canEdit]);
  const steady = useSteadySlots(slots, rows.current.left.length, doc.key);
  const gutters = useMemo(() => (annotate ? [mapAnnotate(annotate, u, annotated, state[annotated]!.text), ...steady] : steady), [u, annotate, annotated, steady]);

  const numbers = useMemo(
    () =>
      view.showLineNumbers
        ? [
            { id: 'old', number: (l: number) => plus(rows.current.left[l]), max: splitLines(texts.left).length },
            { id: 'new', number: (l: number) => plus(rows.current.right[l]), max: splitLines(texts.right).length },
          ]
        : false,
    [u, edited, texts[master], view.showLineNumbers],
  );

  // ── 导航 ──
  const jump = (i: number) => {
    const c = u.chunks[i < 0 ? u.chunks.length + i : i];
    if (!c || !handle) return;
    const r = unifiedRange(c);
    handle.setCursor(r[0]);
    if (embedded) return handle.scrollToLine(r[0], { align: 'center' });
    const v = handle.view;
    // 等折叠展开后的高度量好再滚动；定位规则与并排视图一致。
    const place = () => {
      const y = rangeY(v, r);
      const h = v.scrollDOM.clientHeight;
      const lh = v.defaultLineHeight;
      const size = y.bottom - y.top + lh;
      const shift = 4 * lh + size <= h ? Math.min(h - 2 * lh - size, h / 3) : 2 * lh;
      v.scrollDOM.scrollTop = Math.max(0, y.top - shift);
    };
    place();
    v.requestMeasure({ read: () => null, write: place });
  };
  useImperativeHandle(p.api, () => ({
    position: () => ({ ranges: u.chunks.map(unifiedRange), line: handle?.cursorLine() ?? 0, lastLine: rows.current.left.length - 1 }),
    goTo: jump,
    scrollToLine: (side, line) => handle?.scrollToLine(toUnified(rows.current, side, line)),
    focus: () => handle?.focus(),
    caret() {
      const line = handle?.cursorLine() ?? 0;
      const pos = fromUnified(rows.current, line, master);
      const at = pos.side === master ? pos : { side: master, line: sideLine(rows.current, line, master) };
      return { ...at, source: sideLine(rows.current, line, 'right') };
    },
    editor: () => handle,
    target() {
      const sel = handle?.selectedLines() ?? [];
      const out = { left: [] as LineRange[], right: [] as LineRange[] };
      // 相等行两侧都有，不属于任何改动，跳过。
      for (const [s, e] of sel)
        for (let l = s; l < Math.max(e, s + 1); l++) {
          const [a, b] = [rows.current.left[l], rows.current.right[l]];
          if (a >= 0 && b < 0) out.left.push([a, a + 1]);
          else if (b >= 0 && a < 0) out.right.push([b, b + 1]);
        }
      return { ...out, counts: { left: splitLines(texts.left).length, right: splitLines(texts.right).length } };
    },
    selected: selectedChunks,
    apply,
    canApply: (source) => other(source) === master && canEdit && fresh,
    hintRect: () => (handle ? caretRect(handle.view) : null),
  }));

  const positioned = useRef('');
  useEffect(() => {
    if (!handle || data.pending || !data.fresh || positioned.current === doc.key) return;
    positioned.current = doc.key;
    if (embedded) return;
    if (p.line !== undefined) handle.scrollToLine(toUnified(u, 'right', p.line));
    else jump(p.start === 'last' ? -1 : 0);
  }, [handle, data.pending, data.fresh, doc.key]);

  const notice = useMemo<ReadOnlyNotice>(
    () => ({ text: tr('This view is read-only.', '此视图为只读。'), ...(p.unlock ? { action: tr('Enable editing', '启用编辑'), onAction: () => latest.current.unlock?.() } : null) }),
    [!!p.unlock],
  );
  return (
    <div className="diff-unified">
      {!embedded && (
        <div className="diff-titles diff-titles-stacked">
          <SideTitle side="left" title={doc.file.left} state={state} readOnly={master === 'left' ? !canEdit : true} />
          <SideTitle side="right" title={doc.file.right} state={state} readOnly={master === 'right' ? !canEdit : true} local={local} />
        </div>
      )}
      <div className="diff-unified-body">
        <CodeEditor
          value={u.text}
          docKey={`${doc.key}|unified`}
          fileName={doc.file.path}
          ariaLabel={doc.file.path}
          readOnly={!canEdit}
          readOnlyNotice={notice}
          caretRow={false}
          autoHeight={embedded}
          lineNumbers={numbers}
          showWhitespace={view.showWhitespaces}
          showIndentGuides={view.showIndentGuides}
          softWrap={view.softWraps}
          lineMarks={marks.lines}
          inlineMarks={marks.inline}
          stripes={marks.stripes}
          gutters={gutters}
          folds={{ model: folds, side: 0 }}
          extensions={extensions}
          onReady={setHandle}
          onContextMenu={(e, h) => {
            caretToPointer(h.view, e);
            p.onMenu(e, fromUnified(rows.current, h.cursorLine(), 'right').side);
          }}
          onFocusChange={(f) => {
            if (f && handle) {
              const pos = fromUnified(rows.current, handle.cursorLine(), 'right');
              p.onCaret(pos.side, pos.line, columnOf(handle.view));
            }
            p.onFocus?.(f);
          }}
        />
      </div>
    </div>
  );
}

const EMPTY: Unified = { text: '', left: [0], right: [0], chunks: [] };
const plus = (n: number) => (n >= 0 ? n + 1 : null);

/** 统一视图只用删除、新增两色。 */
function marksOf(u: Unified, starts: readonly number[], sel: Parameters<typeof lineIncluded>[0]) {
  const lines: LineMark[] = [];
  const inline: InlineMark[] = [];
  const stripes: { range: LineRange; type: 'added' | 'deleted' }[] = [];
  let prevEnd = -1;
  for (const { chunk: c, removed, added } of u.chunks) {
    const parts = [
      { side: 'left' as const, range: removed, type: 'deleted' as const },
      { side: 'right' as const, range: added, type: 'added' as const },
    ].filter((x) => !isEmpty(x.range));
    parts.forEach(({ side, range, type }, i) => {
      if (c.partial) for (const r of runs(range, (l) => lineIncluded(sel, side, u[side][l]))) lines.push({ range: r.range, type, gutter: r.on ? 'full' : 'faded' });
      else
        lines.push({
          range,
          type,
          editor: c.skipped ? 'none' : c.inner ? 'faded' : 'full',
          gutter: c.excluded ? 'faded' : 'full',
          ...(c.excluded ? { border: 'solid' as const } : null),
          ...(i === 0 && prevEnd === range[0] ? { separatorBefore: true } : null),
        });
      stripes.push({ range, type });
      if (c.inner && !c.skipped && !c.partial) for (const f of c.inner) inline.push({ from: starts[range[0]] + f[side][0], to: starts[range[0]] + f[side][1], type });
    });
    prevEnd = added[1];
  }
  return { lines, inline, stripes };
}

/** 注解列按某一侧的行号取内容，另一侧独有的行留空。 */
function mapAnnotate(g: GutterSlot, u: Unified, side: Side, text: string): GutterSlot {
  const to = (line: number) => u[side][line] ?? -1;
  // 注解按编辑器文档映射行号，这里给它看该侧的全文；悬停改动标记会错位，因此不派发。
  const state = { doc: Text.of(splitLines(text)) };
  const as = (view: EditorView) => ({ state, dom: view.dom, dispatch() {} }) as unknown as EditorView;
  return {
    ...g,
    cell: (line, ctx) => (to(line) < 0 ? null : g.cell(to(line), { ...ctx, view: as(ctx.view) })),
    onClick: g.onClick && ((e) => void (to(e.line) >= 0 && g.onClick!({ ...e, line: to(e.line), view: as(e.view) }))),
    onContextMenu: g.onContextMenu && ((e) => void (to(e.line) >= 0 && g.onContextMenu!({ ...e, line: to(e.line), view: as(e.view) }))),
    onHover: g.onHover && ((e) => g.onHover!(e && to(e.line) >= 0 ? { ...e, line: to(e.line), view: as(e.view) } : null)),
  };
}
