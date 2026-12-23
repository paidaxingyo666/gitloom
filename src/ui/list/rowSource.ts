/** 表格/列表的数据来源。数组可以直接用；大数据集用 AsyncRowSource 按窗口分页读取。 */
export interface RowSource<T> {
  readonly count: number;
  get(index: number): T | undefined;
  /** 可见区间变化时调用，未加载的行由此触发请求。 */
  ensure?(from: number, to: number): void;
  subscribe?(cb: () => void): () => void;
  /** 每次内容变化加一，配合 subscribe 触发重渲。 */
  version?(): number;
}

export const arraySource = <T>(rows: readonly T[]): RowSource<T> => ({ count: rows.length, get: (i) => rows[i] });

export interface AsyncRowSourceOptions<T> {
  /** 读取 [from, from + count)。viewVersion 为发起时的视图版本。 */
  load: (from: number, count: number, viewVersion: number) => Promise<readonly T[]>;
  pageSize?: number;
  /** 缓存的最大页数，超出后丢弃离可见区最远的页。 */
  maxPages?: number;
  maxParallel?: number;
  /** 视图已更换后的失败不会回调。 */
  onError?: (e: unknown) => void;
}

interface Page<T> {
  view: number;
  rows: readonly T[];
}

export class AsyncRowSource<T> implements RowSource<T> {
  count = 0;
  private view = 0;
  private rev = 0;
  private pages = new Map<number, Page<T>>();
  private loading = new Set<number>();
  private failed = new Set<number>();
  private wanted: number[] = [];
  private center = 0;
  private last: [number, number] = [0, 0];
  private listeners = new Set<() => void>();
  private readonly size: number;
  private readonly maxPages: number;
  private readonly parallel: number;

  constructor(private readonly opts: AsyncRowSourceOptions<T>) {
    this.size = opts.pageSize ?? 100;
    this.maxPages = opts.maxPages ?? 200;
    this.parallel = opts.maxParallel ?? 3;
  }

  /**
   * 换成新的视图（过滤、刷新、折叠后）。keepStale 时旧行继续显示直到新行到达，避免闪烁；
   * 行的含义完全改变（例如换了过滤器）时传 false。
   */
  setView(viewVersion: number, count: number, keepStale = true) {
    if (viewVersion === this.view && count === this.count && this.pages.size) return;
    this.view = viewVersion;
    this.count = count;
    if (!keepStale) this.pages.clear();
    this.loading.clear();
    this.failed.clear();
    this.wanted = [];
    this.emit();
    this.ensure(...this.last);
  }

  get(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.pages.get(Math.floor(index / this.size))?.rows[index % this.size];
  }

  /** 该行是否已是当前视图的数据（而非暂留的旧数据）。 */
  isFresh(index: number): boolean {
    return this.pages.get(Math.floor(index / this.size))?.view === this.view;
  }

  ensure(from: number, to: number) {
    this.last = [from, to];
    if (!this.count) return;
    const max = Math.floor((this.count - 1) / this.size);
    const a = Math.max(0, Math.floor(from / this.size));
    const b = Math.min(max, Math.floor(Math.max(from, to - 1) / this.size));
    this.center = (a + b) / 2;
    // 只保留最新窗口的需求：快速拖动滚动条时，掠过的页不再排队。
    const want: number[] = [];
    for (let p = a; p <= b; p++) want.push(p);
    if (b < max) want.push(b + 1);
    if (a > 0) want.push(a - 1);
    this.wanted = want.filter((p) => this.pages.get(p)?.view !== this.view && !this.loading.has(p) && !this.failed.has(p));
    this.pump();
  }

  /** 失败后重试可见区。 */
  retry() {
    this.failed.clear();
    this.ensure(...this.last);
  }

  /** 确保某区间已加载，例如键盘跳转、复制多行时。 */
  async loadRange(from: number, to: number): Promise<(T | undefined)[]> {
    const view = this.view;
    const jobs: Promise<unknown>[] = [];
    for (let p = Math.floor(from / this.size); p <= Math.floor((Math.min(to, this.count) - 1) / this.size); p++) {
      if (this.pages.get(p)?.view !== view) jobs.push(this.fetchPage(p));
    }
    await Promise.all(jobs);
    const out: (T | undefined)[] = [];
    for (let i = from; i < Math.min(to, this.count); i++) out.push(this.get(i));
    return out;
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  version = () => this.rev;

  private pump() {
    while (this.loading.size < this.parallel && this.wanted.length) void this.fetchPage(this.wanted.shift()!);
  }

  private async fetchPage(p: number) {
    const view = this.view;
    this.loading.add(p);
    try {
      const from = p * this.size;
      const rows = await this.opts.load(from, Math.min(this.size, this.count - from), view);
      if (view !== this.view) return;
      this.loading.delete(p);
      this.pages.set(p, { view, rows });
      this.evict();
      this.emit();
    } catch (e) {
      if (view !== this.view) return;
      this.loading.delete(p);
      this.failed.add(p);
      this.opts.onError?.(e);
    }
    this.pump();
  }

  private evict() {
    if (this.pages.size <= this.maxPages) return;
    const byDistance = [...this.pages.keys()].sort((a, b) => Math.abs(b - this.center) - Math.abs(a - this.center));
    for (const p of byDistance.slice(0, this.pages.size - this.maxPages)) this.pages.delete(p);
  }

  private emit() {
    this.rev++;
    this.listeners.forEach((l) => l());
  }
}
