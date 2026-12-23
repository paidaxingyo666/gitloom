import type { Hash, RepoPath, Root, TaskArg } from './common';
import type { LogCommit } from './log';
import type { MultiRootResult } from './branch';

/** 操作前自动保存的本地改动的去向。 */
export interface SavedChangesInfo {
  /** 操作已结束，但恢复本地改动时出现冲突；内容仍在 stash/shelf。files 为空表示恢复本身失败。 */
  restoreConflicts?: MultiRootResult['restoreConflicts'];
  /** 操作停在中途，本地改动仍被保存着；继续/跳过/中止完成时自动恢复。 */
  savedChanges?: 'stash' | 'shelf';
}

/** 改动已写入，但没能归入请求中的 changelist；内容为原因。操作本身是成功的，另行提示即可。 */
export interface ChangelistOutcome {
  changelistError?: string;
}

/** 可能停在冲突或 edit 的历史操作结果（单仓库）。 */
export type HistoryResult = SavedChangesInfo & (
  | { kind: 'success'; head: Hash; previousHead: Hash; /** 例如 "Already up to date" */ upToDate?: boolean; fastForward?: boolean; commits?: number }
  | { kind: 'conflicts'; files: RepoPath[] }
  /** 停在 edit 步骤等待用户修改。 */
  | { kind: 'stoppedForEdit'; commit: Hash }
  | { kind: 'localChanges'; files: RepoPath[] }
  | { kind: 'untracked'; files: RepoPath[] }
  /** cherry-pick / revert 结果为空提交，已跳过。 */
  | { kind: 'empty'; commit: Hash }
  /** --no-commit 或 --squash：改动已在工作区/暂存区，等待提交。 */
  | { kind: 'pendingCommit'; message: string }
  | { kind: 'error'; message: string }
);

export type RebaseAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';

export interface RebaseEntry {
  action: RebaseAction;
  hash: Hash;
  /**
   * reword 或 squash 组的最终消息（写在组内任一 squash/fixup 或根上均可，靠后的子项优先）。
   * 缺省时按 git 默认，执行中通过 commitMessage 交互询问。不得为空白。
   */
  message?: string;
}

export interface RebaseOptions {
  /** 变基起点（新基底）。 */
  upstream: string;
  onto?: string;
  /** 先检出再变基的分支；缺省为当前分支。 */
  branch?: string;
  root?: boolean;
  rebaseMerges?: boolean;
  keepEmpty?: boolean;
  updateRefs?: boolean;
  autosquash?: boolean;
}

export type RewriteActionKind = 'reword' | 'squash' | 'drop' | 'splitChanges' | 'undoCommit' | 'interactive';

export interface RewriteCheck {
  /**
   * 不能执行的原因；null 表示可以。initialCommit 只在多选或撤销提交涉及根提交时出现。
   * IDEA 在游离 HEAD 上允许改写，本地改动会自动保存，因此 detachedHead / localChanges 目前不会返回。
   */
  blocked: null | 'operationInProgress' | 'detachedHead' | 'notInCurrentBranch' | 'mergeCommitInRange' | 'initialCommit' | 'pushedToProtected' | 'localChanges';
  /** pushedToProtected 时的分支名。 */
  protectedBranch?: string;
  /** 已推送到远程（未受保护），需要提示。 */
  pushed: boolean;
  /** 选中了根提交但允许执行，应先弹“编辑初始提交”确认。 */
  initialCommit?: boolean;
}

/** 一次历史改写后可撤销的凭据：分支与 HEAD 均未变化时可用 rewrite.undo。原样回传即可。 */
export interface UndoToken {
  root: Root;
  before: Hash;
  after: Hash;
  /** 改写时所在的分支，游离状态为 null；切换到别的分支后撤销会返回 headMoved。 */
  branch: string | null;
  /** 只移动 HEAD（撤销“撤销提交”），原样回传即可。 */
  soft?: boolean;
}

/** 尚未恢复的已保存本地改动（操作仍停在中途、合并待提交，或操作被外部命令结束）。 */
export interface PendingSavedChanges {
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'reset' | 'rewrite';
  time: number;
  savedAs: 'stash' | 'shelf';
  shelfId?: string;
  hash?: Hash;
}

/** 部分执行的 cherry-pick / revert。 */
export interface SequenceProgress {
  applied: Hash[];
  /** 尚未完成的提交，含停下的那个。 */
  remaining: Hash[];
  /** 结果为空而跳过，或用户跳过的提交。 */
  skipped?: Hash[];
}

/**
 * 本文件命令可能抛出的错误码（RpcError.code）：
 * - operationInProgress {state}：已有进行中的操作；noOperation：没有可继续/中止的操作
 * - emptyRepository；invalidRef {ref}；unmerged {files}
 * - rewriteBlocked：details 为 RewriteCheck；notHead：撤销的不是最后一个提交
 * - saveFailed：保存本地改动失败，变基没有开始
 * - queueDamaged {path}：pick.continue / pick.skip 发现剩余提交的记录已损坏（副本在 path），这次什么都没做；
 *   再次调用只处理当前提交
 * - wouldOverwrite {files}：getFromRevision 会覆盖或删除这些未跟踪、被忽略的文件（或被目录取代的其他文件），什么都没做
 * - recordNotCleared {path}：操作已完成，但记录文件删不掉，需要用户手动删除
 * - headMoved；pushedToProtected {protectedBranch}：rewrite.undo 已不可用
 * - todoMismatch：交互式变基的条目与 git 计算的提交不一致，应重新获取 plan
 * - unsupportedReorder：rebaseMerges 时调整了提交顺序
 * - allChangesSelected / unsupportedSplit：splitChanges 选中了全部改动，或路径无法拆开
 * - restoreConflicts {restoreConflicts}：中止已成功，但恢复本地改动时冲突
 */

export interface RewriteCommands {
  /**
   * options：--no-ff / --ff-only / --squash / --no-commit / --no-verify / --allow-unrelated-histories，互斥关系见规格。
   * 某仓库因本地改动、未跟踪文件或错误停下时，其后的仓库不执行（不出现在 succeeded/conflicts 中），
   * 只预测它们的 localChanges。冲突不影响后续仓库。
   */
  'merge.start': {
    args: { roots: Root[]; ref: string; options?: string[]; message?: string; mode: 'normal' | 'smart' } & TaskArg;
    result: MultiRootResult & { upToDate: Root[]; fastForward: Root[]; pendingCommit: Root[]; /** smart 模式保存了本地改动但合并尚未提交；提交后调用 rewrite.restoreSaved。 */ savedChanges?: Root[] };
  };
  'merge.abort': { args: { root: Root } & TaskArg; result: null };

  'rebase.start': { args: { root: Root; options: RebaseOptions; saveChanges?: boolean } & TaskArg; result: HistoryResult };
  /** 交互式变基对话框的初始条目（旧 → 新）。 */
  'rebase.plan': { args: { root: Root; options: RebaseOptions } & TaskArg; result: {
    base: Hash | null;
    commits: (LogCommit & { message: string })[];
    /** 启用 autosquash（选项或 rebase.autoSquash）时排好的初始条目。 */
    entries?: RebaseEntry[];
    /** 范围内有合并提交；未选 rebaseMerges 时它们会被拉平。 */
    hasMerges: boolean;
    /** 范围内有提交已推送到该受保护分支，需确认。 */
    protectedBranch?: string;
  } };
  'rebase.runInteractive': { args: { root: Root; options: RebaseOptions; entries: RebaseEntry[]; saveChanges?: boolean } & TaskArg; result: HistoryResult & { undo?: UndoToken } };
  /** 有未暂存改动时返回 localChanges；stageAll 对应“暂存并重试”；keepMessages 沿用原提交消息，不经 commitMessage 交互询问。 */
  'rebase.continue': { args: { root: Root; stageAll?: boolean; keepMessages?: boolean } & TaskArg; result: HistoryResult };
  'rebase.skip': { args: { root: Root } & TaskArg; result: HistoryResult };
  'rebase.abort': { args: { root: Root } & TaskArg; result: null };

  /** commits 由旧到新依次应用。 */
  'pick.start': { args: { root: Root; commits: Hash[]; noCommit?: boolean; mainline?: number; saveChanges?: boolean } & TaskArg; result: HistoryResult & SequenceProgress };
  /** 可任意顺序传入，按历史由新到旧执行。 */
  'revert.start': { args: { root: Root; commits: Hash[]; noCommit?: boolean; mainline?: number; saveChanges?: boolean } & TaskArg; result: HistoryResult & SequenceProgress };
  /** 继续/跳过/中止 cherry-pick 或 revert。继续后自动执行剩余提交；用户已自行提交冲突结果时同样调用 continue。 */
  'pick.continue': { args: { root: Root } & TaskArg; result: HistoryResult & SequenceProgress };
  'pick.skip': { args: { root: Root } & TaskArg; result: HistoryResult & SequenceProgress };
  /** 只撤销停下的提交，之前已成功应用的保留。 */
  'pick.abort': { args: { root: Root } & TaskArg; result: null };

  /**
   * expectedHead / expectedBranch（null 为游离状态）与仓库现状不符时该仓库不重置，errors[].reason=headChanged；不传则不校验。
   * hard 会覆盖未跟踪或被忽略的文件时，该仓库不重置，列在 untracked 中。
   */
  'rewrite.reset': { args: { items: { root: Root; target: string; expectedHead?: Hash; expectedBranch?: string | null }[]; mode: 'soft' | 'mixed' | 'hard' | 'keep'; /** keep 被本地改动阻挡时先保存再重做（Smart Reset）。 */ saveChanges?: boolean } & TaskArg; result: MultiRootResult };
  /** 对选中提交执行改写前的检查，菜单据此置灰并显示原因。 */
  'rewrite.check': { args: { root: Root; commits: Hash[]; /** 个别动作条件较宽：reword 允许 HEAD 是合并提交，reword/undoCommit 允许在变基停下时用于 HEAD。 */ action?: RewriteActionKind }; result: RewriteCheck };
  /** 撤销最近一次提交，改动放回指定 changelist，返回原提交消息。 */
  'rewrite.undoCommit': { args: { root: Root; commit: Hash; changelist?: string }; result: { message: string; undo: UndoToken } & ChangelistOutcome };
  'rewrite.reword': { args: { root: Root; commit: Hash; message: string } & TaskArg; result: HistoryResult & { undo?: UndoToken } };
  /** 合并选中提交为一个。commits 任意顺序。 */
  'rewrite.squash': { args: { root: Root; commits: Hash[]; message: string } & TaskArg; result: HistoryResult & { undo?: UndoToken } };
  'rewrite.drop': { args: { root: Root; commits: Hash[] } & TaskArg; result: HistoryResult & { undo?: UndoToken } };
  /** 从提交中移除所选文件的改动；extract 为 true 时把它们放进紧随其后的新提交。 */
  'rewrite.splitChanges': { args: { root: Root; commit: Hash; paths: RepoPath[]; extract: boolean; message?: string } & TaskArg; result: HistoryResult & { undo?: UndoToken } };
  /** 把历史提交中所选文件的改动反向应用/应用到工作区（Revert/Cherry-Pick Selected Changes）。 */
  'rewrite.applyChanges': { args: { root: Root; commit: Hash; parent?: Hash; paths: RepoPath[]; reverse: boolean; changelist?: string } & TaskArg; result: HistoryResult & ChangelistOutcome };
  /** 从某版本取文件覆盖工作区（Get from Revision）。返回 wouldOverwrite 时列出文件请用户确认，再带 overwrite 重试。 */
  'rewrite.getFromRevision': { args: { root: Root; rev: string; paths: RepoPath[]; overwrite?: boolean } & TaskArg; result: null };
  'rewrite.savedChanges': { args: { root: Root }; result: PendingSavedChanges[] };
  /** 恢复最近一次尚未恢复的本地改动，返回冲突（空数组表示成功）。 */
  'rewrite.restoreSaved': { args: { root: Root } & TaskArg; result: MultiRootResult['restoreConflicts'] };
  'rewrite.undo': { args: { token: UndoToken } & TaskArg; result: HistoryResult };
}
