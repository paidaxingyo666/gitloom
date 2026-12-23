/** Push 对话框的状态：每个仓库的目标、待推提交、勾选；以及由此推导的可推送条件。 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { Hash, PushPreview, PushSpec, PushTarget, RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { sourceName } from './texts';

export const PAGE = 20;

export interface RepoRow {
  root: Root;
  name: string;
  fresh: boolean;
  /** 指定的来源（分支名或提交）；缺省为当前分支。 */
  from?: string;
  preview: PushPreview | null;
  target: PushTarget | null;
  /** 首次载入得到的默认目标；upstream 为真时它就是已有的跟踪分支。 */
  initial: { target: PushTarget; upstream: boolean } | null;
  /** 用户改过目标后，换远程时保留分支名。 */
  edited: boolean;
  loading: boolean;
  error: string | null;
  checked: boolean;
  /** 显示的提交数，点“...”翻倍。 */
  shown: number;
  setUpstream: boolean;
}

export interface PushState {
  rows: RepoRow[];
  /** 正在编辑目标的仓库。 */
  editing: Root[];
}

export const sameTarget = (a: PushTarget | null, b: PushTarget | null) => a?.remote === b?.remote && a?.branch === b?.branch;

/** 已有跟踪分支且目标不同于它时，才提供“设为上游”。 */
export const offersUpstream = (r: RepoRow, target = r.target): boolean => !!r.initial?.upstream && !!target?.branch && !sameTarget(target, r.initial.target) && !r.from;

export const canPushRow = (r: RepoRow): boolean => !r.fresh && !r.loading && !r.error && !!r.target?.branch && !!r.preview?.source;

/** 不能推送的原因；null 表示可以。单仓库没有新提交也允许推送（只推标签或新建分支）。 */
export function pushBlocked(s: PushState): string | null {
  if (s.editing.length) return tr('Finish editing the push target first', '请先结束推送目标的编辑');
  const checked = s.rows.filter((r) => r.checked);
  if (!checked.length) return tr('Select a repository to push', '请选择要推送的仓库');
  if (checked.some((r) => r.loading)) return tr('Loading commits…', '正在加载提交…');
  const bad = checked.find((r) => !canPushRow(r));
  return bad ? (rowProblem(bad) ?? tr('Cannot push', '无法推送')) : null;
}

export const prohibited = (s: PushState): PushTarget | null => s.rows.find((r) => r.checked && r.preview?.protected)?.target ?? null;

export function rowProblem(r: RepoRow): string | null {
  if (r.fresh) return tr('Empty repository', '空仓库');
  if (r.error) return r.error;
  if (!r.loading && !r.preview?.source) return tr('Cannot push', '无法推送');
  return null;
}

export const sourceLabel = (r: RepoRow, repo: RepoInfo | undefined): string => sourceName(r.preview?.source ?? r.from ?? repo?.branch ?? 'HEAD');

export function specsOf(s: PushState): PushSpec[] {
  return s.rows
    .filter((r) => r.checked && canPushRow(r))
    .map((r) => ({ root: r.root, source: r.preview!.source!, target: r.target!, ...(offersUpstream(r) ? { setUpstream: r.setUpstream } : null) }));
}

/** 键入时即把引用名中的非法字符换成下划线，与 IDEA 一致。 */
export function cleanBranch(name: string): string {
  return name
    .replace(/^[-/]+/, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\s~^:?*[\\\x00-\x1f\x7f]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/\/\/+/g, '/')
    .replace(/@\{/g, '@_')
    .replace(/(^|\/)\./g, '$1_');
}

/** 编辑结束时再去掉只在结尾非法的部分，避免打断输入。 */
export const finishBranch = (name: string): string => cleanBranch(name.trim()).replace(/(\.lock|[./])+$/, '');

export class PushModel {
  readonly use: UseBoundStore<StoreApi<PushState>>;
  private seq = new Map<Root, number>();
  private pendingFirst = new Set<Root>();
  private disposed = false;

  constructor(repos: RepoInfo[], o: { checked: Root[]; from?: string }) {
    this.use = create<PushState>(() => ({
      editing: [],
      rows: repos.map((r) => ({
        root: r.root, name: r.name, fresh: r.fresh, from: o.from, preview: null, target: null, initial: null, edited: false,
        loading: !r.fresh, error: null, checked: !r.fresh && o.checked.includes(r.root), shown: PAGE, setUpstream: false,
      })),
    }));
    for (const r of repos) if (!r.fresh) this.pendingFirst.add(r.root);
  }

  /** 载入尚未载入的仓库；全部完成（含失败）后返回。 */
  async start(): Promise<void> {
    this.disposed = false;
    await Promise.all([...this.pendingFirst].map((root) => this.load(root)));
  }

  dispose() {
    this.disposed = true;
  }

  private patch(root: Root, p: Partial<RepoRow>) {
    this.use.setState((s) => ({ rows: s.rows.map((r) => (r.root === root ? { ...r, ...p } : r)) }));
  }

  row(root: Root) {
    return this.use.getState().rows.find((r) => r.root === root)!;
  }

  /** target 缺省由后端推导默认目标。较早的请求晚到时丢弃。 */
  async load(root: Root, target?: PushTarget): Promise<void> {
    const n = (this.seq.get(root) ?? 0) + 1;
    this.seq.set(root, n);
    this.patch(root, { loading: true, error: null, ...(target ? { target } : null) });
    try {
      const preview = await rpc('sync.pushPreview', { root, source: this.row(root).from, target });
      if (this.disposed || this.seq.get(root) !== n) return;
      const first = !this.row(root).initial;
      const t = preview.target;
      this.patch(root, {
        preview, target: t, loading: false, shown: PAGE,
        ...(first && t ? { initial: { target: t, upstream: !!preview.isUpstream } } : null),
        // 多仓库时，初次载入后没有可推内容的仓库自动取消勾选。
        ...(this.pendingFirst.has(root) && this.use.getState().rows.length > 1 && !preview.commits.length && !(preview.newBranch && t) ? { checked: false } : null),
      });
    } catch (e) {
      if (this.disposed || this.seq.get(root) !== n) return;
      this.patch(root, { loading: false, preview: null, error: toRpcError(e).message });
    }
    this.pendingFirst.delete(root);
  }

  toggle(roots: Root[]) {
    const rows = this.use.getState().rows.filter((r) => roots.includes(r.root) && !r.fresh);
    const checked = !rows.every((r) => r.checked);
    this.use.setState((s) => ({ rows: s.rows.map((r) => (rows.some((x) => x.root === r.root) ? { ...r, checked } : r)) }));
  }

  edit(roots: Root[]) {
    this.use.setState((s) => ({ editing: s.rows.filter((r) => roots.includes(r.root) && r.target).map((r) => r.root) }));
  }

  cancelEdit() {
    this.use.setState({ editing: [] });
  }

  /** 结束编辑；内容变化则勾选该仓库并重新载入提交。 */
  commitEdit(root: Root, branch: string, setUpstream: boolean) {
    const r = this.row(root);
    this.use.setState((s) => ({ editing: s.editing.filter((x) => x !== root) }));
    this.patch(root, { setUpstream });
    if (!r.target || branch === r.target.branch) return;
    this.patch(root, { edited: true, checked: true });
    void this.load(root, { remote: r.target.remote, branch });
  }

  setRemote(root: Root, remote: string) {
    const r = this.row(root);
    if (r.target?.remote === remote) return;
    // 换回默认远程且没有改过分支名时，恢复默认目标。
    const back = !r.edited && r.initial?.target.remote === remote ? r.initial.target : undefined;
    const branch = r.edited && r.target ? r.target.branch : (r.preview?.source && !r.from ? r.preview.source : r.target?.branch);
    if (!branch && !back) return void this.load(root);
    this.patch(root, { checked: true });
    void this.load(root, back ?? { remote, branch: branch! });
  }

  /** 新增远程后重新推导默认目标。 */
  remoteDefined(root: Root, remote: string) {
    this.patch(root, { checked: true });
    if (this.row(root).target) this.setRemote(root, remote);
    else void this.load(root);
  }

  showMore(root: Root) {
    this.patch(root, { shown: this.row(root).shown * 2 });
  }
}

export interface CommitRef {
  root: Root;
  hash: Hash;
}
