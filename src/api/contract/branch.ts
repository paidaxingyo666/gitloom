import type { FileChange, Hash, RepoPath, Root, RootError, TaskArg } from './common';

/** 普通：遇到本地改动冲突就停下并报告；smart：先保存本地改动，完成后恢复；force：丢弃冲突的本地改动。 */
export type CheckoutMode = 'normal' | 'smart' | 'force';

/**
 * 可能跨多个仓库的操作结果。
 * - localChanges / untracked：git 因会覆盖文件而拒绝，未做任何改变的仓库在 errors 里没有条目。
 * - force 检出会连带删除未跟踪文件（已跟踪文件的位置被目录占着等）时不执行，列在 untracked。
 * - succeeded 非空而整体失败时，前端提示是否回滚（branch.rollbackCheckout 等）。
 * - 遇到第一个问题就停下，尚未处理的仓库不出现在任何列表里；重试时传“全部仓库 − succeeded − skipped”。
 * - errors[].reason：invalidRef、alreadyExists、checkedOut（被其他工作树占用）、upstreamFailed、saveFailed、
 *   restoreFailed、unsetUpstreamFailed、notFound、canceled。
 */
export interface MultiRootResult {
  succeeded: Root[];
  /** 因为没有该分支等原因跳过。 */
  skipped: Root[];
  localChanges: { root: Root; files: RepoPath[] }[];
  untracked: { root: Root; files: RepoPath[] }[];
  /** 有未合并文件，必须先解决冲突。 */
  unmerged: Root[];
  /** 产生了需要解决的冲突。 */
  conflicts: Root[];
  errors: RootError[];
  /** smart 模式恢复本地改动时出现冲突；此时改动仍保存在 stash/shelf。 */
  restoreConflicts: {
    root: Root;
    files: RepoPath[];
    savedAs: 'stash' | 'shelf';
    shelfId?: string;
    hash?: Hash;
    /** 工作区已恢复、没有冲突；只是 files 在暂存区中与工作区不同的内容放不回去，仍在 savedAs 中。 */
    indexOnly?: boolean;
  }[];
  /** 每个仓库操作前的位置，供回滚使用。 */
  previous: { root: Root; branch: string | null; hash: Hash | null }[];
}

export interface BranchCommands {
  /**
   * 检出本地分支、标签或任意版本（后两者进入游离状态）。没有该引用的仓库进入 skipped。
   * 标签请传 refs/tags/<name>，避免与同名分支混淆。
   */
  'branch.checkout': { args: { roots: Root[]; ref: string; detach?: boolean; mode: CheckoutMode } & TaskArg; result: MultiRootResult };
  /**
   * 新建分支。start 缺省为 HEAD；checkout 时可配合 mode。overwrite 对应 -B/-f。
   * track：字符串指定上游，false 不跟踪，缺省按 git 默认（start 为远程分支时自动跟踪；传 `<name>^0` 则不跟踪）。
   */
  'branch.create': {
    args: { roots: Root[]; name: string; start?: string; checkout: boolean; overwrite?: boolean; track?: string | false; mode: CheckoutMode } & TaskArg;
    result: MultiRootResult;
  };
  /**
   * 部分仓库失败后，把已成功的仓库恢复到 previous（只传 succeeded 对应的条目）。用户改动会先保存再恢复，不会丢弃。
   * deleteBranch 只处理本次运行中由 branch.create 建立的分支：新建的删除，覆盖的恢复原位置；其他仓库进入 skipped。
   * 建好之后分支又有了新提交时，该仓库什么都不做，errors[].reason=branchMoved。
   */
  'branch.rollbackCheckout': { args: { previous: MultiRootResult['previous']; deleteBranch?: string } & TaskArg; result: MultiRootResult };
  'branch.rename': { args: { roots: Root[]; oldName: string; newName: string; unsetUpstream?: boolean }; result: MultiRootResult };
  /**
   * 不加 force 且未完全合并时返回 code=notFullyMerged，details={root, branch, base, commits:number}，此时任何仓库都没有删除。
   * 没有该分支的仓库被忽略；所有仓库都没有时 errors[].reason=notFound。
   */
  'branch.delete': {
    args: { roots: Root[]; name: string; force: boolean };
    result: { deleted: { root: Root; hash: Hash; upstream?: string; merged: boolean; base?: string }[]; errors: RootError[] };
  };
  /** 撤销删除。 */
  'branch.restore': { args: { items: { root: Root; name: string; hash: Hash; upstream?: string }[] }; result: null };
  /** errors[].reason：protectedBranch、notFound、authFailed。有错误时不删除 deleteTracking 中的本地分支。 */
  'branch.deleteRemote': { args: { roots: Root[]; remoteBranch: string; deleteTracking?: string[] } & TaskArg; result: { errors: RootError[]; /** 一并强制删除的本地分支，可用 branch.restore 恢复。 */ deletedLocal?: { root: Root; name: string; hash: Hash; upstream?: string; merged: boolean; base?: string }[] } };
  'branch.setUpstream': { args: { root: Root; branch: string; upstream: string | null }; result: null };
  /** git check-ref-format --branch；同时给出是否与现有分支重名或前缀冲突。 */
  'branch.validateName': { args: { roots: Root[]; name: string }; result: { valid: boolean; existsLocal: Root[]; existsRemote: Root[]; prefixConflict: string | null } };
  /** 两个分支互相独有的提交数与差异文件。 */
  'branch.compare': { args: { root: Root; a: string; b: string }; result: { onlyInA: number; onlyInB: number; files: FileChange[] } };

  /** 同名且未加 force 时 code=alreadyExists。恢复已删除的标签：target 传 tag.delete 返回的 hash（附注标签会原样恢复）。 */
  'tag.create': { args: { root: Root; name: string; target?: string; message?: string; force?: boolean }; result: null };
  'tag.delete': { args: { roots: Root[]; name: string }; result: { deleted: { root: Root; hash: Hash }[]; errors: RootError[] } };
  /** 被拒绝时 code=rejected，details.reason；删除时远程没有该标签 code=tagNotOnRemote；expected 为删除时远程标签应有的 hash（tag.delete 返回的），不符则 rejected（stale info）；认证失败 code=authFailed。 */
  'tag.push': { args: { root: Root; remote: string; name: string; delete?: boolean; expected?: Hash } & TaskArg; result: null };

  'remote.add': { args: { root: Root; name: string; url: string } & TaskArg; result: null };
  /** 保存前试连 URL（ls-remote）。失败时仍可由用户决定继续保存。 */
  'remote.check': { args: { root: Root; url: string } & TaskArg; result: { ok: boolean; error?: string } };
  'remote.edit': { args: { root: Root; oldName: string; name: string; url: string } & TaskArg; result: null };
  'remote.remove': { args: { root: Root; name: string }; result: null };

  /** ref 为远程分支且未给 newBranch 时，自动建立同名本地分支。目标非空或分支已存在 code=alreadyExists；分支被占用 code=checkedOut。 */
  'worktree.add': { args: { root: Root; path: string; ref: string; newBranch?: string } & TaskArg; result: null };
  /** 有未提交改动且未 force 时返回 code=worktreeDirty；已锁定返回 code=worktreeLocked（force 也不越过锁）。 */
  'worktree.remove': { args: { root: Root; path: string; force: boolean }; result: null };
  'worktree.prune': { args: { root: Root }; result: null };
  'worktree.lock': { args: { root: Root; path: string; lock: boolean }; result: null };

  'submodule.update': { args: { root: Root; init: boolean; recursive: boolean } & TaskArg; result: null };
}
