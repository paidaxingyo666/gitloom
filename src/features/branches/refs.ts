/** 引用、当前分支与“作用于哪些仓库”的判断，弹窗、仪表盘、菜单共用。 */
import type { LocalBranch, RemoteBranch, RepoInfo, Root, Tag } from '@/api/contract';
import { tr } from '@/i18n';
import { activeRepo, getRepo, useProject } from '@/state/project';
import { getSettings } from '@/state/settings';
import { splitRemote, truncateName } from './names';

export type BranchKind = 'local' | 'remote' | 'tag';

export interface BranchTarget {
  roots: Root[];
  name: string;
  kind: BranchKind;
}

export type AnyRef = LocalBranch | RemoteBranch | Tag;

export const reposOf = (roots: Root[]): RepoInfo[] => roots.map(getRepo).filter((r): r is RepoInfo => !!r);
export const allRoots = (): Root[] => useProject.getState().repos.map((r) => r.root);
export const isMultiRoot = () => useProject.getState().repos.length > 1;
/** 分支操作是否同时作用于全部仓库。 */
export const syncRoots = () => getSettings().git.syncBranches;

/** 从工具栏、菜单触发的分支操作的作用范围。 */
export function operationRoots(): Root[] {
  if (syncRoots()) return allRoots();
  const r = activeRepo();
  return r ? [r.root] : [];
}

export const refsOf = (repo: RepoInfo, kind: BranchKind): readonly AnyRef[] => (kind === 'local' ? repo.localBranches : kind === 'remote' ? repo.remoteBranches : repo.tags);

/** 按名称的索引，随仓库信息对象缓存：上万个引用时逐个线性查找会卡住界面。 */
const indexes = new WeakMap<readonly AnyRef[], Map<string, AnyRef>>();
function indexOf(list: readonly AnyRef[]): Map<string, AnyRef> {
  let m = indexes.get(list);
  if (!m) indexes.set(list, (m = new Map(list.map((b) => [b.name, b]))));
  return m;
}
export const findRef = (repo: RepoInfo, kind: BranchKind, name: string): AnyRef | undefined => indexOf(refsOf(repo, kind)).get(name);
export const localBranch = (repo: RepoInfo, name: string) => findRef(repo, 'local', name) as LocalBranch | undefined;
export const remoteBranch = (repo: RepoInfo, name: string) => findRef(repo, 'remote', name) as RemoteBranch | undefined;
export const rootsWith = (roots: Root[], kind: BranchKind, name: string): Root[] => reposOf(roots).filter((r) => findRef(r, kind, name)).map((r) => r.root);

/** 传给 git 的写法：标签用全名，避免与同名分支混淆。 */
export const revOf = (t: Pick<BranchTarget, 'kind' | 'name'>) => (t.kind === 'tag' ? `refs/tags/${t.name}` : t.name);

/** 完整引用名：分支与标签同名时短名会被 git 解析成标签。 */
export const fullRef = (t: Pick<BranchTarget, 'kind' | 'name'>) => `refs/${{ local: 'heads', remote: 'remotes', tag: 'tags' }[t.kind]}/${t.name}`;

/** 按名称给出的分支：有同名标签时用全名，git 会优先取标签。 */
export function branchRev(repo: RepoInfo, name: string): string {
  if (!findRef(repo, 'tag', name)) return name;
  const kind = (['local', 'remote'] as const).find((k) => findRef(repo, k, name));
  return kind ? fullRef({ kind, name }) : name;
}

/** 同一个分支名用于多个仓库时的写法：任一仓库有同名标签就用全名，它在其他仓库中同样有效。 */
export const branchRevIn = (roots: Root[], name: string): string => reposOf(roots).map((r) => branchRev(r, name)).find((rev) => rev !== name) ?? name;

/** 变基过程中 HEAD 是游离的，当前分支取正在变基的那个。 */
export const branchOf = (r: RepoInfo): string | null => r.branch ?? r.rebase?.branch ?? null;

/** 游离状态下 HEAD 恰好位于的标签。 */
export function tagAtHead(r: RepoInfo): string | undefined {
  if (r.state !== 'detached' || !r.head) return undefined;
  if (!headTags.has(r)) headTags.set(r, r.tags.find((t) => t.hash === r.head)?.name);
  return headTags.get(r);
}
const headTags = new WeakMap<RepoInfo, string | undefined>();

/** 各仓库共同的当前位置：分支名，游离时为短哈希；不一致返回 null。 */
export function commonCurrent(roots: Root[]): string | null {
  const names = new Set(reposOf(roots).map((r) => branchOf(r) ?? r.head?.slice(0, 7) ?? null));
  return names.size === 1 ? ([...names][0] ?? null) : null;
}

export function isCurrentIn(repo: RepoInfo, t: Pick<BranchTarget, 'kind' | 'name'>): boolean {
  if (t.kind === 'local') return branchOf(repo) === t.name;
  return t.kind === 'tag' && tagAtHead(repo) === t.name;
}

/** 各仓库是否处在不同分支或状态。 */
export function haveDiverged(repos: readonly RepoInfo[]): boolean {
  return new Set(repos.map((r) => `${r.state} ${r.branch ?? r.head}`)).size > 1;
}

export const remoteNames = (repo: RepoInfo) => repo.remotes.map((r) => r.name);

/** 远程分支去掉远程名后的名称。 */
export function shortRemoteName(roots: Root[], name: string): string {
  for (const r of reposOf(roots)) {
    const known = remoteBranch(r, name);
    if (known) return known.shortName;
    const s = splitRemote(name, remoteNames(r));
    if (s) return s.branch;
  }
  return name.slice(name.indexOf('/') + 1);
}

/** 受保护分支：设置里的正则整串匹配，对象是去掉远程名后的名称。 */
export function isProtected(shortName: string): boolean {
  return getSettings().git.protectedBranches.some((p) => {
    try {
      return new RegExp(`^(?:${p})$`).test(shortName);
    } catch {
      return p === shortName;
    }
  });
}

export const repoNames = (roots: Root[]) => reposOf(roots).map((r) => r.name);

export interface WidgetText {
  text: string;
  icon: string;
  tooltip: string;
}

/** 主工具栏分支控件的文字、图标与提示。 */
export function widgetText(r: RepoInfo, multi: boolean): WidgetText {
  const branch = truncateName(branchOf(r) ?? '');
  const busy = (text: string, tooltip: string): WidgetText => ({ text, icon: 'statusWarning', tooltip });
  switch (r.state) {
    case 'detached':
    case 'bisecting': {
      const tag = tagAtHead(r);
      const tooltip = tr("Git: Detached HEAD doesn't point to any branch", 'Git：游离的 HEAD 未指向任何分支');
      if (tag) return { text: truncateName(tag), icon: 'branchLabel', tooltip };
      return busy(r.head ? r.head.slice(0, 8) : tr('<unknown>', '<未知>'), r.state === 'bisecting' ? tr('Git: Bisect in progress', 'Git：正在二分查找') : tooltip);
    }
    case 'merging': return busy(tr(`Merging ${branch}`, `正在合并 ${branch}`), tr('Git: Merge in progress', 'Git：正在合并'));
    case 'rebasing': return busy(tr(`Rebasing ${branch}`, `正在变基 ${branch}`), tr('Git: Rebase in progress', 'Git：正在变基'));
    case 'cherryPicking': return busy(tr(`Cherry-picking in ${branch}`, `正在 ${branch} 中优选`), tr('Git: Cherry-pick in progress', 'Git：正在优选'));
    case 'reverting': return busy(tr(`Reverting in ${branch}`, `正在 ${branch} 中还原`), tr('Git: Revert in progress', 'Git：正在还原'));
    case 'applying': return busy(tr(`Applying patches in ${branch}`, `正在 ${branch} 中应用补丁`), tr('Git: Applying patches', 'Git：正在应用补丁'));
    default: {
      const full = branchOf(r) ?? '';
      return { text: branch, icon: 'branch', tooltip: multi ? tr(`${full} in ${r.name}`, `${full}（${r.name}）`) : full };
    }
  }
}
