import type { FileChange, Hash, ProjectId, Root, RootError, TaskArg } from './common';
import type { LogCommit } from './log';
import type { MultiRootResult } from './branch';

export interface PushTarget {
  remote: string;
  branch: string;
}

export interface PushSpec {
  root: Root;
  /** 本地分支名，或要推送到的提交哈希（Push All up to Here）。 */
  source: string;
  target: PushTarget;
  /** 缺省时：源是本地分支、尚无上游、且远程没有目标分支 → 设置。 */
  setUpstream?: boolean;
}

export interface PushPreview {
  root: Root;
  /** 当前分支；游离状态为 null，不能推送。 */
  source: string | null;
  /** 默认目标；没有远程时为 null。 */
  target: PushTarget | null;
  /** 目标分支在远程尚不存在。 */
  newBranch: boolean;
  /** 目标是否为受保护分支（强推被禁止）。 */
  protected: boolean;
  commits: LogCommit[];
  /** 提交过多时截断，实际总数。 */
  totalCommits: number;
  /** 目标就是源分支的上游。 */
  isUpstream?: boolean;
  /** 不传 PushSpec.setUpstream 时，推送会顺带设置上游。 */
  willSetUpstream?: boolean;
  /** 存在 pre-push 钩子，才需要显示“运行 Git 钩子”选项。 */
  hasPrePushHook?: boolean;
}

export type PushStatus = 'success' | 'newBranch' | 'upToDate' | 'forced' | 'rejectedNoFf' | 'rejectedStale' | 'rejectedOther' | 'error' | 'notPushed';

export interface PushResult {
  root: Root;
  source: string;
  target: PushTarget;
  status: PushStatus;
  /** 本次推送的提交数。 */
  commits: number;
  pushedTags: string[];
  message?: string;
  /** status=rejectedNoFf 时：是否适合提供“更新后重推”（推的是当前分支到其上游，且不是强推）。 */
  canUpdate?: boolean;
}

export interface UpdateResult {
  /** 每个仓库收到的提交区间，供 Update Info 与 “View Commits”。更新前没有任何提交时 from 为空串；游离子模块的 branch 为空串。 */
  updated: { root: Root; branch: string; from: Hash; to: Hash; commits: number; files: number }[];
  upToDate: Root[];
  /** 没有上游等无法更新的仓库。 */
  skipped: { root: Root; reason: 'noUpstream' | 'detached' | 'upstreamGone' | 'operationInProgress' | /** 获取期间切换了分支，没有更新 */ 'branchChanged' }[];
  conflicts: Root[];
  errors: RootError[];
  restoreConflicts: MultiRootResult['restoreConflicts'];
  /** 更新停在冲突处，本地改动仍保存着、尚未恢复。 */
  notRestored?: { root: Root; savedAs: 'stash' | 'shelf' }[];
  /** pull --no-commit / --squash：改动已在暂存区，等待提交。 */
  pendingCommit?: Root[];
  /** 停在冲突处的仓库将收到的提交区间，形式同 updated；冲突解决后由前端并入结果。 */
  conflictRanges?: UpdateResult['updated'];
}

export interface SyncCommands {
  /**
   * silent：后台自动获取，从不弹出凭据对话框。pruned：被清理的远程引用短名。
   * errors[].reason：authFailed、notFound；仓库有多个远程时 message 以 `<远程>: ` 开头。
   */
  'sync.fetch': {
    args: { roots: Root[]; remote?: string; refspec?: string; unshallow?: boolean; silent?: boolean } & TaskArg;
    result: { updatedRefs: number; errors: RootError[]; pruned?: { root: Root; refs: string[] }[] };
  };
  /** 用 ls-remote 检查远程是否有尚未获取的提交，返回受影响的本地分支。从不弹出凭据对话框，连不上的远程被忽略。 */
  'sync.checkIncoming': { args: { roots: Root[] } & TaskArg; result: { root: Root; branches: string[] }[] };
  /** target 指定时按该目标重算提交列表。 */
  'sync.pushPreview': { args: { root: Root; source?: string; target?: PushTarget } & TaskArg; result: PushPreview };
  /** commits 按日志顺序（新 → 旧）传入；多个提交对同一文件的改动合并为一条，且不带增删行数。 */
  'sync.pushFiles': { args: { commits: { root: Root; hash: Hash }[] }; result: { root: Root; changes: FileChange[] }[] };
  /**
   * force 使用 --force-with-lease=<ref>:<本地记录的哈希>；noLease 改用 --force（rejectedStale 后“仍然强制推送”）。
   * force 且任一目标受保护时整体失败，code=protectedBranch，details={root, branch}，什么都不推。
   * rejectedNoFf 且 canUpdate 时由前端调用 sync.update 后再次推送未成功的仓库。
   */
  'sync.push': {
    args: { specs: PushSpec[]; force: boolean; noLease?: boolean; tags: 'none' | 'all' | 'followTags'; noVerify: boolean } & TaskArg;
    result: { results: PushResult[]; output: string };
  };
  /**
   * 更新项目：fetch 后按 method 合并或变基，自动保存与恢复本地改动。
   * 任一仓库有进行中的操作（只在 skipped 中列出它）或 fetch 失败（errors）时，所有仓库都不动。
   * errors[].reason：localChanges / untracked（附 files）、saveFailed、restoreFailed、authFailed、canceled。
   */
  'sync.update': { args: { project: ProjectId; roots?: Root[]; method: 'merge' | 'rebase' } & TaskArg; result: UpdateResult };
  /** 以变基方式更新前的风险检查：mergeCommits 含未推送且解决过冲突的合并提交；published 会改写已推送到受保护分支的提交。 */
  'sync.rebaseCheck': { args: { roots: Root[] }; result: { mergeCommits: Root[]; published: { root: Root; branch: string }[] } };
  /** 更新非当前分支（仅快进）：git fetch remote src:dst。当前分支则按设置的 updateMethod 走完整更新。errors[].reason：rejectedNoFf、checkedOut。 */
  'sync.updateBranch': { args: { root: Root; branch: string } & TaskArg; result: UpdateResult };
  /** Pull 对话框：options 为 --rebase / --no-ff / --ff-only / --squash / --no-commit / --no-verify。 */
  'sync.pull': { args: { root: Root; remote: string; branch: string; options: string[] } & TaskArg; result: UpdateResult };
}
