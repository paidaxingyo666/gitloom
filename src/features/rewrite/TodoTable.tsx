/**
 * 交互式变基的提交表：图形列 + 主题列。编辑消息时该行会变高，因此没有用固定行高的 VirtualList，
 * 而是自己按“一处额外高度”计算可见窗口。
 */
import { memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, Ref } from 'react';
import type { Hash } from '@/api/contract';
import { formatShortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { setUiState, useUiState } from '@/state/settings';
import { Icon, cx, isIme } from '@/ui';
import { CommitMessageEditor } from '@/ui/editor';
import { extendTo, Highlight, isRowSelected, selectAllRows, selectedRows, selectRow, toggleRow, useRowHeight, useSpeedSearch } from '@/ui/list';
import type { RowSelection } from '@/ui/list';
import { subjectOf } from './squashMessage';
import { isRoot, messageOf } from './todoModel';
import type { MessageOf, Todo, TodoRow } from './todoModel';

export interface TodoTableHandle {
  focus(): void;
  reveal(row: number): void;
}

interface Props {
  todo: Todo;
  original: MessageOf;
  selection: RowSelection;
  onSelection: (s: RowSelection) => void;
  /** 正在编辑消息的提交。 */
  editing: Hash | null;
  /** 双击主题。 */
  onEdit: (row: number) => void;
  onEditDone: (message: string) => void;
  /** 请求取消编辑；dirty 时由外部确认。 */
  onEditCancel: (dirty: boolean) => void;
  onDrop: (rows: number[], gap: number) => void;
  onMenu: (x: number, y: number) => void;
  ref?: Ref<TodoTableHandle>;
}

const EDITOR_KEY = 'rewrite.rewordHeight';
const EDITOR_DEFAULT = 128;
const EDITOR_MIN = 72;
const OVERSCAN = 8;

type NodeKind = 'commit' | 'double' | 'edit' | 'child' | 'drop';

const kindOf = (t: Todo, i: number): NodeKind => (t[i].root ? 'child' : t[i].action === 'drop' ? 'drop' : t[i].action === 'edit' ? 'edit' : isRoot(t, i) ? 'double' : 'commit');

export function TodoTable(p: Props) {
  const { todo, selection } = p;
  const rowH = useRowHeight();
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const [savedH] = useUiState(EDITOR_KEY, EDITOR_DEFAULT);
  const [editH, setEditH] = useState(savedH);
  const [drag, setDrag] = useState<{ gap: number } | null>(null);
  const editRow = p.editing ? todo.findIndex((r) => r.hash === p.editing) : -1;
  const extra = editRow >= 0 ? editH - rowH : 0;
  const topOf = (i: number) => i * rowH + (editRow >= 0 && i > editRow ? extra : 0);
  const total = topOf(todo.length);
  const text = (i: number) => subjectOf(messageOf(todo[i], p.original));

  const reveal = (row: number) => {
    const el = scroller.current;
    if (!el || row < 0) return;
    const top = topOf(row);
    const bottom = top + (row === editRow ? editH : rowH);
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
  };
  useImperativeHandle(p.ref, () => ({ focus: () => root.current?.focus({ preventScroll: true }), reveal }));

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (editRow >= 0) reveal(editRow);
    // 只在开始编辑时滚动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.editing]);

  const select = (s: RowSelection) => {
    p.onSelection(s);
    reveal(s.lead);
  };
  const search = useSpeedSearch({
    rootRef: root,
    enabled: editRow < 0,
    count: todo.length,
    getText: text,
    current: () => selection.lead,
    onSelect: (i) => select(selectRow(i)),
    onSelectAll: (rows) => p.onSelection({ ...selection, ranges: rows.map((r) => [r, r + 1] as const) }),
  });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editRow >= 0 || isIme(e.nativeEvent)) return;
    // Alt+字母是动作快捷键；macOS 上 Option 还会产生特殊字符，不能进入快速搜索。
    if (!e.altKey && search.handleKeyDown(e)) return;
    const n = todo.length;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (!n || e.altKey) return;
    if (mod && e.code === 'KeyA') {
      e.preventDefault();
      return p.onSelection(selectAllRows(selection, n));
    }
    const page = Math.max(1, Math.floor(view.height / rowH) - 1);
    const lead = selection.lead;
    const to = { ArrowDown: lead + 1, ArrowUp: lead < 0 ? n - 1 : lead - 1, Home: 0, End: n - 1, PageDown: lead + page, PageUp: lead - page }[e.key];
    if (to === undefined || mod) return;
    e.preventDefault();
    let row = to;
    // IDEA 的表格默认首尾循环。
    if (!e.shiftKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) row = (to + n) % n;
    row = Math.max(0, Math.min(n - 1, row));
    select(e.shiftKey ? extendTo(selection, row) : selectRow(row));
  };

  const rowAt = (clientY: number) => {
    const el = scroller.current!;
    const y = clientY - el.getBoundingClientRect().top + el.scrollTop;
    return Math.max(0, Math.min(todo.length, Math.round(y / rowH)));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>, i: number) => {
    if (editRow >= 0 || (e.button !== 0 && e.button !== 2)) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const ctx = e.button === 2 || (isMac && e.ctrlKey);
    root.current!.focus({ preventScroll: true });
    if (ctx) {
      if (!isRowSelected(selection, i)) p.onSelection(selectRow(i));
      return;
    }
    if (e.shiftKey) return p.onSelection(extendTo(selection, i, mod));
    if (mod) return p.onSelection(toggleRow(selection, i));
    // 按在已选中的多行上可能是要拖动整组，松开时才收拢选择。
    const keep = isRowSelected(selection, i);
    const rows = keep ? selectedRows(selection) : [i];
    if (!keep) p.onSelection(selectRow(i));
    const startY = e.clientY;
    const el = scroller.current!;
    let gap: number | null = null;
    let lastY = startY;
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      gap = rowAt(lastY);
      setDrag({ gap });
    };
    const move = (m: PointerEvent) => {
      lastY = m.clientY;
      if (gap === null) {
        if (Math.abs(m.clientY - startY) < 5) return;
        timer = setInterval(() => {
          const r = el.getBoundingClientRect();
          const dy = lastY < r.top + rowH ? -rowH / 2 : lastY > r.bottom - rowH ? rowH / 2 : 0;
          if (!dy) return;
          el.scrollTop += dy;
          update();
        }, 60);
      }
      update();
    };
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      clearInterval(timer);
      setDrag(null);
      if (!commit) return;
      if (gap !== null) p.onDrop(rows, gap);
      else if (keep) p.onSelection(selectRow(i));
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (k: globalThis.KeyboardEvent) => {
      if (k.key !== 'Escape' || gap === null) return;
      k.preventDefault();
      k.stopPropagation();
      cancel();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
  };

  let from = Math.max(0, Math.floor(view.top / rowH) - OVERSCAN);
  if (editRow >= 0 && from > editRow) from = Math.max(editRow, Math.floor((view.top - extra) / rowH) - OVERSCAN);
  const to = Math.min(todo.length, Math.ceil((view.top + view.height) / rowH) + OVERSCAN);
  const shown: number[] = [];
  for (let i = from; i < to; i++) shown.push(i);
  // 编辑中的行滚出视口也不能卸载，否则会丢失输入。
  if (editRow >= 0 && !shown.includes(editRow)) shown.push(editRow);

  return (
    <div
      ref={root}
      className="rewrite-todo"
      tabIndex={0}
      role="listbox"
      aria-multiselectable="true"
      aria-label={tr('Commits to rebase', '要变基的提交')}
      aria-activedescendant={selection.lead >= 0 ? `rewrite-todo-${selection.lead}` : undefined}
      data-autofocus
      onKeyDown={onKeyDown}
      onBlur={(e) => search.handleBlur(e.relatedTarget)}
    >
      <div ref={scroller} className="rewrite-todo-scroll" onScroll={(e) => setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}>
        <div className="rewrite-todo-space" style={{ height: total }}>
          {shown.map((i) => {
            const r = todo[i];
            const selected = isRowSelected(selection, i);
            return (
              <div
                key={r.hash}
                id={`rewrite-todo-${i}`}
                className={cx('rewrite-row', selected && 'rewrite-row-selected', i === selection.lead && 'rewrite-row-lead')}
                role="option"
                aria-selected={selected}
                data-hash={r.hash}
                data-kind={kindOf(todo, i)}
                style={{ top: topOf(i), height: i === editRow ? editH : rowH }}
                onPointerDown={(e) => onPointerDown(e, i)}
                onDoubleClick={() => editRow < 0 && !r.root && p.onEdit(i)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (editRow < 0) p.onMenu(e.clientX, e.clientY);
                }}
              >
                <Graph kind={kindOf(todo, i)} last={i === todo.length - 1} first={i === 0} height={i === editRow ? editH : rowH} rowH={rowH} />
                {i === editRow ? (
                  <RewordEditor
                    message={messageOf(r, p.original)}
                    height={editH}
                    onHeight={setEditH}
                    onDone={p.onEditDone}
                    onCancel={p.onEditCancel}
                  />
                ) : (
                  <Subject todo={todo} index={i} row={r} text={text(i)} rowH={rowH} matcher={search.matcher} />
                )}
              </div>
            );
          })}
          {drag && <div className="rewrite-drop-line" style={{ top: topOf(drag.gap) }} />}
        </div>
      </div>
      {search.box}
    </div>
  );
}

const Subject = memo(function Subject({ todo, index, row, text, rowH, matcher }: { todo: Todo; index: number; row: TodoRow; text: string; rowH: number; matcher: ReturnType<typeof useSpeedSearch>['matcher'] }) {
  return (
    <>
      {row.root && <ChildEdge first={todo[index - 1]?.hash === row.root} last={todo[index + 1]?.root !== row.root} rowH={rowH} />}
      <span className={cx('rewrite-subject', !row.root && row.action === 'reword' && 'rewrite-subject-reword', !row.root && row.action === 'drop' && 'rewrite-subject-drop')} title={text}>
        <Highlight text={text} ranges={matcher?.match(text)} />
      </span>
    </>
  );
});

const X = 12;
const R = 4;

/** 左列：贯穿的竖线与节点。丢弃项与组内子项只有竖线。 */
const Graph = memo(function Graph({ kind, first, last, height, rowH }: { kind: NodeKind; first: boolean; last: boolean; height: number; rowH: number }) {
  const mid = rowH / 2;
  const own = kind === 'commit' || kind === 'double';
  const gap = kind === 'edit' ? 9 : 0;
  return (
    <span className="rewrite-graph" aria-hidden>
      <svg width={28} height={height}>
        <g className="rewrite-graph-line">
          {!first && <line x1={X} x2={X} y1={0} y2={mid - gap} />}
          {!last && <line x1={X} x2={X} y1={mid + gap} y2={height} />}
        </g>
        {kind === 'double' && (
          <>
            <circle className="rewrite-graph-node" cx={X + R} cy={mid} r={R} />
            <circle className="rewrite-graph-gap" cx={X} cy={mid} r={R + 1.5} />
          </>
        )}
        {own && <circle className="rewrite-graph-node" cx={X} cy={mid} r={R} />}
      </svg>
      {kind === 'edit' && <Icon name="pause" className="rewrite-graph-pause" style={{ top: mid - 8 } as CSSProperties} />}
    </span>
  );
});

/** 子项的缩进连线：第一个子项向上带箭头，指向组根。 */
function ChildEdge({ first, last, rowH }: { first: boolean; last: boolean; rowH: number }) {
  const mid = rowH / 2;
  return (
    <svg className="rewrite-child-edge" width={20} height={rowH} aria-hidden>
      <g className="rewrite-graph-line">
        <line x1={5} x2={5} y1={first ? 5 : 0} y2={last ? mid : rowH} />
        <line x1={5} x2={16} y1={mid} y2={mid} />
      </g>
      {first && <path className="rewrite-graph-node" d="M5 1L9 8H1Z" />}
    </svg>
  );
}

function RewordEditor(p: { message: string; height: number; onHeight: (h: number) => void; onDone: (m: string) => void; onCancel: (dirty: boolean) => void }) {
  const [text, setText] = useState(p.message);
  const latest = useRef({ text, ...p });
  latest.current = { text, ...p };
  useEffect(() => () => setUiState(EDITOR_KEY, latest.current.height), []);
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget;
    const from = { y: e.clientY, h: p.height };
    grip.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => p.onHeight(Math.max(EDITOR_MIN, Math.round(from.h + m.clientY - from.y)));
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', () => grip.removeEventListener('pointermove', move), { once: true });
  };
  return (
    <div
      className="rewrite-reword"
      data-context="commitMessage"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      // 捕获阶段拦下：否则同一次 Mod+Enter 会继续冒泡到对话框并触发“开始变基”。
      onKeyDownCapture={(e) => {
        if (isIme(e.nativeEvent)) return;
        if (e.key === 'Enter' && (isMac ? e.metaKey : e.ctrlKey)) {
          e.preventDefault();
          e.stopPropagation();
          if (text.trim()) p.onDone(text);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          p.onCancel(text !== p.message);
        }
      }}
    >
      <CommitMessageEditor value={text} onChange={setText} autoFocus ariaLabel={tr('Commit message', '提交消息')} className="rewrite-reword-editor" />
      <div className="rewrite-reword-hint">{tr(`Press ${formatShortcut('Mod+Enter')} to apply changes`, `按 ${formatShortcut('Mod+Enter')} 应用更改`)}</div>
      <div className="rewrite-reword-grip" onPointerDown={startResize} />
    </div>
  );
}

