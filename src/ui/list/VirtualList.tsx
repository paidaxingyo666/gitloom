/**
 * 固定行高的虚拟列表：选择、键盘、快速搜索、右键。VirtualTable 与 Tree 都建立在它之上。
 *
 * 性能约定：renderRow 与 source 的引用保持稳定（useCallback / useMemo），
 * 这样滚动和选择变化只会重渲受影响的行。
 */
import {
  memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, useId,
  type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref,
} from 'react';
import { flushSync } from 'react-dom';
import { isMac } from '@/platform';
import type { Matcher } from './matcher';
import { arraySource, type RowSource } from './rowSource';
import { useRowHeight } from './rowHeight';
import { isScaled, makeScale, maxVirtual, toPhysical, toVirtual, visibleWindow } from './scrollScale';
import {
  clampSelection, emptySelection, extendTo, firstSelected, fromRows, isRowSelected, selectAllRows, selectRow, selectedCount, toggleRow, type RowSelection,
} from './selection';
import { useSpeedSearch } from './speedSearch';
import './list.css';

export interface RowState {
  selected: boolean;
  /** 键盘焦点行。 */
  lead: boolean;
  /** 快速搜索打开时用于高亮。 */
  matcher: Matcher | null;
}

export type SelectReason = 'mouse' | 'keyboard' | 'search' | 'context';

export interface ListContextMenuEvent {
  /** 屏幕坐标，用于定位菜单。 */
  x: number;
  y: number;
  /** 空白处为 null。 */
  row: number | null;
}

export interface VirtualListHandle {
  focus(): void;
  /** 滚动使该行可见。center 用于跳转类操作。 */
  scrollToRow(row: number, align?: 'nearest' | 'center' | 'start'): void;
  /** 当前可见（不含预渲染）的行区间，半开。 */
  visibleRange(): [number, number];
  /** 首个可见行及其被遮住的像素，用于数据变化后恢复滚动位置。 */
  scrollAnchor(): { row: number; offset: number };
  restoreScroll(a: { row: number; offset: number }): void;
  openSpeedSearch(initial?: string): void;
  root(): HTMLDivElement | null;
}

export interface VirtualListProps<T> {
  source: RowSource<T> | readonly T[];
  /** item 未加载时为 undefined，应画占位。 */
  renderRow: (item: T | undefined, index: number, state: RowState) => ReactNode;
  rowClass?: (item: T | undefined, index: number) => string | undefined;
  /** 附加到行元素上的属性（aria 等）。 */
  rowAttrs?: (item: T | undefined, index: number) => Record<string, string | number | boolean | undefined>;
  /** 缺省用 --row-height。 */
  rowHeight?: number;
  /** 决定 aria 角色、内边距与平台专用导航键。 */
  kind?: 'list' | 'table' | 'tree';
  selection?: RowSelection;
  defaultSelection?: RowSelection;
  onSelectionChange?: (s: RowSelection, reason: SelectReason) => void;
  /** 默认 true。 */
  multi?: boolean;
  /** 在首行按上键跳到末行，反之亦然（IDEA 默认开启）。 */
  cyclic?: boolean;
  /** 按住拖动扩展选择；树与可拖放的列表应关闭。默认 table/list 开启。 */
  dragSelect?: boolean;
  /** 双击或 Enter。 */
  onActivate?: (index: number, via: 'mouse' | 'keyboard') => void;
  onContextMenu?: (e: ListContextMenuEvent) => void;
  /** 在内置按键之前调用；preventDefault 后内置处理跳过。 */
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  /** 返回 true 表示已处理（例如点中图元素），不再改变选择。 */
  onRowMouseDown?: (index: number, e: MouseEvent) => boolean | void;
  onRowClick?: (index: number, e: MouseEvent) => void;
  /** 可见区变化（含首次）。 */
  onVisibleRangeChange?: (from: number, to: number) => void;
  /** 提供即启用快速搜索。 */
  speedSearchText?: (index: number) => string | undefined;
  /** 没有行时居中显示。 */
  empty?: ReactNode;
  /** 内容超宽时横向滚动，默认只在树中开启。 */
  horizontalScroll?: boolean;
  /** 随内容横向滚动、固定在顶部的表头，占用 height 像素。 */
  stickyHeader?: { height: number; node: ReactNode };
  /** 固定在视口上、与列对齐的浮层（列宽手柄）。 */
  overlay?: (viewportHeight: number) => ReactNode;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  ariaAttrs?: Record<string, string | number | boolean | undefined>;
  id?: string;
  autoFocus?: boolean;
  /** 传给根元素的 data-* 属性，例如 data-context、data-tool-window-focus。 */
  dataAttrs?: Record<`data-${string}`, string | boolean | undefined>;
  handleRef?: Ref<VirtualListHandle>;
}

/** 行的 top 相对该块起点计算，避免超大列表的坐标超过浏览器布局上限。 */
const BLOCK = 20_000;
const PADDING = { list: 4, tree: 4, table: 0 };
const ROLE = { list: ['listbox', 'option'], table: ['grid', 'row'], tree: ['tree', 'treeitem'] } as const;

const noopSubscribe = () => () => {};
const zero = () => 0;

export function VirtualList<T>(p: VirtualListProps<T>) {
  const kind = p.kind ?? 'list';
  const autoHeight = useRowHeight();
  const rowHeight = p.rowHeight ?? autoHeight;
  const multi = p.multi ?? true;
  const cyclic = p.cyclic ?? true;
  const autoId = useId();
  const id = p.id ?? autoId;
  const source: RowSource<T> = useMemo(() => (Array.isArray(p.source) ? arraySource(p.source as T[]) : (p.source as RowSource<T>)), [p.source]);
  const version = useSyncExternalStore(source.subscribe ?? noopSubscribe, source.version ?? zero);
  const count = source.count;

  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [inner, setInner] = useState<RowSelection>(p.defaultSelection ?? emptySelection);
  const selection = clampSelection(p.selection ?? inner, count);
  const latest = useRef({ p, selection, count });
  latest.current = { p, selection, count };

  const headerH = p.stickyHeader?.height ?? 0;
  const pad = PADDING[kind];
  const lead = headerH + pad;
  const [viewport, setViewport] = useState(0);
  const total = lead + count * rowHeight + pad;
  const scale = makeScale(total, viewport);
  const scaled = isScaled(scale);
  const geo = useRef({ scale, rowHeight, lead, headerH });
  geo.current = { scale, rowHeight, lead, headerH };

  /** 内容坐标的滚动位置；压缩滚动时物理位置精度不够，以它为准。 */
  const top = useRef(0);
  const expectedPhysical = useRef(0);
  const [win, setWin] = useState<[number, number]>([0, 0]);
  const winRef = useRef(win);
  const reported = useRef('');

  const placeLayer = useCallback((from: number) => {
    const g = geo.current;
    if (!layer.current || !scroller.current) return;
    const base = Math.floor(from / BLOCK) * BLOCK;
    const y = g.lead + base * g.rowHeight + (isScaled(g.scale) ? scroller.current.scrollTop - top.current : 0);
    layer.current.style.top = `${y}px`;
  }, []);

  const refresh = useCallback(
    (sync: boolean) => {
      const el = scroller.current;
      if (!el) return;
      const g = geo.current;
      const n = latest.current.count;
      if (!isScaled(g.scale)) top.current = el.scrollTop;
      else if (Math.abs(el.scrollTop - expectedPhysical.current) > 1) {
        top.current = toVirtual(g.scale, el.scrollTop);
        expectedPhysical.current = el.scrollTop;
      }
      const overscan = Math.max(8, Math.ceil(240 / g.rowHeight));
      const next = visibleWindow(Math.max(0, top.current - g.lead), g.scale.viewport, g.rowHeight, n, overscan);
      placeLayer(next[0]);
      if (next[0] !== winRef.current[0] || next[1] !== winRef.current[1]) {
        winRef.current = next;
        // 同一帧内提交，拖动滚动条大跨度跳转时不会露出空白。
        if (sync) flushSync(() => setWin(next));
        else setWin(next);
      }
      const [a, b] = visibleRows();
      const key = `${a}:${b}:${n}`;
      if (key !== reported.current) {
        reported.current = key;
        latest.current.p.onVisibleRangeChange?.(a, b);
        sourceRef.current.ensure?.(a, b);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [placeLayer],
  );
  const sourceRef = useRef(source);
  sourceRef.current = source;

  function visibleRows(): [number, number] {
    const g = geo.current;
    const n = latest.current.count;
    const y = top.current;
    const from = Math.max(0, Math.min(n, Math.floor((y - pad) / g.rowHeight)));
    return [from, Math.max(from, Math.min(n, Math.ceil((y + g.scale.viewport - g.lead) / g.rowHeight)))];
  }

  const setTop = useCallback(
    (v: number, sync = true) => {
      const g = geo.current;
      const el = scroller.current;
      if (!el) return;
      top.current = Math.max(0, Math.min(maxVirtual(g.scale), v));
      el.scrollTop = toPhysical(g.scale, top.current);
      expectedPhysical.current = el.scrollTop;
      refresh(sync);
    },
    [refresh],
  );

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      const h = el.clientHeight;
      geo.current.scale = { ...geo.current.scale, viewport: h };
      setViewport(h);
      refresh(false);
    };
    measure();
    const onScroll = () => refresh(true);
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [refresh]);

  useLayoutEffect(() => {
    reported.current = '';
    refresh(false);
  }, [count, rowHeight, lead, source, refresh]);

  // 压缩滚动时滚轮按真实像素移动，否则每格会跳过成倍的行。
  useEffect(() => {
    const el = scroller.current;
    if (!scaled || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !e.deltaY) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? geo.current.rowHeight : e.deltaMode === 2 ? el.clientHeight : 1;
      el.scrollLeft += e.deltaX * unit;
      setTop(top.current + e.deltaY * unit);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scaled, setTop]);

  const reveal = useCallback(
    (row: number, align: 'nearest' | 'center' | 'start' = 'nearest', sync = true) => {
      const g = geo.current;
      if (row < 0 || row >= latest.current.count) return;
      const y = pad + row * g.rowHeight;
      const visible = g.scale.viewport - g.headerH;
      if (align === 'start') return setTop(y, sync);
      if (align === 'center') {
        const inView = y >= top.current && y + g.rowHeight <= top.current + visible;
        if (!inView) setTop(y - (visible - g.rowHeight) / 2, sync);
        return;
      }
      if (y < top.current) setTop(row === 0 ? 0 : y, sync);
      else if (y + g.rowHeight > top.current + visible) setTop(y + g.rowHeight - visible + (row === latest.current.count - 1 ? pad : 0), sync);
    },
    [pad, setTop],
  );

  const select = useCallback((s: RowSelection, reason: SelectReason) => {
    latest.current.selection = s;
    if (latest.current.p.selection === undefined) setInner(s);
    latest.current.p.onSelectionChange?.(s, reason);
  }, []);

  const speed = useSpeedSearch({
    rootRef: root,
    enabled: !!p.speedSearchText,
    count,
    getText: (i) => p.speedSearchText?.(i),
    current: () => latest.current.selection.lead,
    onSelect: (i) => {
      select(selectRow(i), 'search');
      reveal(i, 'center');
    },
    onSelectAll: multi ? (rows) => select(fromRows(rows, latest.current.selection.lead), 'search') : undefined,
  });

  useImperativeHandle(
    p.handleRef,
    (): VirtualListHandle => ({
      focus: () => root.current?.focus({ preventScroll: true }),
      // 句柄可能在布局副作用中被调用，那时不能 flushSync；普通更新同样赶在绘制前完成。
      scrollToRow: (row, align) => reveal(row, align, false),
      visibleRange: visibleRows,
      scrollAnchor: () => {
        const y = Math.max(0, top.current - pad);
        const row = Math.floor(y / geo.current.rowHeight);
        return { row, offset: y - row * geo.current.rowHeight };
      },
      restoreScroll: (a) => setTop(pad + a.row * geo.current.rowHeight + a.offset, false),
      openSpeedSearch: speed.open,
      root: () => root.current,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reveal, setTop, speed.open, pad],
  );

  useEffect(() => {
    if (p.autoFocus) root.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rowAt = (clientY: number): number => {
    const r = scroller.current!.getBoundingClientRect();
    const y = clientY - r.top;
    if (y < headerH) return -1;
    const row = Math.floor((y + top.current - lead) / rowHeight);
    return row >= 0 && row < count ? row : -1;
  };

  const move = (row: number, e: KeyboardEvent) => {
    if (!latest.current.count) return;
    const s = latest.current.selection;
    select(e.shiftKey && multi ? extendTo(s, row, false) : selectRow(row), 'keyboard');
    reveal(row);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (speed.handleKeyDown(e)) return;
    if (e.nativeEvent.isComposing) return;
    p.onKeyDown?.(e);
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || (target !== root.current && target.closest('input:not(.ss-field input), textarea, select, button, a, [contenteditable=true]'))) return;
    const { selection: s, count: n } = latest.current;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const emacs = isMac && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey ? { KeyN: 'ArrowDown', KeyP: 'ArrowUp' }[e.code] : undefined;
    const key = emacs ?? e.key;
    const other = !emacs && (isMac ? e.ctrlKey : e.metaKey);
    if (other) return;
    const page = Math.max(1, Math.floor((geo.current.scale.viewport - headerH) / rowHeight) - 1);
    const cur = s.lead;
    let row = -1;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const down = key === 'ArrowDown';
      const toEnd = (kind === 'table' && !isMac && mod) || (kind === 'list' && isMac && e.altKey && !mod);
      if (toEnd) row = down ? n - 1 : 0;
      else if (mod || e.altKey) return;
      else if (cur < 0) row = down ? 0 : n - 1;
      else {
        row = cur + (down ? 1 : -1);
        // 按住不放时停在两端，松开再按才循环。
        if (row < 0 || row >= n) row = cyclic && !e.repeat && !e.shiftKey ? (row + n) % n : cur;
      }
    } else if (e.altKey) return;
    else if (key === 'Home') row = 0;
    else if (key === 'End') row = n - 1;
    else if (key === 'PageDown' && !mod) row = Math.min(n - 1, Math.max(0, cur) + page);
    else if (key === 'PageUp' && !mod) row = Math.max(0, cur - page);
    else if (e.code === 'KeyA' && mod && !e.shiftKey && multi) {
      e.preventDefault();
      if (n) select(selectAllRows(s, n), 'keyboard');
      return;
    } else if (key === 'Enter' && !mod && !e.shiftKey && p.onActivate) {
      const at = isRowSelected(s, cur) ? cur : firstSelected(s);
      if (at < 0) return;
      e.preventDefault();
      p.onActivate(at, 'keyboard');
      return;
    } else if ((key === 'ContextMenu' || (key === 'F10' && e.shiftKey)) && p.onContextMenu) {
      e.preventDefault();
      menuKeyAt.current = Date.now();
      const r = scroller.current!.getBoundingClientRect();
      const at = cur >= 0 && cur < n ? cur : -1;
      if (at >= 0) reveal(at);
      const y = at >= 0 ? r.top + lead + (at + 1) * rowHeight - top.current : r.top + headerH;
      p.onContextMenu({ x: r.left + 40, y, row: at >= 0 ? at : null });
      return;
    } else return;
    if (row < 0 || !n) return;
    e.preventDefault();
    move(row, e);
  };
  const menuKeyAt = useRef(0);

  /** 在多选内按下：可能是拖放起点，松开时才收缩为单选。 */
  const pendingSingle = useRef(-1);
  const lastDown = useRef(-1);

  const onMouseDown = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('.ss-box')) return;
    if (!t.closest('input, textarea, select')) root.current?.focus({ preventScroll: true });
    if (t.closest('[data-no-select]')) return;
    pendingSingle.current = -1;
    const row = rowAt(e.clientY);
    // 点在滚动条上不算点中行。
    const sc = scroller.current!;
    const r = sc.getBoundingClientRect();
    if (row < 0 || e.clientX - r.left >= sc.clientWidth || e.clientY - r.top >= sc.clientHeight) return;
    if (p.onRowMouseDown?.(row, e)) return;
    const s = latest.current.selection;
    const contextClick = e.button === 2 || (isMac && e.button === 0 && e.ctrlKey);
    if (contextClick) {
      if (!isRowSelected(s, row)) select(selectRow(row), 'context');
      return;
    }
    if (e.button !== 0) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (multi && e.shiftKey) {
      // 阻止浏览器按 Shift 选中文字。
      e.preventDefault();
      select(extendTo(s, row, mod), 'mouse');
    } else if (multi && mod) select(toggleRow(s, row), 'mouse');
    else if (isRowSelected(s, row) && selectedCount(s) > 1) pendingSingle.current = row;
    else select(selectRow(row), 'mouse');
    if (e.detail === 1) lastDown.current = row;
    if (multi && !mod && !e.shiftKey && (p.dragSelect ?? kind !== 'tree')) startDragSelect(row, e.clientY);
  };

  const startDragSelect = (from: number, y0: number) => {
    let y = y0;
    let active = false;
    let raf = 0;
    const step = () => {
      const r = scroller.current?.getBoundingClientRect();
      if (!r) return stop();
      const { count: n, selection: s } = latest.current;
      const d = y < r.top + headerH ? y - r.top - headerH : y > r.bottom ? y - r.bottom : 0;
      if (d) setTop(top.current + Math.max(-60, Math.min(60, d)));
      const at = Math.max(0, Math.min(n - 1, Math.floor((Math.max(headerH, Math.min(r.height - 1, y - r.top)) + top.current - lead) / rowHeight)));
      if (at !== s.lead) {
        pendingSingle.current = -1;
        select(extendTo({ ...s, anchor: from }, at), 'mouse');
      }
      raf = requestAnimationFrame(step);
    };
    const onMove = (m: globalThis.MouseEvent) => {
      y = m.clientY;
      if (!active && Math.abs(y - y0) > 4) {
        active = true;
        step();
      }
    };
    const stop = () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
  };

  const onClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-no-select], .ss-box')) return;
    const row = rowAt(e.clientY);
    if (row < 0) return;
    if (pendingSingle.current === row) select(selectRow(row), 'mouse');
    pendingSingle.current = -1;
    p.onRowClick?.(row, e);
  };

  const onDoubleClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-no-select], .ss-box')) return;
    const row = rowAt(e.clientY);
    if (row >= 0 && row === lastDown.current) p.onActivate?.(row, 'mouse');
  };

  const onContextMenu = (e: MouseEvent) => {
    if (!p.onContextMenu || (e.target as HTMLElement).closest('input, textarea')) return;
    e.preventDefault();
    // Windows 上菜单键在松开时还会再派发一次原生事件。
    if (Date.now() - menuKeyAt.current < 1000 && e.button !== 2) return;
    const row = rowAt(e.clientY);
    if (row >= 0 && !isRowSelected(latest.current.selection, row)) select(selectRow(row), 'context');
    p.onContextMenu({ x: e.clientX, y: e.clientY, row: row < 0 ? null : row });
  };

  const [from, to] = [Math.min(win[0], count), Math.min(win[1], count)];
  const base = Math.floor(win[0] / BLOCK) * BLOCK;
  const rows: ReactNode[] = [];
  for (let i = from; i < to; i++) {
    const selected = isRowSelected(selection, i);
    rows.push(
      <Row
        key={i}
        id={`${id}-${i}`}
        role={ROLE[kind][1]}
        index={i}
        count={count}
        item={source.get(i)}
        top={(i - base) * rowHeight}
        height={rowHeight}
        selected={selected}
        joinPrev={selected && i > 0 && isRowSelected(selection, i - 1)}
        joinNext={selected && isRowSelected(selection, i + 1)}
        lead={selection.lead === i}
        matcher={speed.matcher}
        render={p.renderRow as RenderAny}
        rowClass={p.rowClass as RowClassAny}
        rowAttrs={p.rowAttrs as RowAttrsAny}
      />,
    );
  }
  void version;

  const hscroll = p.horizontalScroll ?? kind === 'tree';
  const width = useContentWidth(hscroll, scroller, `${from}:${to}:${version}`, p.source, p.renderRow);

  useLayoutEffect(() => placeLayer(winRef.current[0]));

  return (
    <div
      ref={root}
      id={id}
      className={`vl vl-${kind}${p.className ? ` ${p.className}` : ''}`}
      style={p.style}
      role={ROLE[kind][0]}
      tabIndex={0}
      aria-label={p.ariaLabel}
      aria-multiselectable={multi || undefined}
      aria-activedescendant={selection.lead >= from && selection.lead < to ? `${id}-${selection.lead}` : undefined}
      aria-rowcount={kind === 'table' ? count : undefined}
      {...p.ariaAttrs}
      {...p.dataAttrs}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onBlur={(e) => {
        speed.handleBlur(e.relatedTarget);
        if ((e.relatedTarget as Element | null)?.closest('[role=menu]')) keepActiveDuringMenu(root.current!);
      }}
    >
      <div ref={scroller} className={hscroll ? 'vl-scroll vl-hscroll' : 'vl-scroll'} role="presentation" tabIndex={-1}>
        <div className="vl-space" role="presentation" style={{ height: count || headerH ? Math.max(scale.physical, headerH) : 0, minWidth: width }}>
          {p.stickyHeader && (
            <div className="vl-header" style={{ height: headerH }}>
              {p.stickyHeader.node}
            </div>
          )}
          {p.overlay && <div className="vl-overlay">{p.overlay(viewport)}</div>}
          <div ref={layer} className="vl-layer" role="presentation">
            {rows}
          </div>
        </div>
      </div>
      {count === 0 && p.empty !== undefined && <div className="vl-empty">{p.empty}</div>}
      {speed.box}
    </div>
  );
}

/** 右键菜单拿走焦点期间，选中行仍保持激活色（IDEA 的菜单不转移焦点）。 */
function keepActiveDuringMenu(el: HTMLElement) {
  el.setAttribute('data-active', '');
  const done = () => {
    // 菜单关闭时焦点先落到 body 再还给触发者，等一个任务再判断。
    setTimeout(() => {
      if (document.activeElement?.closest('[role=menu]')) return;
      el.removeAttribute('data-active');
      document.removeEventListener('focusin', done);
      document.removeEventListener('focusout', done);
    });
  };
  document.addEventListener('focusin', done);
  document.addEventListener('focusout', done);
}

/** 横向滚动宽度取已渲染行的最大值，只增不减；数据或列宽变化时重新测量。 */
function useContentWidth(enabled: boolean, scroller: { current: HTMLDivElement | null }, key: string, ...reset: unknown[]): number | undefined {
  const [w, setW] = useState(0);
  const lastReset = useRef(reset);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!enabled || !el) return;
    const changed = reset.some((r, i) => r !== lastReset.current[i]);
    lastReset.current = reset;
    let need = 0;
    // 行是绝对定位且铺满容器，逐行取内容的自然宽度，避免读到已被撑开的容器宽。
    for (const row of el.querySelectorAll<HTMLElement>('.vl-layer > .vl-row > .vl-content')) need = Math.max(need, row.scrollWidth);
    need = need > el.clientWidth ? need : 0;
    setW((old) => (changed ? need : Math.max(old, need)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, ...reset]);
  return enabled && w ? w : undefined;
}

type RenderAny = (item: unknown, index: number, state: RowState) => ReactNode;
type RowClassAny = ((item: unknown, index: number) => string | undefined) | undefined;
type RowAttrsAny = ((item: unknown, index: number) => Record<string, string | number | boolean | undefined>) | undefined;

interface RowProps {
  id: string;
  role: string;
  index: number;
  count: number;
  item: unknown;
  top: number;
  height: number;
  selected: boolean;
  joinPrev: boolean;
  joinNext: boolean;
  lead: boolean;
  matcher: Matcher | null;
  render: RenderAny;
  rowClass: RowClassAny;
  rowAttrs: RowAttrsAny;
}

const Row = memo(function Row(p: RowProps) {
  let cls = 'vl-row';
  if (p.selected) cls += ' vl-selected';
  if (p.joinPrev) cls += ' vl-join-prev';
  if (p.joinNext) cls += ' vl-join-next';
  if (p.lead) cls += ' vl-lead';
  const extra = p.rowClass?.(p.item, p.index);
  if (extra) cls += ` ${extra}`;
  return (
    <div
      id={p.id}
      role={p.role}
      className={cls}
      style={{ top: p.top, height: p.height }}
      aria-selected={p.selected}
      aria-rowindex={p.role === 'row' ? p.index + 1 : undefined}
      aria-posinset={p.role === 'option' ? p.index + 1 : undefined}
      aria-setsize={p.role === 'option' ? p.count : undefined}
      {...p.rowAttrs?.(p.item, p.index)}
    >
      {p.render(p.item, p.index, { selected: p.selected, lead: p.lead, matcher: p.matcher })}
    </div>
  );
});
