/**
 * 一个日志标签的状态。放在 React 之外，这样标签未显示时其他功能也能让它过滤、跳转。
 * 视图内容变化时先读好新页面、找回原来的选择与滚动锚点，再一次性替换，避免闪烁。
 */
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { GraphElement, Hash, LogFilter, LogOptions, LogRow, LogViewInfo, ProjectId, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError } from '@/state/notifications';
import { emptySelection, fromRows, sameSelection, selectRow, selectedCount, selectedRows, type RowSelection, type VirtualListHandle } from '@/ui/list';
import { isEmptyFilter, normalizeFilter, sameFilter } from './filters';
import { shortHash } from './format';
import { commitKey, LogRowSource } from './source';

export interface CommitId {
  root: Root;
  hash: Hash;
}

export type ScrollRequest = { row: number; offset: number } | { row: number; center: true; focus: boolean };

export interface LogState {
  view: LogViewInfo | null;
  filter: LogFilter;
  /** 正在进行的后端调用数。 */
  busy: number;
  error: { kind: 'load' | 'filter'; message: string } | null;
  selection: RowSelection;
  /** 选中的提交（界面次序，最多 1000 个）；引用只在内容变化时更换。 */
  selected: LogRow[];
  selectedCount: number;
  /** 渲染后由表格执行一次。 */
  scroll: ScrollRequest | null;
  /** 未摘取提交高亮的源分支。 */
  cherrySource: string | null;
  /** 完整历史读取失败，已显示的只是一部分。 */
  partial: boolean;
}

export interface Hover {
  row: number;
  element: number;
  ids: Map<number, Set<number>>;
}

/** 菜单与动作最多处理的提交数。 */
export const MAX_SELECTED = 1000;
const MAX_LOCATE = 200;
const STALLED = 120_000;
const MAX_HISTORY = 100;

export interface ModelHooks {
  options(): LogOptions;
  /** 过滤条件变化后保存并更新标签标题。 */
  onFilter(filter: LogFilter): void;
  openInNewTab(filter: LogFilter, target: CommitId): void;
}

export class LogModel {
  readonly state;
  readonly source: LogRowSource;
  table: VirtualListHandle | null = null;
  /** 界面挂载期间供动作使用的句柄。 */
  filterInput: HTMLInputElement | null = null;
  changes: { openDiff(): void } | null = null;
  showRefs: (() => void) | null = null;
  private viewId: string | null = null;
  private opening: Promise<void> | null = null;
  private latestVersion = -1;
  private applySeq = 0;
  private selectSeq = 0;
  private filterSeq = 0;
  private optionsKey = '';
  private wanted: { commits: CommitId[]; lead: string } = { commits: [], lead: '' };
  private stalled: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** 选中过的提交，供后退、前进。 */
  private places: CommitId[] = [];
  private place = -1;
  private hoverSeq = 0;
  private hoverValue: Hover | null = null;
  private hoverListeners = new Set<() => void>();
  /** 打开期间先到的更新事件，此时还不知道自己的 viewId。 */
  private early = new Map<string, LogViewInfo>();

  constructor(readonly id: string, readonly project: ProjectId, filter: LogFilter, private readonly hooks: ModelHooks) {
    this.state = create<LogState>(() => ({
      view: null, filter: normalizeFilter(filter), busy: 0, error: null, selection: emptySelection, selected: [], selectedCount: 0, scroll: null, cherrySource: null, partial: false,
    }));
    this.source = new LogRowSource(
      (from, count, version) => rpc('log.rows', { viewId: this.viewId!, version, from, count }),
      (e) => {
        // 版本过期说明更新事件已在路上。
        const err = toRpcError(e);
        if (this.disposed || err.canceled || err.code === 'staleView') return;
        notify({ type: 'error', key: `log.rows.${this.id}`, title: tr('Error loading commits', '加载提交出错'), content: err.message, actions: [{ text: tr('Refresh', '刷新'), run: () => this.retryRows() }] });
      },
    );
  }

  /** 视图没有变化时刷新不会重读行，失败的页要单独重试。 */
  private async retryRows() {
    await this.refresh();
    this.source.retry();
  }

  get isOpen() {
    return this.viewId !== null;
  }

  // ── 视图生命周期 ──

  open(): Promise<void> {
    if (this.viewId || this.disposed) return Promise.resolve();
    return (this.opening ??= this.doOpen().finally(() => (this.opening = null)));
  }

  private async doOpen() {
    const filter = this.state.getState().filter;
    const options = this.hooks.options();
    this.optionsKey = JSON.stringify(options);
    this.state.setState({ error: null });
    try {
      const view = await this.busy(() => rpc('log.open', { project: this.project, filter, options }));
      if (this.disposed) return void rpc('log.close', { viewId: view.viewId }).catch(() => {});
      this.viewId = view.viewId;
      await this.apply(view, 'filter');
      const newer = this.early.get(view.viewId);
      this.early.clear();
      if (newer) await this.apply(newer, 'refresh');
      this.syncOptions();
    } catch (e) {
      this.early.clear();
      this.fail('load', e);
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.stalled);
    if (this.viewId) rpc('log.close', { viewId: this.viewId }).catch(() => {});
    this.viewId = null;
  }

  private async busy<T>(fn: () => Promise<T>): Promise<T> {
    this.state.setState((s) => ({ busy: s.busy + 1 }));
    try {
      return await fn();
    } finally {
      this.state.setState((s) => ({ busy: s.busy - 1 }));
    }
  }

  private fail(kind: 'load' | 'filter', e: unknown) {
    const err = toRpcError(e);
    if (this.disposed || err.canceled) return;
    // 出错时不再显示旧结果，否则会误以为它符合当前过滤条件。
    this.source.prepare(-1, 0).commit();
    this.applySeq++;
    this.latestVersion = -1;
    this.state.setState({ view: null, error: { kind, message: err.message }, selection: emptySelection, selected: [], selectedCount: 0 });
  }

  /** 后端推送；返回该视图是否属于自己。 */
  onUpdated(view: LogViewInfo, error?: string): boolean {
    if (this.viewId === view.viewId) {
      if (error) {
        clearTimeout(this.stalled);
        this.state.setState({ partial: true });
        notify({ type: 'error', key: 'log.refresh', title: tr('Error loading commits', '加载提交出错'), content: error, actions: [{ text: tr('Refresh', '刷新'), run: () => this.refresh() }] });
      } else if (!this.state.getState().error) void this.apply(view, 'refresh');
      return true;
    }
    if (this.opening && !this.viewId) this.early.set(view.viewId, view);
    return false;
  }

  /** 重新读取仓库。background 为仓库变化触发，失败只弹通知。 */
  async refresh(background = false): Promise<void> {
    if (!this.viewId) return this.open();
    const viewId = this.viewId;
    try {
      const view = await this.busy(() => rpc('log.refresh', { viewId }));
      this.state.setState({ error: null, partial: false });
      await this.apply(view, 'refresh');
    } catch (e) {
      const err = toRpcError(e);
      if (this.disposed || err.canceled) return;
      if (background || this.source.count) notify({ type: 'error', key: 'log.refresh', title: tr('Error loading commits', '加载提交出错'), content: err.message, actions: [{ text: tr('Refresh', '刷新'), run: () => this.refresh() }] });
      else this.fail('load', e);
    }
  }

  // ── 过滤与图选项 ──

  async setFilter(next: LogFilter): Promise<void> {
    const filter = normalizeFilter(next);
    if (sameFilter(filter, this.state.getState().filter) && !this.state.getState().error) return;
    this.state.setState({ filter });
    this.hooks.onFilter(filter);
    this.cancelCherryIfChanged(filter);
    if (!this.viewId) {
      if (!this.opening) return this.open();
      await this.opening;
      if (!this.viewId) return;
    }
    await this.runFilter();
  }
  updateFilter(patch: Partial<LogFilter>) {
    return this.setFilter({ ...this.state.getState().filter, ...patch });
  }

  private async runFilter() {
    const seq = ++this.filterSeq;
    const viewId = this.viewId!;
    try {
      const view = await this.busy(() => rpc('log.setFilter', { viewId, filter: this.state.getState().filter }));
      if (seq !== this.filterSeq || this.disposed) return;
      this.state.setState({ error: null, partial: false });
      await this.apply(view, 'filter');
    } catch (e) {
      if (seq === this.filterSeq) this.fail('filter', e);
    }
  }

  /** 图选项来自设置，变化后同步给后端。 */
  syncOptions() {
    const options = this.hooks.options();
    const key = JSON.stringify(options);
    if (!this.viewId || key === this.optionsKey) return;
    this.optionsKey = key;
    void this.change(() => rpc('log.setOptions', { viewId: this.viewId!, options }));
  }
  collapseAll = () => this.change(() => rpc('log.collapseAll', { viewId: this.viewId! }));
  expandAll = () => this.change(() => rpc('log.expandAll', { viewId: this.viewId! }));

  private async change(fn: () => Promise<LogViewInfo>) {
    if (!this.viewId) return;
    try {
      await this.apply(await this.busy(fn), 'graph');
    } catch (e) {
      notifyError(tr('Error loading commits', '加载提交出错'), e);
    }
  }

  // ── 视图替换 ──

  private async apply(view: LogViewInfo, reason: 'filter' | 'refresh' | 'graph'): Promise<void> {
    if (this.disposed || view.viewId !== this.viewId || view.version < this.latestVersion) return;
    const old = this.state.getState().view;
    this.latestVersion = view.version;
    this.watchStalled(view);
    if (old && old.version === view.version && old.rowCount === view.rowCount) {
      this.state.setState({ view });
      return;
    }
    const seq = ++this.applySeq;
    const anchor = this.scrollAnchor();
    const next = this.source.prepare(view.version, view.rowCount);
    const { commits, lead } = this.wanted;
    const targets = commits.slice(0, MAX_LOCATE);
    const all = anchor.key && !targets.some((c) => commitKey(c.root, c.hash) === anchor.key) ? [...targets, anchor.commit!] : targets;
    const found = await this.locateAll(all, view, next);
    if (seq !== this.applySeq || this.disposed) return;

    const rows = targets.map((c) => found.get(commitKey(c.root, c.hash))).filter((r): r is number => r !== undefined);
    const leadRow = found.get(lead) ?? rows[0];
    const at = anchor.key ? found.get(anchor.key) : undefined;
    let scroll: ScrollRequest | null = null;
    if (anchor.top && reason === 'refresh') scroll = { row: 0, offset: 0 };
    else if (at !== undefined) scroll = at - anchor.below < 0 ? { row: 0, offset: 0 } : { row: at - anchor.below, offset: anchor.offset };
    else if (reason === 'filter') scroll = { row: 0, offset: 0 };
    const page = this.pageSize();
    const from = scroll?.row ?? this.table?.visibleRange()[0] ?? 0;
    await next.load(from, from + page);
    if (seq !== this.applySeq || this.disposed) return;

    const selection = rows.length ? fromRows(rows, leadRow) : emptySelection;
    this.clearHover();
    next.commit();
    this.state.setState({ view, selection, scroll: scroll ?? this.state.getState().scroll });
    // 首屏里找不到、或被折叠起来时保留意愿，完整历史到达或展开后再恢复。
    this.updateSelected(selection, !view.complete || reason === 'graph');
  }

  private pageSize() {
    const [a, b] = this.table?.visibleRange() ?? [0, 0];
    return Math.max(40, b - a + 5);
  }

  /** 优先以可见的选中提交为锚点，其次首个可见行。below 为锚点在首个可见行之下的行数。 */
  private scrollAnchor(): { key: string; commit?: CommitId; below: number; offset: number; top: boolean } {
    const none = { key: '', below: 0, offset: 0, top: true };
    if (!this.table || !this.source.count) return none;
    const { row, offset } = this.table.scrollAnchor();
    const [, end] = this.table.visibleRange();
    const { selection } = this.state.getState();
    const visible = selectedRows(selection, MAX_SELECTED).find((r) => r >= row && r < end);
    const at = visible ?? row;
    const item = this.source.get(at);
    if (!item) return { ...none, top: row === 0 && offset === 0 };
    return { key: commitKey(item.root, item.hash), commit: item, below: at - row, offset, top: row === 0 && offset === 0 };
  }

  private async locateAll(commits: CommitId[], view: LogViewInfo, next: ReturnType<LogRowSource['prepare']>): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!commits.length || !view.rowCount) return out;
    if (!view.complete) {
      // 此时 log.locate 会等到全部加载完；先只在已有的行里找。
      const keys = new Set(commits.map((c) => commitKey(c.root, c.hash)));
      const rows = await next.load(0, 300);
      rows.forEach((r, i) => r && keys.has(commitKey(r.root, r.hash)) && out.set(commitKey(r.root, r.hash), i));
      return out;
    }
    await Promise.all(
      commits.map(async (c) => {
        const r = await rpc('log.locate', { viewId: view.viewId, query: c.hash, root: c.root }).catch(() => null);
        if (r?.kind === 'found') out.set(commitKey(c.root, c.hash), r.row);
      }),
    );
    return out;
  }

  /** 事件可能丢失（连接中断），久等不到时主动刷新一次。 */
  private watchStalled(view: LogViewInfo) {
    clearTimeout(this.stalled);
    if (!view.complete) this.stalled = setTimeout(() => void this.refresh(true), STALLED);
  }

  // ── 选择 ──

  setSelection = (selection: RowSelection) => {
    if (sameSelection(selection, this.state.getState().selection)) return;
    this.state.setState({ selection });
    this.updateSelected(selection, false);
  };

  private updateSelected(selection: RowSelection, keepWanted: boolean) {
    const seq = ++this.selectSeq;
    const rows = selectedRows(selection, MAX_SELECTED);
    const put = (list: (LogRow | undefined)[]) => {
      const selected = list.filter((r): r is LogRow => !!r);
      if (!(keepWanted && selected.length < this.wanted.commits.length)) {
        const lead = this.source.get(selection.lead);
        this.wanted = { commits: selected.map((r) => ({ root: r.root, hash: r.hash })), lead: lead ? commitKey(lead.root, lead.hash) : '' };
      }
      if (selected[0]) this.visit(selected[0]);
      const prev = this.state.getState().selected;
      const same = prev.length === selected.length && prev.every((r, i) => r === selected[i]);
      this.state.setState({ selected: same ? prev : selected, selectedCount: selectedCount(selection) });
    };
    const now = rows.map((r) => this.source.get(r));
    if (now.every(Boolean)) return put(now);
    void Promise.all(ranges(rows).map(([a, b]) => this.source.loadRange(a, b))).then(() => {
      if (seq === this.selectSeq && !this.disposed) put(rows.map((r) => this.source.get(r)));
    });
  }

  /** 与当前位置相同时不记，因此刷新后恢复选择、后退前进本身都不会改变记录。 */
  private visit({ root, hash }: CommitId) {
    const at = this.places[this.place];
    if (at?.hash === hash && at.root === root) return;
    this.places = [...this.places.slice(0, this.place + 1), { root, hash }].slice(-MAX_HISTORY);
    this.place = this.places.length - 1;
  }
  canNavigate = (step: 1 | -1) => !!this.places[this.place + step];
  /** 后退或前进到之前选中的提交。先移动位置，不可见的提交不会挡住更早的记录。 */
  async navigate(step: 1 | -1): Promise<void> {
    const to = this.places[this.place + step];
    if (!to) return;
    this.place += step;
    await this.jumpTo(to.hash, { root: to.root, commit: true });
  }

  /** 选中一行、滚动到中间并聚焦表格。 */
  select(row: number, focus = true) {
    this.setSelection(selectRow(row));
    this.state.setState({ scroll: { row, center: true, focus } });
  }

  // ── 跳转 ──

  /** 按引用名或哈希跳转；找不到时按规格提示。返回是否已跳转。 */
  async jumpTo(query: string, opts: { root?: Root; focus?: boolean; commit?: boolean; quiet?: boolean } = {}): Promise<boolean> {
    await this.open();
    if (!this.viewId) return false;
    const label = opts.commit ? tr(`Commit '${shortHash(query)}'`, `提交“${shortHash(query)}”`) : tr(`Commit or reference '${query}'`, `提交或引用“${query}”`);
    try {
      return await this.busy(async () => {
        let reread = false;
        for (let attempt = 0; attempt < 10; attempt++) {
          const r = await rpc('log.locate', { viewId: this.viewId!, query, root: opts.root });
          if (r.kind === 'notFound' && !reread) {
            // 刚创建的提交可能还没读进来（例如提取更改后立即跳转）。
            reread = true;
            await this.refresh(true);
            continue;
          }
          if (r.kind === 'notFound') {
            if (opts.quiet) return false;
            const hashLike = opts.commit || /^[0-9a-f]{4,64}$/i.test(query);
            notify({ type: 'warning', key: 'log.jump', content: hashLike ? tr(`${label} not found`, `未找到${label}`) : tr(`'${query}' does not look like a commit hash`, `“${query}”不像是提交哈希`) });
            return false;
          }
          if (r.kind === 'filteredOut') {
            this.offerUnfiltered(label, r);
            return false;
          }
          // 后端视图可能比界面上的新，等更新应用后行号才对得上。
          const [row] = this.source.count > r.row ? await this.source.loadRange(r.row, r.row + 1) : [];
          if (row && row.hash === r.hash && row.root === r.root) {
            this.select(r.row, opts.focus ?? true);
            return true;
          }
          await new Promise((done) => setTimeout(done, 50 * (attempt + 1)));
        }
        return false;
      });
    } catch (e) {
      notifyError(tr('Cannot navigate to the commit', '无法跳转到该提交'), e);
      return false;
    }
  }

  private offerUnfiltered(label: string, c: CommitId) {
    if (isEmptyFilter(this.state.getState().filter)) {
      // 没有过滤条件时仍不可见，说明被图选项（仅第一父提交等）隐藏。
      notify({ type: 'warning', key: 'log.jump', content: tr(`${label} doesn't match the filters`, `${label}不在当前视图中`), actions: [{ text: tr('View in new tab', '在新标签中查看'), run: () => this.hooks.openInNewTab({}, c) }] });
      return;
    }
    notify({
      type: 'warning',
      key: 'log.jump',
      content: tr(`${label} doesn't match the filters`, `${label}不符合过滤条件`),
      actions: [
        {
          text: tr('View and reset filters', '查看并重置过滤条件'),
          run: async () => {
            await this.setFilter({});
            await this.jumpTo(c.hash, { root: c.root, commit: true });
          },
        },
        { text: tr('View in new tab', '在新标签中查看'), run: () => this.hooks.openInNewTab({}, c) },
      ],
    });
  }

  async adjacent(direction: 'parent' | 'child'): Promise<{ row: number; commit: LogRow }[]> {
    const { view, selection } = this.state.getState();
    if (!view || selectedCount(selection) !== 1) return [];
    const row = selection.ranges[0][0];
    try {
      const rows = await rpc('log.adjacent', { viewId: view.viewId, version: view.version, row, direction });
      return await Promise.all(rows.map(async (r) => ({ row: r, commit: (await this.source.loadRange(r, r + 1))[0]! }))).then((l) => l.filter((x) => x.commit));
    } catch (e) {
      if (toRpcError(e).code !== 'staleView') notifyError(tr('Cannot navigate to the commit', '无法跳转到该提交'), e);
      return [];
    }
  }

  // ── 图交互 ──

  /** 点击图元素；箭头目标不可见时返回 false。 */
  async clickGraph(row: number, e: GraphElement): Promise<boolean> {
    const view = this.state.getState().view;
    if (!view) return true;
    this.clearHover();
    try {
      const r = await rpc('log.graphClick', { viewId: view.viewId, version: view.version, row, elementId: e.id });
      await this.apply(r.view, 'graph');
      if (r.jumpTo === null) return !(e.t === 'edge' && e.arrow);
      this.select(r.jumpTo);
      return true;
    } catch (err) {
      if (toRpcError(err).code !== 'staleView') notifyError(tr('Cannot navigate to the commit', '无法跳转到该提交'), err);
      return true;
    }
  }

  hoverIds = (row: number) => this.hoverValue?.ids.get(row);
  subscribeHover = (cb: () => void) => {
    this.hoverListeners.add(cb);
    return () => {
      this.hoverListeners.delete(cb);
    };
  };

  private setHover(h: Hover | null) {
    if (h === this.hoverValue) return;
    this.hoverValue = h;
    this.hoverListeners.forEach((l) => l());
  }
  clearHover() {
    this.hoverSeq++;
    this.setHover(null);
  }

  /** 高亮所在的线性片段；指向箭头时返回跳转目标。 */
  async hoverGraph(row: number, element: number): Promise<{ row: number | null; hash: Hash | null } | null> {
    const view = this.state.getState().view;
    if (!view) return null;
    const seq = ++this.hoverSeq;
    try {
      const r = await rpc('log.graphHover', { viewId: view.viewId, version: view.version, row, elementId: element });
      if (seq !== this.hoverSeq) return null;
      this.setHover({ row, element, ids: new Map(r.selected.map((s) => [s.row, new Set(s.ids)])) });
      return r.jumpTo;
    } catch {
      // 悬停只是装饰，视图过期等失败时不高亮即可。
      return null;
    }
  }

  // ── 未摘取高亮 ──

  async setCherryPick(compare: { root: Root; source: string; target: string } | null, source: string | null, taskId?: string): Promise<void> {
    await this.open();
    if (!this.viewId) return;
    const view = await rpc('log.setCherryPickHighlight', { viewId: this.viewId, compare, taskId });
    this.state.setState({ cherrySource: compare ? source : null });
    await this.apply(view, 'graph');
  }

  private cancelCherryIfChanged(filter: LogFilter) {
    const source = this.state.getState().cherrySource;
    if (!source || (filter.branches?.length === 1 && filter.branches[0] === source)) return;
    this.state.setState({ cherrySource: null });
    if (this.viewId) void rpc('log.setCherryPickHighlight', { viewId: this.viewId, compare: null }).catch(() => {});
    notify({
      type: 'info',
      key: 'log.cherry',
      content: tr(`Highlighting of non-picked commits in '${source}' has been cancelled, because the branch filter was changed`, `分支过滤已更改，已取消对“${source}”中未拣选提交的高亮`),
    });
  }
}

/** 合并相邻行号，减少读取次数。 */
function ranges(rows: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && r === last[1]) last[1]++;
    else out.push([r, r + 1]);
  }
  return out;
}
