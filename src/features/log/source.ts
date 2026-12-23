/**
 * 提交表的数据源。表格要求 source 引用稳定，否则会重算列宽并丢失滚动；
 * 这里固定外层，视图内容变化时在新页面准备好之后整体替换内层。
 */
import type { LogRow } from '@/api/contract';
import { AsyncRowSource, type RowSource } from '@/ui/list';

type Load = (from: number, count: number, version: number) => Promise<LogRow[]>;

const PAGE = 100;
const MAX_CACHE = 40_000;
export const commitKey = (root: string, hash: string) => `${root}\u0000${hash}`;

export class LogRowSource implements RowSource<LogRow> {
  private inner: AsyncRowSource<LogRow>;
  private unsubscribe: () => void;
  private listeners = new Set<() => void>();
  private rev = 0;
  private last: [number, number] = [0, 0];
  /** 见过的提交，用于 fixup 目标查找等只看缓存的功能。 */
  private seen = new Map<string, LogRow>();

  constructor(private load: Load, private onError: (e: unknown) => void) {
    this.inner = this.create();
    this.unsubscribe = this.inner.subscribe(this.emit);
  }

  private create() {
    return new AsyncRowSource<LogRow>({
      pageSize: PAGE,
      load: async (from, count, version) => {
        const rows = await this.load(from, count, version);
        if (this.seen.size > MAX_CACHE) this.seen.clear();
        for (const r of rows) this.seen.set(commitKey(r.root, r.hash), r);
        return rows;
      },
      onError: (e) => this.onError(e),
    });
  }

  get count() {
    return this.inner.count;
  }
  get(i: number) {
    return this.inner.get(i);
  }
  ensure(from: number, to: number) {
    this.last = [from, to];
    this.inner.ensure(from, to);
  }
  retry() {
    this.inner.retry();
  }
  loadRange(from: number, to: number) {
    return this.inner.loadRange(from, to);
  }
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  version = () => this.rev;
  cached(root: string, hash: string): LogRow | undefined {
    return this.seen.get(commitKey(root, hash));
  }

  /** 预先读取新视图的若干区间，返回可原子替换的内层。 */
  prepare(version: number, count: number) {
    const next = this.create();
    next.setView(version, count, false);
    return {
      load: async (from: number, to: number) => (count ? next.loadRange(Math.max(0, from), Math.min(count, to)) : []),
      get: (i: number) => next.get(i),
      commit: () => {
        this.unsubscribe();
        this.inner = next;
        this.unsubscribe = next.subscribe(this.emit);
        next.ensure(...this.last);
        this.emit();
      },
    };
  }

  private emit = () => {
    this.rev++;
    this.listeners.forEach((l) => l());
  };
}
