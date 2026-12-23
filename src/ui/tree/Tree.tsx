/** 虚拟化的树。数据为嵌套节点，展开与选择状态放在 TreeState 中。 */
import {
  useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent, type MouseEvent, type ReactNode, type Ref,
} from 'react';
import { isMac } from '@/platform';
import { Icon } from '@/ui/Icon';
import '@/ui/Link.css';
import { tip } from '@/ui/Tooltip';
import { Highlight } from '@/ui/list/Highlight';
import type { TextRange } from '@/ui/list/matcher';
import { fromRows, selectedRows, type RowSelection } from '@/ui/list/selection';
import { VirtualList, type ListContextMenuEvent, type RowState, type SelectReason, type VirtualListHandle } from '@/ui/list/VirtualList';
import { beginDrag, registerDropTarget, type DragPayload } from './dnd';
import { countNodes, flatten, pathTo, walkTree, type TreeNodeLike, type TreeRow } from './treeModel';
import { TreeState } from './treeState';
import './tree.css';

export interface TextFragment {
  text: string;
  /** CSS 颜色，只传令牌变量，例如 `var(--vcs-added)`。 */
  color?: string;
  gray?: boolean;
  bold?: boolean;
  italic?: boolean;
  className?: string;
  /** 参与快速搜索并高亮；没有任何片段标记时取第一段。 */
  main?: boolean;
  /** 渲染成链接。 */
  onClick?: () => void;
  tooltip?: string;
}

export interface NodeAction {
  id: string;
  title: string;
  icon?: string;
  /** 没有图标时显示文字链接。 */
  text?: string;
  onClick: () => void;
  /** 不只在悬停时显示。 */
  always?: boolean;
}

export type CheckState = 'on' | 'off' | 'mixed';

export interface NodeView {
  icon?: string | ReactNode;
  text: readonly TextFragment[];
  /** null/缺省不画复选框。 */
  check?: { state: CheckState; disabled?: boolean } | null;
  /** 靠右显示的附加内容。 */
  right?: ReactNode;
  /** 行内悬停操作。 */
  actions?: readonly NodeAction[];
  tooltip?: ReactNode;
  className?: string;
}

export interface TreeHandle<N> extends VirtualListHandle {
  /** 当前可见的行（已展开部分）。 */
  rows(): readonly TreeRow<N>[];
  expandAll(): void;
  /** keepTopLevel 时顶层保持展开。 */
  collapseAll(keepTopLevel?: boolean): void;
  /** 展开祖先、选中并滚动到该节点。 */
  selectNode(id: string, opts?: { focus?: boolean }): boolean;
  setExpanded(node: N, expanded: boolean, recursive?: boolean): void;
}

export interface TreeProps<N extends TreeNodeLike<N>> {
  /** 引用变化即视为数据变化，须 useMemo。 */
  roots: readonly N[];
  /** 节点外观。引用变化会重渲全部可见行，须 useCallback。 */
  view: (node: N, info: { expanded: boolean; selected: boolean; depth: number }) => NodeView;
  /** 不传则组件内部保存。 */
  state?: TreeState;
  defaultExpanded?: boolean | ((node: N, depth: number) => boolean);
  /** 快速搜索文本，缺省为 view 中的主片段；传 false 关闭快速搜索。 */
  searchText?: ((node: N) => string) | false;
  /** 复选框点击或空格：给出目标节点。点击时该节点先被选中；空格时为选中节点，未选中则为全部顶层节点。 */
  onToggleCheck?: (nodes: N[]) => void;
  /** 双击或 Enter。返回 false 或对有子节点的节点未处理时，执行展开/折叠。 */
  onActivate?: (node: N, via: 'mouse' | 'keyboard') => boolean | void;
  /** Enter/双击有子节点的节点时也先询问 onActivate；默认直接展开/折叠。 */
  activateBranches?: boolean;
  onContextMenu?: (e: { x: number; y: number; node: N | null }) => void;
  onSelectionChange?: (nodes: N[], reason: SelectReason) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>, selected: N[]) => void;
  /** 拖出：返回 null 则不可拖。 */
  getDragPayload?: (nodes: N[]) => DragPayload | null;
  /** 返回接受放置的节点（可以是悬停节点的祖先），null 为不接受。node 为 null 表示空白处。 */
  resolveDrop?: (payload: DragPayload, node: N | null) => N | null;
  onDrop?: (payload: DragPayload, node: N) => void;
  /** 没有落在 resolveDrop 接受的节点上（例如空白处）时是否仍接受。 */
  canDropOutside?: (payload: DragPayload, node: N | null) => boolean;
  onDropOutside?: (payload: DragPayload) => void;
  multi?: boolean;
  /** 是否为展开箭头留位置；扁平列表设为 false。 */
  showRootHandles?: boolean;
  /** 展开节点时若只有一个子节点则一并展开（IDEA SmartExpander）。 */
  smartExpand?: boolean;
  empty?: ReactNode;
  rowHeight?: number;
  className?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  dataAttrs?: Record<`data-${string}`, string | boolean | undefined>;
  onVisibleRangeChange?: (from: number, to: number) => void;
  handleRef?: Ref<TreeHandle<N>>;
}

/** 超过此数量时“全部展开”不执行（与 IDEA 一致），避免卡顿。 */
export const EXPAND_LIMIT = 30000;
const INDENT = 18;

export function Tree<N extends TreeNodeLike<N>>(p: TreeProps<N>) {
  const [own] = useState(() => p.state ?? new TreeState());
  const state = p.state ?? own;
  const version = useSyncExternalStore(state.subscribe, state.version);
  const latest = useRef(p);
  latest.current = p;
  const list = useRef<VirtualListHandle>(null);
  const [dropId, setDropId] = useState<string | null>(null);

  const byDefault = p.defaultExpanded;
  const rows = useMemo(() => {
    const depthOf = typeof byDefault === 'function' ? new Map<N, number>() : null;
    if (depthOf) walkTree(p.roots, (n, d) => void depthOf.set(n, d));
    return flatten(p.roots, (n) => state.isExpanded(n, typeof byDefault === 'function' ? byDefault(n, depthOf!.get(n)!) : (byDefault ?? false)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.roots, state, state.expansionVersion, byDefault]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // 焦点行消失后停在原来的位置附近，方向键可继续使用。
  const lastLead = useRef(-1);
  const selection: RowSelection = useMemo(() => {
    const picked: number[] = [];
    let lead = -1;
    let anchor = -1;
    if (state.selected.size || state.lead)
      for (let i = 0; i < rows.length; i++) {
        const id = rows[i].node.id;
        if (state.selected.has(id)) picked.push(i);
        if (id === state.lead) lead = i;
        if (id === state.anchor) anchor = i;
      }
    if (lead < 0) lead = picked.length ? picked[0] : Math.min(lastLead.current, rows.length - 1);
    lastLead.current = lead;
    return fromRows(picked, lead, anchor < 0 ? lead : anchor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, state, version]);

  const nodesOf = (s: RowSelection): N[] => selectedRows(s).map((i) => rowsRef.current[i].node);
  const selectedNodes = () => rowsRef.current.filter((r) => state.selected.has(r.node.id)).map((r) => r.node);

  const onSelectionChange = useCallback(
    (s: RowSelection, reason: SelectReason) => {
      const nodes = nodesOf(s);
      state.select(
        nodes.map((n) => n.id),
        rowsRef.current[s.lead]?.node.id ?? null,
        rowsRef.current[s.anchor]?.node.id ?? null,
      );
      latest.current.onSelectionChange?.(nodes, reason);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state],
  );

  const setExpanded = useCallback(
    (node: N, expanded: boolean, recursive = false) => {
      const ids = [node.id];
      if (recursive) walkTree(node.children ?? [], (c) => void (c.children?.length && ids.push(c.id)));
      else if (expanded && (latest.current.smartExpand ?? true)) {
        for (let n: N | undefined = node.children?.length === 1 ? node.children[0] : undefined; n?.children?.length; n = n.children.length === 1 ? n.children[0] : undefined) ids.push(n.id);
      }
      if (!expanded) {
        // 折叠后不可见的选中项改为选中被折叠的节点。
        const hidden = new Set<string>();
        walkTree(node.children ?? [], (c) => void hidden.add(c.id));
        const keep = [...state.selected].filter((i) => !hidden.has(i));
        const leadHidden = state.lead !== null && hidden.has(state.lead);
        if (keep.length !== state.selected.size || leadHidden) {
          const lost = keep.length !== state.selected.size;
          state.select(lost ? [...keep, node.id] : keep, leadHidden || lost ? node.id : state.lead);
          if (lost) latest.current.onSelectionChange?.(rowsRef.current.filter((r) => state.selected.has(r.node.id)).map((r) => r.node), 'keyboard');
        }
      }
      state.setExpanded(ids, expanded);
    },
    [state],
  );

  const expandAll = useCallback(() => {
    if (countNodes(latest.current.roots, EXPAND_LIMIT) > EXPAND_LIMIT) return;
    const ids: string[] = [];
    walkTree(latest.current.roots, (n) => void (n.children?.length && ids.push(n.id)));
    state.setExpanded(ids, true);
  }, [state]);

  const collapseAll = useCallback(
    (keepTopLevel = false) => {
      const ids: string[] = [];
      const top = new Map<string, string>();
      const mark = (nodes: readonly N[], owner: string) => walkTree(nodes, (n) => void top.set(n.id, owner));
      for (const r of latest.current.roots) {
        if (keepTopLevel) for (const c of r.children ?? []) mark(c.children ?? [], c.id);
        else mark(r.children ?? [], r.id);
      }
      walkTree(latest.current.roots, (n, d) => void (n.children?.length && !(keepTopLevel && d === 0) && ids.push(n.id)));
      const selected = [...new Set([...state.selected].map((i) => top.get(i) ?? i))];
      state.setExpanded(ids, false);
      if (selected.length) state.select(selected, state.lead && (top.get(state.lead) ?? state.lead));
    },
    [state],
  );

  const selectNode = useCallback(
    (id: string, opts?: { focus?: boolean }) => {
      const path = pathTo(latest.current.roots, (n) => n.id === id);
      if (!path) return false;
      const closed = path.slice(0, -1).map((n) => n.id);
      if (closed.length) state.setExpanded(closed, true);
      state.select([id]);
      latest.current.onSelectionChange?.([path[path.length - 1]], 'keyboard');
      if (opts?.focus) list.current?.focus();
      // 展开后的行在下一次渲染才存在。
      requestAnimationFrame(() => list.current?.scrollToRow(rowsRef.current.findIndex((r) => r.node.id === id), 'center'));
      return true;
    },
    [state],
  );

  useImperativeHandle(
    p.handleRef,
    (): TreeHandle<N> => ({
      focus: () => list.current?.focus(),
      scrollToRow: (r, a) => list.current?.scrollToRow(r, a),
      visibleRange: () => list.current?.visibleRange() ?? [0, 0],
      scrollAnchor: () => list.current?.scrollAnchor() ?? { row: 0, offset: 0 },
      restoreScroll: (a) => list.current?.restoreScroll(a),
      openSpeedSearch: (i) => list.current?.openSpeedSearch(i),
      root: () => list.current?.root() ?? null,
      rows: () => rowsRef.current,
      expandAll,
      collapseAll,
      selectNode,
      setExpanded,
    }),
    [expandAll, collapseAll, selectNode, setExpanded],
  );

  const activate = (index: number, via: 'mouse' | 'keyboard') => {
    const row = rowsRef.current[index];
    if (!row) return;
    if (row.hasChildren && !p.activateBranches) return setExpanded(row.node, !row.expanded);
    if (p.onActivate?.(row.node, via) === false && row.hasChildren) setExpanded(row.node, !row.expanded);
  };

  const goto = (index: number) => {
    const row = rowsRef.current[index];
    if (!row) return;
    state.select([row.node.id]);
    p.onSelectionChange?.([row.node], 'keyboard');
    list.current?.scrollToRow(index);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    p.onKeyDown?.(e, selectedNodes());
    if (e.defaultPrevented) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && (e.code === 'NumpadAdd' || e.code === 'Equal')) return e.preventDefault(), expandAll();
    if (mod && !e.altKey && !e.shiftKey && (e.code === 'NumpadSubtract' || e.code === 'Minus')) return e.preventDefault(), collapseAll();
    if (mod || e.altKey || e.shiftKey) return;
    const lead = selection.lead;
    const row = rowsRef.current[lead];
    const emacs = isMac && e.ctrlKey ? { KeyF: 'ArrowRight', KeyB: 'ArrowLeft' }[e.code] : undefined;
    if (e.ctrlKey && !emacs) return;
    const key = emacs ?? e.key;
    if (key === ' ' && p.onToggleCheck) {
      e.preventDefault();
      const nodes = selectedNodes();
      p.onToggleCheck(nodes.length ? nodes : [...p.roots]);
      return;
    }
    if (!row) return;
    if (key === 'ArrowRight') {
      e.preventDefault();
      if (row.hasChildren && !row.expanded) setExpanded(row.node, true);
      else if (lead + 1 < rowsRef.current.length && row.hasChildren) goto(lead + 1);
    } else if (key === 'ArrowLeft') {
      e.preventDefault();
      if (row.expanded) setExpanded(row.node, false);
      else if (row.parent >= 0) goto(row.parent);
    } else if (e.code === 'NumpadAdd') e.preventDefault(), setExpanded(row.node, true);
    else if (e.code === 'NumpadSubtract') e.preventDefault(), setExpanded(row.node, false);
    else if (e.code === 'NumpadMultiply') e.preventDefault(), setExpanded(row.node, true, true);
  };

  const onRowMouseDown = (index: number, e: MouseEvent) => {
    if (e.button === 0 && p.getDragPayload && !e.shiftKey && !e.metaKey && !e.ctrlKey)
      beginDrag(e, () => {
        const nodes = selectedNodes();
        return nodes.length ? p.getDragPayload!(nodes) : null;
      });
    void index;
  };

  const hasDrop = !!p.resolveDrop;
  useEffect(() => {
    const el = list.current?.root();
    if (!el || !hasDrop) return;
    const nodeAt = (at: { x: number; y: number }): N | null => {
      const rowEl = document.elementFromPoint(at.x, at.y)?.closest<HTMLElement>('.vl-row');
      const row = rowEl && el.contains(rowEl) ? rowsRef.current[Number(rowEl.dataset.index)] : undefined;
      return row?.node ?? null;
    };
    return registerDropTarget(el, {
      over: (payload, at) => {
        const sc = el.querySelector('.vl-scroll')!;
        const r = sc.getBoundingClientRect();
        if (at.y < r.top + 24) sc.scrollTop -= 6;
        else if (at.y > r.bottom - 24) sc.scrollTop += 6;
        const node = nodeAt(at);
        const t = latest.current.resolveDrop?.(payload, node) ?? null;
        setDropId(t?.id ?? null);
        return !!t || !!latest.current.canDropOutside?.(payload, node);
      },
      leave: () => setDropId(null),
      drop: (payload, at) => {
        const node = nodeAt(at);
        const t = latest.current.resolveDrop?.(payload, node);
        setDropId(null);
        if (t) latest.current.onDrop?.(payload, t);
        else if (latest.current.canDropOutside?.(payload, node)) latest.current.onDropOutside?.(payload);
      },
    });
  }, [hasDrop]);

  const { view } = p;
  const handles = p.showRootHandles ?? true;
  const checkable = !!p.onToggleCheck;
  const renderRow = useCallback(
    (row: TreeRow<N> | undefined, _i: number, s: RowState) => {
      if (!row) return null;
      const v = view(row.node, { expanded: row.expanded, selected: s.selected, depth: row.depth });
      const custom = latest.current.searchText;
      const ranges = s.matcher && custom !== false ? s.matcher.match(custom ? custom(row.node) : mainText(v)) : null;
      return (
        <div className={`vl-content tr${v.className ? ` ${v.className}` : ''}`} {...tip(v.tooltip)}>
          <span style={{ width: row.depth * INDENT, flex: 'none' }} />
          {handles && (
            <span
              className={row.hasChildren ? 'tr-arrow' : 'tr-arrow tr-leaf'}
              data-no-select={row.hasChildren || undefined}
              onClick={row.hasChildren ? (e) => setExpanded(row.node, !row.expanded, e.altKey) : undefined}
            >
              {row.hasChildren && <Icon name={row.expanded ? 'chevronDown' : 'chevronRight'} />}
            </span>
          )}
          {v.check && (
            <span
              className="tr-check"
              data-no-select
              onClick={() => {
                if (v.check!.disabled || !checkable) return;
                state.select([row.node.id]);
                latest.current.onSelectionChange?.([row.node], 'mouse');
                latest.current.onToggleCheck!([row.node]);
              }}
            >
              <Icon name={`checkBox${v.check.state === 'on' ? 'Selected' : v.check.state === 'mixed' ? 'IndeterminateSelected' : ''}${v.check.disabled ? 'Disabled' : ''}`} />
            </span>
          )}
          {typeof v.icon === 'string' ? <Icon name={v.icon} className="tr-icon" /> : v.icon}
          <span className="tr-text">
            <Fragments text={v.text} ranges={ranges} full={custom ? custom(row.node) : undefined} />
          </span>
          {(v.right !== undefined || !!v.actions?.length) && (
            <span className={`tr-end${v.right !== undefined || v.actions?.some((a) => a.always) ? '' : ' tr-hover'}`}>
              {v.right}
              {v.actions?.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  tabIndex={-1}
                  data-no-select
                  className={`${a.icon ? 'tr-action' : 'tr-action tr-action-text link'}${a.always ? '' : ' tr-hover'}`}
                  aria-label={a.title}
                  {...tip(a.icon || a.title !== a.text ? a.title : undefined)}
                  onClick={a.onClick}
                >
                  {a.icon ? <Icon name={a.icon} /> : a.text}
                </button>
              ))}
            </span>
          )}
        </div>
      );
    },
    [view, handles, checkable, setExpanded, state],
  );

  const rowAttrs = useCallback(
    (row: TreeRow<N> | undefined, i: number) =>
      row
        ? {
            'data-index': i,
            'aria-level': row.depth + 1,
            'aria-expanded': row.hasChildren ? row.expanded : undefined,
            'aria-posinset': row.pos,
            'aria-setsize': row.size,
            'aria-checked': checkable ? ariaChecked(view(row.node, { expanded: row.expanded, selected: false, depth: row.depth }).check?.state) : undefined,
          }
        : {},
    [view, checkable],
  );

  const rowClass = useCallback((row: TreeRow<N> | undefined) => (dropId !== null && row?.node.id === dropId ? 'tr-drop' : undefined), [dropId]);

  const searchText = (i: number): string | undefined => {
    const row = rows[i];
    if (!row) return undefined;
    return p.searchText ? p.searchText(row.node) : mainText(view(row.node, { expanded: row.expanded, selected: false, depth: row.depth }));
  };

  return (
    <VirtualList<TreeRow<N>>
      source={rows}
      kind="tree"
      rowHeight={p.rowHeight}
      renderRow={renderRow}
      rowAttrs={rowAttrs}
      rowClass={rowClass}
      selection={selection}
      onSelectionChange={onSelectionChange}
      multi={p.multi}
      onActivate={activate}
      onContextMenu={p.onContextMenu && ((e: ListContextMenuEvent) => p.onContextMenu!({ x: e.x, y: e.y, node: e.row === null ? null : (rowsRef.current[e.row]?.node ?? null) }))}
      onKeyDown={onKeyDown}
      onRowMouseDown={onRowMouseDown}
      onVisibleRangeChange={p.onVisibleRangeChange}
      speedSearchText={p.searchText === false ? undefined : searchText}
      empty={p.empty}
      className={p.className}
      ariaLabel={p.ariaLabel}
      autoFocus={p.autoFocus}
      dataAttrs={p.dataAttrs}
      handleRef={list}
    />
  );
}

const ariaChecked = (s: CheckState | undefined) => (s === undefined ? undefined : s === 'on' ? true : s === 'mixed' ? 'mixed' : false);

function mainText(v: NodeView): string {
  const main = v.text.filter((f) => f.main);
  return (main.length ? main : v.text.slice(0, 1)).map((f) => f.text).join('');
}

function Fragments({ text, ranges, full }: { text: readonly TextFragment[]; ranges: TextRange[] | null; full?: string }) {
  const hasMain = text.some((f) => f.main);
  let offset = 0;
  return (
    <>
      {text.map((f, i) => {
        let own: TextRange[] | undefined;
        if (hasMain ? f.main : i === 0) {
          // 自定义搜索文本可能与显示文本不同，只在一致时高亮。
          const start = offset;
          offset += f.text.length;
          if (ranges && (full === undefined || full.slice(start, offset) === f.text))
            own = ranges.filter(([a, b]) => b > start && a < offset).map(([a, b]) => [Math.max(a, start) - start, Math.min(b, offset) - start]);
        }
        const cls = [f.gray && 'vl-gray', f.bold && 'tr-bold', f.italic && 'tr-italic', f.className].filter(Boolean).join(' ') || undefined;
        // 文件名里的换行会撑破行高；逐字符替换，高亮区间不受影响。
        const content = <Highlight text={f.text.replace(/[\r\n]/g, ' ')} ranges={own} />;
        const style = f.color ? { color: f.color } : undefined;
        return f.onClick ? (
          <button key={i} type="button" tabIndex={-1} data-no-select className={`link${cls ? ` ${cls}` : ''}`} style={style} {...tip(f.tooltip)} onClick={f.onClick}>
            {content}
          </button>
        ) : (
          <span key={i} className={cls} style={style} {...tip(f.tooltip)}>
            {content}
          </span>
        );
      })}
    </>
  );
}
