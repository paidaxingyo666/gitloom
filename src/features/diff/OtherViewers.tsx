/** 单侧文本、二进制与图片、冲突文件的三栏只读查看器。 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { ContentPayload, LineRange, MergeChunk } from '@/api/contract';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { Banner, Spinner, confirm, cx } from '@/ui';
import { CodeEditor, type CodeEditorHandle, DiffDivider, type DiffColor, type DividerChunk, type InlineMark, type LineMark, SyncScroller } from '@/ui/editor';
import { SideTitle } from './SideTitle';
import { caretRect } from './SideViewer';
import type { Triple } from './doc';
import { type Side, countLines, isEmpty, lineStarts, other } from './model';
import { caretToPointer, columnOf, leaveKeys, onCaret, useAnnotateGutter, useFolds } from './shared';
import type { ViewSettings } from './settings';
import type { ViewerApi, ViewerProps } from './viewer';

// ── 单侧文本 ──

/** 新增或删除的文件：整个文件是一处差异。 */
export function OnesideViewer(p: ViewerProps & { side: Side }) {
  const { doc, state, view, side, editable, embedded } = p;
  const latest = useRef(p);
  latest.current = p;
  const [handle, setHandle] = useState<CodeEditorHandle | null>(null);
  const { text } = state[side]!;
  const n = useMemo(() => countLines(lineStarts(text)), [text]);
  const type: DiffColor = side === 'left' ? 'deleted' : 'added';
  const plain = view.highlightPolicy === 'none';
  const marks = useMemo<LineMark[]>(() => (plain ? [] : [{ range: [0, n], type }]), [n, type, plain]);
  const annotate = useAnnotateGutter(doc.file[side], !!p.annotate?.on[side], () => p.annotate?.toggle(side, false));
  const gutters = useMemo(() => (annotate ? [annotate] : []), [annotate]);
  const extensions = useMemo(
    () => [onCaret((line, column) => latest.current.onCaret(side, line, column)), p.onLeave ? leaveKeys((d) => latest.current.onLeave!(d)) : []],
    [side, !!p.onLeave],
  );
  useEffect(() => p.onFolds?.(null), []);
  useImperativeHandle(p.api, () => ({
    position: () => ({ ranges: [[0, n]], line: handle?.cursorLine() ?? 0, lastLine: n - 1 }),
    goTo: () => handle?.scrollToLine(0, { align: 'start' }),
    scrollToLine: (_s, line) => handle?.scrollToLine(line),
    focus: () => handle?.focus(),
    caret: () => ({ side, line: handle?.cursorLine() ?? 0, source: handle?.cursorLine() ?? 0 }),
    editor: () => handle,
    target: () => ({ left: [], right: [], counts: { left: 0, right: 0 } }),
    selected: () => [],
    apply: () => {},
    canApply: () => false,
    hintRect: () => (handle ? caretRect(handle.view) : null),
  }));
  useEffect(() => {
    if (handle && p.line !== undefined && side === 'right') handle.scrollToLine(p.line);
  }, [handle, doc.key]);
  const notice = useMemo(
    () => ({ text: tr('This view is read-only.', '此视图为只读。'), ...(p.unlock ? { action: tr('Enable editing', '启用编辑'), onAction: () => latest.current.unlock?.() } : null) }),
    [!!p.unlock],
  );
  return (
    <div className="diff-unified">
      {!embedded && <div className="diff-titles"><SideTitle side={side} title={doc.file[side]} state={state} readOnly={!editable[side]} /></div>}
      <div className={cx('diff-one-note', `diff-one-note--${type}`)}>{side === 'left' ? tr('Content removed', '内容已删除') : tr('Content added', '内容已新增')}</div>
      <div className="diff-unified-body">
        <CodeEditor
          value={text}
          docKey={`${doc.key}|one`}
          fileName={doc.file.path}
          ariaLabel={doc.file.path}
          readOnly={!editable[side]}
          readOnlyNotice={notice}
          caretRow={false}
          autoHeight={embedded}
          lineNumbers={view.showLineNumbers}
          showWhitespace={view.showWhitespaces}
          showIndentGuides={view.showIndentGuides}
          softWrap={view.softWraps}
          lineMarks={marks}
          gutters={gutters}
          extensions={extensions}
          onChange={(t) => doc.edit(side, t)}
          onReady={setHandle}
          onContextMenu={(e, h) => {
            caretToPointer(h.view, e);
            p.onMenu(e, side);
          }}
          onFocusChange={(f) => {
            if (f && handle) p.onCaret(side, handle.cursorLine(), columnOf(handle.view));
            p.onFocus?.(f);
          }}
        />
      </div>
    </div>
  );
}

// ── 二进制与图片 ──

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function BinaryPane({ payload }: { payload: ContentPayload }) {
  const [dim, setDim] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const image = payload.imageDataUrl && !failed;
  return (
    <div className="diff-bin-pane">
      <div className="diff-bin-body">
        {image ? (
          <img
            src={payload.imageDataUrl}
            alt=""
            draggable={false}
            onLoad={(e) => setDim({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            onError={() => setFailed(true)}
          />
        ) : (
          <span className="secondary">{tr('Binary file', '二进制文件')}</span>
        )}
      </div>
      <div className="diff-bin-info secondary">
        {[image && dim && `${dim.w}×${dim.h}`, size(payload.size)].filter(Boolean).join('  ')}
      </div>
    </div>
  );
}

export const copyText = (source: Side) => (source === 'left' ? tr('Copy Content to Right', '将内容复制到右侧') : tr('Copy Content to Left', '将内容复制到左侧'));

/** writable：该侧是可以整体替换的工作区文件。 */
export function BinaryViewer({ doc, state, api, editable, writable, embedded }: Pick<ViewerProps, 'doc' | 'state' | 'api' | 'editable' | 'embedded'> & { writable: Record<Side, boolean> }) {
  const L = state.left!.payload;
  const R = state.right!.payload;
  const box = useRef<HTMLDivElement>(null);
  const both = L.exists && R.exists;
  const canCopy = (source: Side) => both && writable[other(source)] && L.hash !== R.hash && !state[source]!.payload.submoduleCommit && !state[source]!.payload.isSymlink;
  const copy = async (source: Side) => {
    const to = other(source);
    const ok = await confirm({
      title: copyText(source),
      message: tr(`The content of ${doc.file.path} will be replaced. This cannot be undone.`, `${doc.file.path} 的内容将被替换，且无法撤销。`),
      okText: tr('Replace', '替换'),
      danger: true,
    });
    if (!ok) return;
    try {
      const file = doc.file[to].ref as { root: string; path: string };
      await rpc('content.copy', { from: doc.file[source].ref, file: { root: file.root, path: file.path }, expectedHash: state[to]!.payload.hash });
      await doc.load();
    } catch (e) {
      notifyError(tr('Cannot Copy File', '无法复制文件'), e);
    }
    box.current?.focus();
  };
  useImperativeHandle(api, () => ({ ...NO_NAVIGATION, focus: () => box.current?.focus(), copySide: (s) => (canCopy(s) ? () => void copy(s) : null) }));
  return (
    <div className="diff-bin" ref={box} tabIndex={-1}>
      {!embedded && (
        <div className="diff-titles">
          {L.exists && <SideTitle side="left" title={doc.file.left} state={state} readOnly={!editable.left} />}
          {R.exists && <SideTitle side="right" title={doc.file.right} state={state} readOnly={!editable.right} />}
        </div>
      )}
      {!both && <div className={cx('diff-one-note', `diff-one-note--${L.exists ? 'deleted' : 'added'}`)}>{L.exists ? tr('Content removed', '内容已删除') : tr('Content added', '内容已新增')}</div>}
      <div className="diff-bin-panes">
        {L.exists && <BinaryPane key={`l${L.hash}`} payload={L} />}
        {both && <div className="diff-bin-gap" />}
        {R.exists && <BinaryPane key={`r${R.hash}`} payload={R} />}
      </div>
    </div>
  );
}

/** 没有可导航内容的查看器。 */
export const NO_NAVIGATION: ViewerApi = {
  position: () => ({ ranges: [], line: 0, lastLine: 0 }),
  goTo() {},
  scrollToLine() {},
  focus() {},
  caret: () => ({ side: 'right', line: 0, source: 0 }),
  editor: () => null,
  target: () => ({ left: [], right: [], counts: { left: 0, right: 0 } }),
  selected: () => [],
  apply() {},
  canApply: () => false,
  hintRect: () => null,
};

// ── 三栏只读 ──

export type ThreeMode = 'all' | 'leftMiddle' | 'middleRight' | 'leftRight';
type Col = 'left' | 'base' | 'right';

const COLOR: Record<MergeChunk['type'], DiffColor> = { inserted: 'added', deleted: 'deleted', modified: 'modified', conflict: 'conflict' };

interface Pane {
  chunks: { ranges: LineRange[]; type: DiffColor; on: boolean[]; inner: (LineRange[] | null)[] }[];
}

export function ThreeWayViewer({ merge, view, mode, api, onCount, docId, start, onFolds }: { merge: Triple; view: ViewSettings; mode: ThreeMode; api: ViewerProps['api']; onCount(n: number, conflicts: number): void; docId: string; start: ViewerProps['start']; onFolds?: ViewerProps['onFolds'] }) {
  const cols: Col[] = mode === 'leftMiddle' ? ['left', 'base'] : mode === 'middleRight' ? ['base', 'right'] : mode === 'leftRight' ? ['left', 'right'] : ['left', 'base', 'right'];
  const texts: Record<Col, string> = { left: merge.left.text, base: merge.base.text, right: merge.right.text };
  const [data, setData] = useState<Pane | null>(null);
  const [error, setError] = useState<string | null>(null);
  const options = { ignorePolicy: view.ignorePolicy, highlightPolicy: view.highlightPolicy };
  const colKey = cols.join();

  useEffect(() => {
    let alive = true;
    const run = async (): Promise<Pane> => {
      if (mode === 'all') {
        const list = await rpc('diff.compare3', { left: texts.left, base: texts.base, right: texts.right, options });
        return {
          chunks: list.map((c) => ({
            ranges: [c.left, c.base, c.right], type: COLOR[c.type], on: [c.leftChanged, true, c.rightChanged],
            inner: c.inner ? [c.inner.left, c.inner.base, c.inner.right] : [null, null, null],
          })),
        };
      }
      const list = await rpc('diff.compare', { left: texts[cols[0]], right: texts[cols[1]], options });
      return {
        chunks: list.map((c) => ({
          ranges: [c.left, c.right], type: isEmpty(c.left) ? 'added' : isEmpty(c.right) ? 'deleted' : 'modified', on: [true, true],
          inner: c.inner ? [c.inner.map((i) => i.left), c.inner.map((i) => i.right)] : [null, null],
        })),
      };
    };
    setError(null);
    run().then(
      (d) => alive && setData(d),
      (e) => {
        if (!alive) return;
        setData({ chunks: [] });
        const err = toRpcError(e);
        setError(err.code === 'tooBig' ? tr('Unable to calculate diff. File is too big and there are too many changes.', '无法计算差异：文件过大且更改过多。') : err.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [texts.left, texts.base, texts.right, mode, view.ignorePolicy, view.highlightPolicy]);

  // 模式切换后列数先变，旧结果的列数对不上，等新结果。
  const chunks = data && (!data.chunks.length || data.chunks[0].ranges.length === cols.length) ? data.chunks : NO_CHUNKS;
  useEffect(() => {
    if (data) onCount(chunks.length, chunks.filter((c) => c.type === 'conflict').length);
  }, [chunks]);

  const starts = useMemo(() => cols.map((c) => lineStarts(texts[c])), [colKey, texts.left, texts.base, texts.right]);
  const marks = useMemo(
    () =>
      cols.map((_, i) => {
        const lines: LineMark[] = [];
        const inline: InlineMark[] = [];
        for (const c of chunks) {
          if (!c.on[i]) continue;
          const inner = c.inner[i];
          lines.push({ range: c.ranges[i], type: c.type, editor: inner ? 'faded' : 'full' });
          for (const [s, e] of inner ?? []) inline.push({ from: starts[i][c.ranges[i][0]] + s, to: starts[i][c.ranges[i][0]] + e, type: c.type });
        }
        return { lines, inline };
      }),
    [chunks, starts],
  );
  const ranges = useMemo(() => chunks.map((c) => c.ranges), [chunks]);
  const folds = useFolds(`${docId}|three|${colKey}`, ranges, starts.map(countLines), view, !!data);
  useEffect(() => onFolds?.(folds), [folds]);

  // 切换比较对象时留下的编辑器会复用，句柄按列保存而不是按位置。
  const [handles, setHandles] = useState<Record<Col, CodeEditorHandle | null>>({ left: null, base: null, right: null });
  const ready = useMemo(() => {
    const make = (c: Col) => (h: CodeEditorHandle | null) => setHandles((s) => ({ ...s, [c]: h }));
    return { left: make('left'), base: make('base'), right: make('right') };
  }, []);
  const shown = cols.map((c) => handles[c]);
  const allReady = shown.every(Boolean);
  const live = useRef({ ranges, sync: view.syncScroll });
  live.current = { ranges, sync: view.syncScroll };
  const [scroller, setScroller] = useState<SyncScroller | null>(null);
  useEffect(() => {
    if (!allReady) return;
    const s = new SyncScroller(shown.map((h) => h!.view), {
      pairs: (i) => live.current.ranges.map((r) => ({ left: r[i], right: r[i + 1] })),
      enabled: () => live.current.sync,
    });
    setScroller(s);
    return () => {
      s.destroy();
      setScroller(null);
    };
  }, [allReady, colKey, handles]);

  const currentCol = useRef<Col>('right');
  if (!cols.includes(currentCol.current)) currentCol.current = cols[cols.length - 1];
  const current = () => cols.indexOf(currentCol.current);
  const jump = (i: number, animate: boolean) => {
    const c = chunks[i < 0 ? chunks.length + i : i];
    if (!c) return;
    shown.forEach((h, k) => h?.setCursor(c.ranges[k][0]));
    scroller?.makeVisible(current(), c.ranges, animate);
  };
  const focused = () => shown[current()] ?? null;
  useImperativeHandle(api, () => ({
    ...NO_NAVIGATION,
    position: () => ({ ranges: chunks.map((c) => c.ranges[current()]), line: focused()?.cursorLine() ?? 0, lastLine: countLines(starts[current()]) - 1 }),
    goTo: (i, animate = true) => jump(i, animate),
    focus: () => focused()?.focus(),
    switchSide() {
      currentCol.current = cols[(current() + 1) % cols.length];
      focused()?.focus();
    },
    editor: focused,
    hintRect: () => (focused() ? caretRect(focused()!.view) : null),
  }));
  const positioned = useRef('');
  useEffect(() => {
    if (!scroller || !data || !chunks.length || positioned.current === docId) return;
    positioned.current = docId;
    jump(start === 'last' ? -1 : 0, false);
  }, [scroller, chunks]);

  const title = merge.titles;
  const dividerOf = (i: number): DividerChunk[] => chunks.filter((c) => c.on[i] && c.on[i + 1]).map((c) => ({ left: c.ranges[i], right: c.ranges[i + 1], type: c.type }));
  const dividers = useMemo(() => cols.slice(1).map((_, i) => dividerOf(i)), [chunks]);
  const notice = useMemo(() => ({ text: tr('This view is read-only.', '此视图为只读。') }), []);
  return (
    <div className="diff-side">
      {error && <Banner type="warning">{error}</Banner>}
      <div className="diff-titles">
        {cols.map((c, i) => (
          <div key={c} className="diff-title" data-side={c}>
            {i > 0 && <span className="diff-title-gap" />}
            <span className="ellipsis">{title[c]}</span>
          </div>
        ))}
      </div>
      <div className="diff-side-body">
        {cols.flatMap((c, i) => [
          i > 0 && (
            <DiffDivider
              key={`d${i}`}
              left={shown[i - 1]?.view ?? null}
              right={shown[i]?.view ?? null}
              chunks={dividers[i - 1] ?? []}
              folds={{ model: folds, leftSide: i - 1, rightSide: i }}
              scroller={scroller}
              wheelTarget={i}
            />
          ),
          <CodeEditor
            key={c}
            value={texts[c]}
            docKey={`${docId}|${c}`}
            fileName={merge.path}
            ariaLabel={`${title[c]} ${merge.path}`}
            readOnly
            readOnlyNotice={notice}
            mirrored={i === 0}
            caretRow={false}
            lineNumbers={view.showLineNumbers}
            showWhitespace={view.showWhitespaces}
            showIndentGuides={view.showIndentGuides}
            softWrap={view.softWraps}
            lineMarks={marks[i]?.lines}
            inlineMarks={marks[i]?.inline}
            stripes={marks[i]?.lines}
            folds={{ model: folds, side: i }}
            onReady={ready[c]}
            onFocusChange={(f) => f && (currentCol.current = c)}
          />,
        ])}
      </div>
    </div>
  );
}

const NO_CHUNKS: Pane['chunks'] = [];

/** 载入较慢时才出现的进度，避免切换文件时闪烁。 */
export function LateSpinner() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShow(true), 200);
    return () => clearTimeout(t);
  }, []);
  return show ? <div className="diff-center"><Spinner size={32} /></div> : null;
}
