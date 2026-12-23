/** 多列虚拟表格。列宽用 CSS 变量传给各行，调整列宽时不重渲行。 */
import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type MouseEvent, type ReactNode, type Ref,
} from 'react';
import { tr } from '@/i18n';
import { columnWidth, minWidthOf, moveColumn, resizeTarget, visibleColumns, type ColumnSpec, type ColumnState } from './columns';
import { arraySource, type RowSource } from './rowSource';
import { VirtualList, type RowState, type VirtualListHandle, type VirtualListProps } from './VirtualList';
import './table.css';

export interface Column<T> extends ColumnSpec {
  /** 表头文字，也用于列菜单。 */
  title: string;
  render: (item: T, index: number, state: RowState) => ReactNode;
  /** 纯文本：用于自动列宽与复制。 */
  text?: (item: T) => string;
  /** 未加载时的占位，缺省在弹性列显示“正在加载…”。 */
  placeholder?: (index: number) => ReactNode;
  cellClass?: string;
  align?: 'left' | 'right';
  /** 单元格左右内边距之和，用于自动宽度，默认 16。 */
  padding?: number;
}

export interface VirtualTableProps<T> extends Omit<VirtualListProps<T>, 'renderRow' | 'stickyHeader' | 'overlay' | 'kind'> {
  /** 引用须稳定（useMemo）。 */
  columns: readonly Column<T>[];
  columnState?: ColumnState;
  onColumnStateChange?: (s: ColumnState) => void;
  /**
   * full：显示表头文字；invisible：不画表头，但顶部细条可拖动换列、列边界可拖动调宽（提交日志）；
   * none：完全固定。
   */
  header?: 'full' | 'invisible' | 'none';
  /** 在表头上右键，用于列显示菜单。 */
  onHeaderContextMenu?: (e: { x: number; y: number; column: string | null }) => void;
  /** 表体也响应：返回该行内容以取代所有列（例如分组标题行）。 */
  renderFullRow?: (item: T, index: number, state: RowState) => ReactNode | undefined;
  tableRef?: Ref<VirtualListHandle>;
}

const HEADER_HEIGHT = 25;
/** 自动列宽只看前 1000 行。 */
const AUTO_ROWS = 1000;

const cellStyles = new Map<string, CSSProperties>();
const widthVar = (id: string) => `--vt-${id.replace(/[^\w-]/g, '_')}`;
function cellStyle(c: ColumnSpec): CSSProperties {
  const key = `${c.id}|${c.flex}|${minWidthOf(c)}`;
  let s = cellStyles.get(key);
  if (!s) cellStyles.set(key, (s = c.flex ? { flex: '1 1 0', minWidth: minWidthOf(c) } : { flex: 'none', width: `var(${widthVar(c.id)})` }));
  return s;
}

export function VirtualTable<T>(p: VirtualTableProps<T>) {
  const { columns, header = 'full', onColumnStateChange, renderFullRow, onHeaderContextMenu, tableRef, ...rest } = p;
  const [innerState, setInnerState] = useState<ColumnState>({});
  const [dragWidths, setDragWidths] = useState<Record<string, number> | null>(null);
  const [drop, setDrop] = useState<{ id: string; before: string | null } | null>(null);
  const saved = p.columnState ?? innerState;
  const state = useMemo(() => (dragWidths ? { ...saved, widths: { ...saved.widths, ...dragWidths } } : saved), [saved, dragWidths]);
  const save = (s: ColumnState) => {
    if (p.columnState === undefined) setInnerState(s);
    onColumnStateChange?.(s);
  };

  const source: RowSource<T> = useMemo(() => (Array.isArray(p.source) ? arraySource(p.source as T[]) : (p.source as RowSource<T>)), [p.source]);
  const wrap = useRef<HTMLDivElement>(null);
  const auto = useAutoWidths(columns, saved, source, wrap);
  const layoutKey = visibleColumns(columns, saved).map((c) => c.id).join('\u0000');
  // 只有列集合或次序变化才换引用，宽度变化不触发行重渲。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visible = useMemo(() => visibleColumns(columns, saved), [columns, layoutKey]);

  const renderRow = useCallback(
    (item: T | undefined, index: number, rowState: RowState) => {
      const full = item !== undefined ? renderFullRow?.(item, index, rowState) : undefined;
      if (full !== undefined) return <div className="vt-row vt-full">{full}</div>;
      return (
        <div className="vt-row" role="presentation">
          {visible.map((c) => (
            <div key={c.id} role="gridcell" className={`vt-cell${c.align === 'right' ? ' vt-right' : ''}${c.cellClass ? ` ${c.cellClass}` : ''}`} style={cellStyle(c)}>
              {item !== undefined ? c.render(item, index, rowState) : c.placeholder ? c.placeholder(index) : c.flex ? <span className="vl-gray">{tr('Loading…', '正在加载…')}</span> : null}
            </div>
          ))}
        </div>
      );
    },
    [visible, renderFullRow],
  );

  const style: Record<string, string> = {};
  for (const c of visible) if (!c.flex) style[widthVar(c.id)] = `${columnWidth(c, state, auto)}px`;

  const startResize = (e: MouseEvent, border: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = resizeTarget(visible, border);
    if (!target) return;
    const spec = visible.find((c) => c.id === target.id)!;
    const flex = visible.find((c) => c.flex);
    const cells = (e.currentTarget as HTMLElement).closest('.vt-handles, .vt-header')!;
    const flexWidth = flex ? (cells.querySelector<HTMLElement>(`[data-col="${CSS.escape(flex.id)}"]`)?.offsetWidth ?? 0) : Infinity;
    const start = columnWidth(spec, saved, auto);
    // 弹性列不能被挤到最小宽度以下。
    const max = flex ? start + Math.max(0, flexWidth - minWidthOf(flex)) : Infinity;
    const x0 = e.clientX;
    let width = start;
    document.documentElement.classList.add('vt-resizing');
    const move = (m: globalThis.MouseEvent) => {
      width = Math.round(Math.min(max, Math.max(minWidthOf(spec), start + (m.clientX - x0) * target.sign)));
      setDragWidths({ [spec.id]: width });
    };
    const up = () => {
      document.documentElement.classList.remove('vt-resizing');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      setDragWidths(null);
      if (width !== start) save({ ...saved, widths: { ...saved.widths, [spec.id]: width } });
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const autoSize = (e: MouseEvent, border: number) => {
    e.stopPropagation();
    const target = resizeTarget(visible, border);
    if (!target) return;
    const widths = { ...saved.widths };
    delete widths[target.id];
    save({ ...saved, widths });
  };

  const startMove = (e: MouseEvent, col: Column<T>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (col.reorderable === false) return;
    const row = (e.currentTarget as HTMLElement).parentElement!;
    const x0 = e.clientX;
    let before: string | null | undefined;
    const move = (m: globalThis.MouseEvent) => {
      if (before === undefined && Math.abs(m.clientX - x0) < 5) return;
      before = null;
      for (const el of row.querySelectorAll<HTMLElement>('[data-col]')) {
        const r = el.getBoundingClientRect();
        const c = visible.find((v) => v.id === el.dataset.col)!;
        if (c.reorderable !== false && m.clientX < r.left + r.width / 2) {
          before = c.id;
          break;
        }
      }
      // 放回原处不显示插入标记。
      const i = visible.indexOf(col);
      const noop = before === col.id || before === (visible[i + 1]?.id ?? null);
      setDrop(noop ? null : { id: col.id, before });
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      setDrop(null);
      if (before !== undefined && before !== col.id) save(moveColumn(columns, saved, col.id, before));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const cells = (full: boolean) =>
    visible.map((c, i) => (
      <div
        key={c.id}
        data-col={c.id}
        role={full ? 'columnheader' : undefined}
        className={`${full ? 'vt-head' : 'vt-strip'}${c.reorderable === false ? '' : ' vt-movable'}${drop?.before === c.id ? ' vt-drop-before' : ''}${drop && drop.before === null && i === visible.length - 1 ? ' vt-drop-after' : ''}`}
        style={cellStyle(c)}
        onMouseDown={(e) => startMove(e, c)}
        onContextMenu={(e) => headerMenu(e, c.id)}
      >
        {full && <span className="vt-title">{c.title}</span>}
        {resizeTarget(visible, i) && <span className="vt-grip" data-no-select onMouseDown={(e) => startResize(e, i)} onDoubleClick={(e) => autoSize(e, i)} />}
      </div>
    ));

  const headerMenu = (e: MouseEvent, column: string | null) => {
    if (!onHeaderContextMenu) return;
    e.preventDefault();
    e.stopPropagation();
    onHeaderContextMenu({ x: e.clientX, y: e.clientY, column });
  };

  return (
    <div ref={wrap} className="vt" style={style as CSSProperties}>
      <VirtualList
        {...rest}
        kind="table"
        source={source}
        renderRow={renderRow}
        handleRef={tableRef ?? rest.handleRef}
        stickyHeader={
          header === 'full'
            ? {
                height: HEADER_HEIGHT,
                node: (
                  <div className="vt-header" role="row" data-no-select>
                    {cells(true)}
                  </div>
                ),
              }
            : undefined
        }
        overlay={
          header === 'invisible'
            ? (h) => (
                <div className="vt-handles" role="presentation" data-no-select style={{ '--vt-h': `${h}px` } as CSSProperties}>
                  {cells(false)}
                </div>
              )
            : undefined
        }
      />
    </div>
  );
}

/** 对没有指定宽度的列，按已加载的前 1000 行文本测量。只增不减，避免滚动加载时列宽来回跳。 */
function useAutoWidths<T>(columns: readonly Column<T>[], state: ColumnState, source: RowSource<T>, wrap: { current: HTMLElement | null }): Record<string, number> {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const version = useSyncExternalStore(source.subscribe ?? noop, source.version ?? (() => 0));
  const measured = useRef<{ source: unknown; seen: Set<unknown>; key: string }>({ source: null, seen: new Set(), key: '' });
  const wanted = columns.filter((c) => c.text && !c.flex && c.width === undefined && state.widths?.[c.id] === undefined);
  const key = wanted.map((c) => c.id).join('\u0000');
  useEffect(() => {
    if (!wanted.length || !wrap.current) return;
    const m = measured.current;
    const fresh = m.source !== source || m.key !== key;
    if (fresh) measured.current = { source, key, seen: new Set() };
    const seen = measured.current.seen;
    if (seen.size >= AUTO_ROWS) return;
    const ctx = canvas();
    if (!ctx) return;
    const cs = getComputedStyle(wrap.current.querySelector('.vl') ?? wrap.current);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const next: Record<string, number> = {};
    let any = false;
    for (let i = 0; i < Math.min(AUTO_ROWS, source.count); i++) {
      const item = source.get(i);
      if (item === undefined || seen.has(item)) continue;
      seen.add(item);
      any = true;
      for (const c of wanted) next[c.id] = Math.max(next[c.id] ?? 0, Math.ceil(ctx.measureText(c.text!(item)).width) + (c.padding ?? 16) + 1);
    }
    if (any)
      setWidths((old) => {
        const out = { ...old };
        for (const [id, w] of Object.entries(next)) out[id] = fresh ? w : Math.max(old[id] ?? 0, w);
        return out;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, version, key]);
  return widths;
}

const noop = () => () => {};
let shared: CanvasRenderingContext2D | null | undefined;
const canvas = () => (shared === undefined ? (shared = document.createElement('canvas').getContext?.('2d') ?? null) : shared);

/** 复制用：每行把各可见列的文本用空格连接。 */
export function rowsToText<T>(columns: readonly Column<T>[], state: ColumnState, items: readonly T[]): string {
  const visible = visibleColumns(columns, state).filter((c) => c.text);
  return items.map((i) => visible.map((c) => c.text!(i)).join(' ')).join('\n');
}
