/** 提交表：列、行样式、图交互、滚动恢复与复制。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { rpc } from '@/api/client';
import type { GraphElement, LogRow, RepoInfo } from '@/api/contract';
import { shortcutText } from '@/actions/registry';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { hasService } from '@/app/serviceUtil';
import { useProject } from '@/state/project';
import { patchSettings, useSettings } from '@/state/settings';
import { EmptyState, hideTooltip, Icon, showTooltip, tip } from '@/ui';
import { rootColors } from '@/ui/changes';
import { selectRow, VirtualTable, type Column, type ColumnState } from '@/ui/list';
import { AuthorCell, commitDateText, DateCell, SubjectText } from './CommitCells';
import { COLUMN_IDS, columnTitle } from './columns';
import { isEmptyFilter } from './filters';
import { authorText, formatDate, formatTime, shorten, shortHash, signatureView } from './format';
import { graphCellWidth, hitTest, metrics } from './graph';
import { GraphCell } from './GraphCell';
import type { LogModel } from './model';
import { RefLabels, RefsTooltip, textWidth } from './RefLabels';
import { SignatureTip } from './SignatureTip';
import { requestSignatures, useSignature } from './signatures';
import { setTabProp, useTabProp } from './tabs';
import { useUserCount } from './users';

type WidthStore = UseBoundStore<StoreApi<{ width: number }>>;
const ROOT_STRIP = 12;
/** 表格较窄时压缩作者列，更窄时日期列也只留日期，再窄则只剩提交标题，否则标题只露出一两个字。 */
const NARROW = 480;
const TINY = 380;
const MINIMAL = 280;

/** 缩放变化（拖到另一块屏幕、浏览器缩放）时重绘图。 */
function useScale(): number {
  return useSyncExternalStore(
    (cb) => {
      let q: MediaQueryList | null = null;
      const listen = () => {
        q?.removeEventListener('change', changed);
        q = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        q.addEventListener('change', changed);
      };
      const changed = () => {
        listen();
        cb();
      };
      listen();
      return () => q?.removeEventListener('change', changed);
    },
    () => window.devicePixelRatio || 1,
  );
}

export function useLogRowHeight(): number {
  const compact = useSettings((s) => s.appearance.compactMode);
  const font = useSettings((s) => s.appearance.uiFontSize);
  // 字体放大后行高跟着增大。
  return Math.max(compact ? 24 : 26, Math.ceil(font * 1.3) + (compact ? 4 : 7));
}

interface SubjectProps {
  row: LogRow;
  index: number;
  model: LogModel;
  widths: WidthStore;
  height: number;
  scale: number;
  left: boolean;
}

function SubjectCell({ row, index, model, widths, height, scale, left }: SubjectProps) {
  const graphWidth = model.state((s) => (s.view?.graphVisible === false ? 0 : (s.view?.graphWidth ?? 1)));
  const graph = graphWidth ? row.graph : [];
  const width = graphCellWidth(graph, graphWidth, height);
  const labels = row.refs.length > 0 && <Labels row={row} widths={widths} graph={width} left={left} />;
  return (
    <div className="log-subject">
      {width > 0 && <GraphCell graph={graph} row={index} width={width} height={height} scale={scale} model={model} />}
      {left && labels}
      <SubjectText commit={row} model={model} />
      {!left && labels}
    </div>
  );
}

function Labels({ row, widths, graph, left }: { row: LogRow; widths: WidthStore; graph: number; left: boolean }) {
  const column = widths((s) => s.width);
  const size = useSettings((s) => s.appearance.uiFontSize);
  if (!column) return null;
  return <RefLabels refs={row.refs} root={row.root} column={column} graph={graph} text={Math.ceil(textWidth(row.subject, size)) + 8} left={left} />;
}

function RootCell({ row, names, repos, colors, onToggle }: { row: LogRow; names: boolean; repos: readonly RepoInfo[]; colors: Map<string, string>; onToggle: () => void }) {
  const name = repos.find((r) => r.root === row.root)?.name ?? row.root;
  return (
    <span
      className={names ? 'log-root log-root-named' : 'log-root'}
      data-no-select
      style={{ background: colors.get(row.root) }}
      onClick={onToggle}
      {...tip(<>{name}<br />{names ? tr('Click to collapse', '点击收起') : tr('Click to expand', '点击展开')}</>)}
    >
      {names && <span className="ellipsis">{name}</span>}
    </span>
  );
}

function SignatureCell({ row }: { row: LogRow }) {
  const s = useSignature(row.root, row.hash);
  if (!s) return null;
  const v = signatureView(s);
  return v.icon ? <span className="log-signature" {...tip(<SignatureTip text={v.text} signer={s.signer} fingerprint={s.fingerprint} />)}><Icon name={v.icon} /></span> : null;
}

export interface CommitTableProps {
  model: LogModel;
  onContextMenu: (at: { x: number; y: number }) => void;
  /** 双击或 Enter。 */
  onActivate: () => void;
}

export function CommitTable({ model, onContextMenu, onActivate }: CommitTableProps) {
  const repos = useProject((s) => s.repos);
  const multi = repos.length > 1;
  const rootNames = useTabProp(model.id, 'rootNames');
  const saved = useTabProp(model.id, 'widths');
  const visible = useSettings((s) => s.log.columns);
  const left = useSettings((s) => s.log.labelsOnLeft);
  const byCommitTime = useSettings((s) => s.log.showCommitTimestamp);
  const height = useLogRowHeight();
  const scale = useScale();
  const [widths] = useState<WidthStore>(() => create(() => ({ width: 0 })));
  const wrap = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(0);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < MINIMAL ? 3 : el.clientWidth < TINY ? 2 : el.clientWidth < NARROW ? 1 : 0);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 仓库信息频繁刷新，颜色与名称只随仓库列表变化。
  const repoKey = repos.map((r) => `${r.root}\u0000${r.name}`).join('\u0001');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const colors = useMemo(() => rootColors(repos), [repoKey]);

  const columns = useMemo((): Column<LogRow>[] => {
    const list: Column<LogRow>[] = [];
    if (multi)
      list.push({
        id: rootNames ? 'rootNames' : 'root', title: '', reorderable: false, resizable: false, hideable: false, padding: 24, cellClass: 'log-root-cell',
        ...(rootNames ? { text: (r: LogRow) => repos.find((x) => x.root === r.root)?.name ?? '' } : { width: ROOT_STRIP, minWidth: ROOT_STRIP }),
        render: (r) => <RootCell row={r} names={rootNames} repos={repos} colors={colors} onToggle={() => setTabProp(model.id, 'rootNames', !rootNames)} />,
      });
    list.push(
      {
        id: 'subject', title: columnTitle('subject'), flex: true, hideable: false, minWidth: narrow >= 2 ? 80 : 120, text: (r) => r.subject, cellClass: 'log-subject-cell',
        render: (r, i) => <SubjectCell row={r} index={i} model={model} widths={widths} height={height} scale={scale} left={left} />,
      },
      { id: 'author', title: columnTitle('author'), text: authorText, ...(narrow ? { maxAutoWidth: 64 } : null), cellClass: 'log-author-cell', render: (r) => <AuthorCell commit={r} /> },
      { id: 'date', title: columnTitle('date'), text: (r) => commitDateText(r, byCommitTime), ...(narrow >= 2 ? { maxAutoWidth: 84 } : null), render: (r) => <DateCell commit={r} commitTime={byCommitTime} /> },
      { id: 'hash', title: columnTitle('hash'), text: (r) => shortHash(r.hash), render: (r) => shortHash(r.hash) },
      { id: 'signature', title: columnTitle('signature'), width: 32, render: (r) => <SignatureCell row={r} /> },
    );
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multi, rootNames, colors, model, widths, height, scale, left, byCommitTime, narrow]);

  const columnState = useMemo(
    (): ColumnState => ({ order: visible.includes('subject') ? visible : ['subject', ...visible], widths: saved, hidden: COLUMN_IDS.filter((c) => !visible.includes(c) || (narrow === 3 && c !== 'subject')) }),
    [visible, saved, narrow],
  );
  const onColumnState = useCallback(
    (s: ColumnState) => {
      if (s.widths !== columnState.widths) setTabProp(model.id, 'widths', s.widths ?? {});
      if (s.order && s.order !== columnState.order) void patchSettings({ log: { columns: s.order.filter((c) => visible.includes(c) || c === 'subject') } });
    },
    [columnState, model, visible],
  );

  const rowClass = useRowClass(model, visible.includes('author'));
  const view = model.state((s) => s.view);
  const selection = model.state((s) => s.selection);
  const scroll = model.state((s) => s.scroll);

  // 列宽手柄条与各行对齐，用它量出提交列宽度。
  useLayoutEffect(() => {
    const el = wrap.current?.querySelector('.vt-strip[data-col="subject"]');
    if (!el) return;
    const measure = () => widths.setState({ width: Math.floor(el.clientWidth) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [widths, columns, columnState]);

  useLayoutEffect(() => {
    const t = model.table;
    if (!scroll || !t) return;
    if ('center' in scroll) {
      t.scrollToRow(scroll.row, 'center');
      if (scroll.focus) t.focus();
    } else t.restoreScroll(scroll);
    model.state.setState({ scroll: null });
  }, [scroll, model]);

  const showSignatures = visible.includes('signature');
  const rev = useSyncExternalStore(model.source.subscribe, showSignatures ? model.source.version : () => 0);
  const [range, setRange] = useState<[number, number]>([0, 0]);
  useEffect(() => {
    if (!showSignatures) return;
    const t = setTimeout(() => {
      const rows: LogRow[] = [];
      for (let i = range[0]; i < range[1]; i++) {
        const r = model.source.get(i);
        if (r) rows.push(r);
      }
      void requestSignatures(rows);
    }, 150);
    return () => clearTimeout(t);
  }, [showSignatures, range, rev, model]);

  useEffect(() => {
    const show = () => showRefsTip(model);
    model.showRefs = show;
    return () => {
      if (model.showRefs === show) model.showRefs = null;
    };
  }, [model]);

  const graphVisible = view?.graphVisible !== false;
  const graph = useGraphMouse(model, height, scale, graphVisible);

  const onKeyDown = (e: KeyboardEvent) => {
    const copy = e.code === 'KeyC' || (!isMac && e.code === 'Insert');
    if (!copy || !(isMac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey) return;
    const { selected } = model.state.getState();
    if (!selected.length) return;
    e.preventDefault();
    const text = selected.map((r) => columnState.order!.filter((c) => visible.includes(c) || c === 'subject').map((c) => columns.find((x) => x.id === c)?.text?.(r)).filter(Boolean).join(' ')).join('\n');
    void services.copyToClipboard(text);
  };

  return (
    <div
      ref={wrap}
      className="log-table"
      onMouseMove={graph.onMouseMove}
      onMouseLeave={graph.onMouseLeave}
      onCopy={(e) => e.preventDefault()}
      onAuxClick={(e) => {
        if (e.button !== 1 || !(isMac ? e.ctrlKey : e.altKey) || e.shiftKey || e.metaKey) return;
        const row = Number((e.target as Element).closest('.vl-row')?.getAttribute('aria-rowindex')) - 1;
        if (!(row >= 0)) return;
        e.preventDefault();
        model.setSelection(selectRow(row));
        // 选中的提交要等渲染后才能定位提示。
        requestAnimationFrame(() => model.showRefs?.());
      }}
    >
      <VirtualTable<LogRow>
        source={model.source}
        columns={columns}
        columnState={columnState}
        onColumnStateChange={onColumnState}
        header="invisible"
        rowHeight={height}
        selection={selection}
        onSelectionChange={model.setSelection}
        rowClass={rowClass}
        onRowMouseDown={graph.onRowMouseDown}
        onActivate={onActivate}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        onVisibleRangeChange={showSignatures ? (a, b) => setRange([a, b]) : undefined}
        ariaLabel={tr('Git log', 'Git 日志')}
        dataAttrs={{ 'data-context': 'log.table', 'data-tool-window-focus': true }}
        empty={<LogEmpty model={model} />}
        tableRef={useCallback(
          (h: LogModel['table']) => {
            model.table = h;
          },
          [model],
        )}
      />
    </div>
  );
}

/** 高亮器：当前分支底色、合并提交与已摘取提交变灰、我的提交加粗。 */
function useRowClass(model: LogModel, authorVisible: boolean) {
  const my = useTabProp(model.id, 'highlightMyCommits');
  const merges = useTabProp(model.id, 'highlightMergeCommits');
  const current = useTabProp(model.id, 'highlightCurrentBranch');
  const cherry = model.state((s) => s.cherrySource !== null);
  const filter = model.state((s) => s.filter);
  const users = useUserCount(my);
  const branches = useProject((s) => s.repos.map((r) => r.branch ?? '').join('\u0000'));
  return useMemo(() => {
    // 已经只看当前分支或自己的提交时，对应高亮没有意义。
    const only = filter.branches?.length === 1 ? filter.branches[0] : null;
    const cur = current && !(only !== null && (only === 'HEAD' || branches.split('\u0000').every((b) => b === only)));
    const mine = my && users > 1 && !(filter.users?.length === 1 && filter.users[0] === '*');
    return (r: LogRow | undefined) => {
      if (!r) return undefined;
      let c = '';
      if (cur && r.inCurrentBranch) c += ' log-cur';
      if ((merges && r.parents.length > 1) || (cherry && r.cherryPicked)) c += ' log-gray';
      if (mine && r.mine) c += authorVisible ? ' log-mine' : ' log-mine-row';
      return c || undefined;
    };
  }, [my, merges, current, cherry, filter, users, branches, authorVisible]);
}

/** 图元素的悬停高亮、箭头提示与点击；命中图元素时不改变选择。 */
function useGraphMouse(model: LogModel, height: number, scale: number, enabled: boolean) {
  const over = useRef<{ row: number; element: GraphElement } | null>(null);
  const cell = useRef<HTMLElement | null>(null);

  const hit = (e: MouseEvent | globalThis.MouseEvent, row?: number): { row: number; element: GraphElement } | null => {
    if (!enabled) return null;
    const box = (e.target as Element).closest?.('.log-subject');
    const rowEl = box?.closest('.vl-row');
    if (!box || !rowEl) return null;
    const index = row ?? Number(rowEl.getAttribute('aria-rowindex')) - 1;
    const item = model.source.get(index);
    if (!item) return null;
    const r = box.getBoundingClientRect();
    const element = hitTest(item.graph, metrics(height, scale), e.clientX - r.left, e.clientY - r.top);
    return element ? { row: index, element } : null;
  };

  const leave = useCallback(() => {
    if (!over.current) return;
    over.current = null;
    if (cell.current) cell.current.style.cursor = '';
    hideTooltip();
    model.clearHover();
  }, [model]);
  useEffect(() => leave, [leave]);

  const onMouseMove = (e: MouseEvent) => {
    if (e.buttons) return;
    const h = hit(e);
    if (!h) return leave();
    if (over.current?.row === h.row && over.current.element.id === h.element.id) return;
    leave();
    over.current = h;
    cell.current = (e.target as Element).closest<HTMLElement>('.log-subject');
    if (cell.current) cell.current.style.cursor = 'pointer';
    const { clientX: x, clientY: y } = e;
    void model.hoverGraph(h.row, h.element.id).then((jump) => {
      if (jump && over.current === h) void showJumpTip(model, h.row, jump, x, y, () => over.current === h);
    });
  };

  const onRowMouseDown = (row: number, e: MouseEvent): boolean => {
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey) return false;
    const h = hit(e, row);
    if (!h) return false;
    const { clientX: x, clientY: y } = e;
    over.current = null;
    void model.clickGraph(row, h.element).then(async (done) => {
      if (done) return;
      const jump = await model.hoverGraph(row, h.element.id);
      if (jump) void showJumpTip(model, row, jump, x, y, () => true);
    });
    return true;
  };
  return { onMouseMove, onMouseLeave: leave, onRowMouseDown };
}

async function showJumpTip(model: LogModel, from: number, jump: { row: number | null; hash: string | null }, x: number, y: number, alive: () => boolean) {
  const root = model.source.get(from)?.root;
  let c: Pick<LogRow, 'subject' | 'author' | 'committer' | 'authorTime'> | undefined;
  if (jump.row !== null) [c] = await model.source.loadRange(jump.row, jump.row + 1);
  else if (jump.hash && root) {
    // 目标可能不在已读取的历史中（浅克隆），此时只显示哈希。
    c = model.source.cached(root, jump.hash) ?? (await rpc('log.details', { commits: [{ root, hash: jump.hash }] }).catch(() => []))[0];
  }
  if (!alive() || (!c && !jump.hash)) return;
  const anchor = tooltipAnchor(x + 5, y);
  if (!c) {
    const h = shortHash(jump.hash!);
    const repos = useProject.getState().repos;
    const name = repos.length > 1 ? repos.find((r) => r.root === root)?.name : undefined;
    return showTooltip(anchor, name ? tr(`Jump to commit ${h} in ${name}`, `跳转到 ${name} 中的提交 ${h}`) : tr(`Jump to commit ${h}`, `跳转到提交 ${h}`), { placement: 'right' }, 0);
  }
  const subject = <b>"{shorten(c.subject, 50, 0, '...')}"</b>;
  const [who, date, time] = [authorText(c), formatDate(c.authorTime), formatTime(c.authorTime)];
  showTooltip(anchor, tr('en', 'zh') === 'zh' ? <>跳转到 {subject}（{who}，{date} {time}）</> : <>Jump to {subject} by {who} on {date} at {time}</>, { placement: 'right' }, 0);
}

/** 提示以元素定位；用一个不可见的点代表鼠标位置。 */
let point: HTMLElement | null = null;
export function tooltipAnchor(x: number, y: number): HTMLElement {
  if (!point) {
    point = document.createElement('div');
    point.style.cssText = 'position:fixed;width:1px;height:1px;pointer-events:none;visibility:hidden';
    document.body.append(point);
  }
  point.style.left = `${x}px`;
  point.style.top = `${y}px`;
  return point;
}

function LogEmpty({ model }: { model: LogModel }) {
  const { view, error, filter, busy } = model.state();
  const refresh = { link: tr('Refresh', '刷新'), onClick: () => void model.refresh() };
  const reset = { link: tr('Reset filters', '重置过滤条件'), onClick: () => void model.setFilter({}) };
  const filtered = !isEmptyFilter(filter);
  if (error?.kind === 'load') return <EmptyState lines={[tr('Error loading commits', '加载提交出错'), error.message, refresh]} />;
  if (error) return <EmptyState lines={[tr('Error filtering commits', '过滤提交出错'), error.message, filtered ? reset : refresh]} />;
  if (!view || (!view.complete && !view.rowCount) || (busy > 0 && !view.rowCount)) return <EmptyState lines={[tr('Loading commits…', '正在加载提交…')]} />;
  if (filtered) return <EmptyState lines={[tr('No commits matching filters', '没有符合过滤条件的提交'), reset]} />;
  const key = shortcutText('git.commit');
  return (
    <EmptyState
      lines={[
        tr('No changes committed.', '还没有提交。'),
        ...(hasService('openCommit') ? [[{ link: tr('Commit local changes', '提交本地更改'), onClick: () => services.openCommit() }, ...(key ? [{ text: ` (${key})` }] : [])]] : []),
      ]}
    />
  );
}

/** “显示提交提示”：在行内引用标签处显示全部引用；没有引用时显示完整标题与时间。 */
function showRefsTip(model: LogModel) {
  const { selected, selection } = model.state.getState();
  const [c] = selected;
  const row = model.table?.root()?.querySelector(`.vl-row[aria-rowindex="${selection.lead + 1}"]`);
  const el = row?.querySelector<HTMLElement>('.log-refs') ?? row?.querySelector<HTMLElement>('.log-subject-text');
  if (!c || !el) return;
  showTooltip(el, (
    <>
      <div>{c.subject}</div>
      <div className="secondary">{authorText(c)}, {formatDate(c.authorTime)} {formatTime(c.authorTime)}</div>
      {c.refs.length > 0 && <RefsTooltip refs={c.refs} detached={false} />}
    </>
  ), { placement: 'bottom-start' }, 0);
}
