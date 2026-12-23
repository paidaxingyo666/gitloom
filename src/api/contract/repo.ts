import type { Hash, ProjectId, Root, TaskArg } from './common';

export type RepoState = 'normal' | 'detached' | 'merging' | 'rebasing' | 'cherryPicking' | 'reverting' | 'bisecting' | 'applying';

export interface TrackInfo {
  /** 例如 origin/main */
  upstream: string;
  remote: string;
  /** 远程上的分支名，例如 main */
  remoteBranch: string;
  ahead: number;
  behind: number;
  /** 上游引用已被删除。 */
  gone: boolean;
  /** 分支很多时 ahead/behind 尚在后台计算（此时均为 0）；算完会广播 repo.changed。 */
  pending?: boolean;
}

export interface LocalBranch {
  name: string;
  hash: Hash;
  tracking?: TrackInfo;
  favorite: boolean;
  /** 被其他工作树检出时为该工作树路径。 */
  worktree?: string;
  /** 最近一次提交时间（秒）。 */
  time: number;
}

export interface RemoteBranch {
  /** 完整短名，例如 origin/feature/x */
  name: string;
  remote: string;
  /** 去掉远程名后的部分，例如 feature/x */
  shortName: string;
  hash: Hash;
  favorite: boolean;
  time: number;
}

export interface Tag {
  name: string;
  /** 指向的提交（附注标签已解引用）。 */
  hash: Hash;
  annotated: boolean;
  favorite: boolean;
  time: number;
}

export interface Remote {
  name: string;
  url: string;
  pushUrl?: string;
}

export interface Worktree {
  path: string;
  hash: Hash;
  branch?: string;
  isMain: boolean;
  isCurrent: boolean;
  locked: boolean;
  prunable: boolean;
}

/** 变基进度。 */
export interface RebaseProgress {
  /** 正在被变基的分支。 */
  branch?: string;
  onto?: Hash;
  current: number;
  total: number;
  /** 停在 edit 步骤（而非冲突）。 */
  stoppedForEdit: boolean;
  currentCommit?: Hash;
}

export interface RepoInfo {
  root: Root;
  /** 显示名：根目录名，多个同名时带上级目录。 */
  name: string;
  /** 空仓库尚无提交。 */
  fresh: boolean;
  state: RepoState;
  head: Hash | null;
  /** 当前分支；游离状态为 null（变基中仍为 null，分支见 rebase.branch）。 */
  branch: string | null;
  rebase?: RebaseProgress;
  /** 合并/cherry-pick/revert 进行中的对方提交。 */
  operationHead?: Hash;
  localBranches: LocalBranch[];
  remoteBranches: RemoteBranch[];
  tags: Tag[];
  remotes: Remote[];
  /** 最近 50 次检出涉及的本地分支，按时间倒序，含当前分支。 */
  recentBranches: string[];
  worktrees: Worktree[];
  /** hash 为父仓库暂存区记录的提交。 */
  submodules: { path: string; hash: Hash }[];
  /** 是否为子模块自身。 */
  isSubmodule: boolean;
  shallow: boolean;
  /** 未解决冲突的文件数。 */
  conflictCount: number;
  stashCount?: number;
}

/** 变化类别：前端据此决定刷新哪些数据。 */
export type RepoChangeKind = 'worktree' | 'index' | 'head' | 'refs' | 'state' | 'config' | 'stash';

export interface RepoCommands {
  'repo.list': { args: { project: ProjectId }; result: RepoInfo[] };
  'repo.info': { args: { root: Root }; result: RepoInfo };
  /** 用户点刷新：重新读取一切并广播 repo.changed。 */
  'repo.refresh': { args: { project: ProjectId } & TaskArg; result: RepoInfo[] };
  /** 仓库须属于某个已打开的项目，否则 code=notFound。 */
  'repo.setFavorite': { args: { root: Root; kind: 'local' | 'remote' | 'tag'; name: string; favorite: boolean }; result: null };
  /** 解析任意版本表达式（分支、标签、短哈希、HEAD~2 …）。无法解析返回 null。 */
  'repo.resolve': { args: { root: Root; rev: string }; result: Hash | null };
  'repo.getConfig': { args: { root: Root; key: string }; result: string | null };
  /** value 为 null 表示删除该项。 */
  'repo.setConfig': { args: { root: Root; key: string; value: string | null; global?: boolean }; result: null };
}

export interface RepoEvents {
  /** 后端监听到仓库变化（已去抖）。 */
  'repo.changed': { project: ProjectId; root: Root; kinds: RepoChangeKind[] };
}
