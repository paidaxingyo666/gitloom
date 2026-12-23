import type { ContentPayload, ContentRef, EolKind, FileChange, Hash, LineRange, Person, ProjectId, RepoPath, Root, RootError, TaskArg } from './common';

export interface FileId {
  root: Root;
  path: RepoPath;
}

export interface LocalChange extends FileChange {
  root: Root;
  /** 该文件的改动分散在多个 changelist 中（部分变更列表）。 */
  partial?: boolean;
}

export interface Changelist {
  id: string;
  name: string;
  comment: string;
  /** 活动变更列表：新改动默认归入这里。 */
  active: boolean;
  changes: LocalChange[];
}

export type ConflictSide = 'modified' | 'added' | 'deleted';

export interface ConflictFile extends FileId {
  /** 工具窗口中展示用；rebase 时的左右反转由后端处理好，ours 永远是“你的”。 */
  ours: ConflictSide;
  theirs: ConflictSide;
  submodule?: boolean;
}

export interface ChangesSnapshot {
  /** 单调递增，前端丢弃过期结果。 */
  version: number;
  changelists: Changelist[];
  unversioned: FileId[];
  /** 未版本文件过多时截断，并给出总数。 */
  unversionedTotal: number;
  /** 仅在设置中开启显示时填充；目录以 `/` 结尾。 */
  ignored: FileId[];
  conflicts: ConflictFile[];
  /** 合并、变基等进行中，冲突已解决的文件（可用 conflict.restore 恢复冲突）。 */
  resolved?: FileId[];
}

/** 相对 HEAD 的一个改动块。base 为 HEAD 行区间，work 为工作区行区间。 */
export interface ChangeHunk {
  base: LineRange;
  work: LineRange;
  changelistId: string;
}

/**
 * 部分选择：只包含列出的行。base 中列出的是要删除的 HEAD 行，work 中列出的是要新增的工作区行，
 * 可精确到单行。`workHash` 为计算时工作区内容的 hash，不一致时后端返回 code=staleSelection。
 */
export interface LineSelection {
  base: LineRange[];
  work: LineRange[];
  workHash: string;
}

export interface CommitItem extends FileId {
  /** 重命名的原路径。 */
  oldPath?: RepoPath;
  /** 缺省表示整个文件。 */
  selection?: LineSelection;
}

export interface CommitOptions {
  amend: boolean;
  /** 覆盖作者，形如 "Name <mail>"。 */
  author?: string;
  signOff: boolean;
  /** null/缺省遵循 git 配置；字符串为 key id，空串表示默认 key；false 表示 --no-gpg-sign。 */
  gpgSign?: string | false | null;
  noVerify: boolean;
  /** 作者日期，git 可识别的格式，例如 "2026-01-02 03:04:05 +0800"。 */
  date?: string;
  /** 与 amend=true 同用：修正更早的提交（见 commit.amendTargets）而不是最后一次。仅支持单仓库。 */
  amendCommit?: Hash;
  /** 允许没有任何改动的提交。 */
  allowEmpty?: boolean;
}

export type CommitWarning =
  | { kind: 'noIdentity'; roots: Root[] }
  | { kind: 'crlf'; files: FileId[] }
  | { kind: 'detachedHead'; root: Root; rebasing: boolean }
  | { kind: 'largeFiles'; files: (FileId & { size: number })[]; limitMb: number }
  | { kind: 'badFileNames'; files: FileId[] }
  | { kind: 'conflictMarkers'; files: FileId[] }
  | { kind: 'unresolvedConflicts'; files: FileId[] }
  /** 合并进行中，但这些改动没有被选中（将被排除在合并提交之外）。 */
  | { kind: 'excludedFromMerge'; files: FileId[] }
  /** 选择跨多个 changelist，且至少一个没有完整选中。 */
  | { kind: 'multipleChangelists'; ids: string[] }
  /** 本次新增行中的 TODO / FIXME，line 从 1 开始。 */
  | { kind: 'todo'; items: (FileId & { line: number; text: string })[] };

export interface CommitPreparation {
  roots: {
    root: Root;
    identity: Person | null;
    /** commit.template 的内容。 */
    template: string | null;
    /** 合并/squash/cherry-pick 中的 MERGE_MSG 等。 */
    pendingMessage: string | null;
    gpgSignConfigured: boolean;
    hasHooks: boolean;
    /** 可被 amend 的最后一次提交；空仓库为 null。 */
    lastCommit: { hash: Hash; message: string; author: Person; merge: boolean; pushedToProtected: boolean } | null;
  }[];
  /** 提交作者补全候选。 */
  knownAuthors: Person[];
}

export interface CommitResult {
  committed: { root: Root; hash: Hash; subject: string; filesCount: number }[];
  /**
   * reason：nothingToCommit | unresolvedConflicts（files 为冲突文件）| gpgFailed | noIdentity | emptyMessage |
   * indexLocked | staleSelection | notPartial（二进制等文件不能带 selection）| amendConflict（files 为冲突文件）| amendTargetNotFound | gitTooOld | canceled。
   * 失败的仓库其暂存区恢复到提交前的状态。
   */
  errors: RootError[];
  /** hook 或 git 的输出，成功但有警告时也可能非空。 */
  output: string;
  /** 提交后变空的 changelist：deleted 已按设置自动删除；emptied 需由前端询问（设置为 ask 时）。均为 id。 */
  changelists: { deleted: string[]; emptied?: string[] };
}

export interface ChangesCommands {
  /** changelist 数据存在但读不出来时返回 code=changelistsUnreadable（details.path），不会以空数据覆盖它。 */
  'changes.get': { args: { project: ProjectId }; result: ChangesSnapshot };
  /** 重新执行 git status 后返回。 */
  'changes.refresh': { args: { project: ProjectId } & TaskArg; result: ChangesSnapshot };
  /** 名称为空返回 code=emptyName，重名返回 code=duplicateName（editList 同）。 */
  'changes.createList': { args: { project: ProjectId; name: string; comment?: string; active?: boolean }; result: { id: string } };
  'changes.editList': { args: { project: ProjectId; id: string; name: string; comment: string }; result: null };
  /** 删除列表，其中的改动移到 moveTo（缺省为活动列表）。活动列表必须先指定新的活动列表，否则返回 code=activeList。 */
  'changes.deleteList': { args: { project: ProjectId; id: string; moveTo?: string }; result: null };
  'changes.setActiveList': { args: { project: ProjectId; id: string }; result: null };
  /** 只作用于已有改动的文件（未版本文件用 changes.addToVcs 的 to）。from 存在时只移动文件中属于该列表的块。 */
  'changes.move': { args: { project: ProjectId; items: FileId[]; to: string; from?: string }; result: null };
  /**
   * 把某文件的部分改动块移到另一列表；区间只覆盖块的一部分时会拆块。
   * 块已不存在返回 code=staleSelection；新增/删除/二进制文件只能整体移动，返回 code=notPartial；设置关闭时返回 code=partialDisabled。
   */
  'changes.moveHunks': { args: { project: ProjectId; file: FileId; hunks: { base: LineRange; work: LineRange }[]; to: string }; result: null };
  /** 某文件相对 HEAD 的全部改动块及所属列表。 */
  'changes.hunks': { args: { project: ProjectId; file: FileId }; result: { hunks: ChangeHunk[]; workHash: string } };
  /** 回滚。selection 存在时仅回滚选中的行（过期返回 code=staleSelection，二进制等不支持的文件返回 code=notPartial）；added 文件默认只取消跟踪，deleteAdded 时一并删除。
   * 恢复会覆盖未选中的磁盘文件（如重命名后在旧路径新建的文件）时，该仓库不做任何改动，errors 中 reason=wouldOverwrite、files 为这些文件。 */
  'changes.rollback': { args: { project: ProjectId; items: CommitItem[]; deleteAdded: boolean } & TaskArg; result: { errors: RootError[] } };
  /** 被忽略的文件默认跳过，force 时一并加入（前端先确认）。files 可包含目录。 */
  'changes.addToVcs': { args: { project: ProjectId; files: FileId[]; to?: string; force?: boolean }; result: null };
  /** 删除未版本文件：移到系统废纸篓/回收站。无法移动时返回 code=trashFailed，不会永久删除。 */
  'changes.deleteFiles': { args: { files: FileId[] }; result: null };
  /** 某些文件可写入的忽略文件候选（各级 .gitignore 与 .git/info/exclude）。 */
  'changes.ignoreTargets': { args: { files: FileId[] }; result: { label: string; path: string; exists: boolean; kind: 'gitignore' | 'exclude' }[] };
  'changes.ignore': { args: { files: FileId[]; target: string }; result: null };
  /** 每个已跟踪改动文件的增删行数，键为 `${root}/${path}`。二进制文件不包含在内。 */
  'changes.lineStats': { args: { project: ProjectId }; result: Record<string, { additions: number; deletions: number }> };

  'commit.prepare': { args: { project: ProjectId }; result: CommitPreparation };
  /** 被修正提交自身的改动；commit 缺省为 HEAD。 */
  'commit.amendChanges': { args: { root: Root; commit?: Hash }; result: FileChange[] };
  /** 可修正的提交：从 HEAD 起最多 20 个未推送的提交，遇到合并提交即止。 */
  'commit.amendTargets': { args: { root: Root }; result: { hash: Hash; subject: string }[] };
  'commit.check': { args: { project: ProjectId; items: CommitItem[]; options: CommitOptions }; result: CommitWarning[] };
  /**
   * items 跨多个仓库时逐个仓库提交。message 原样使用（后端按 git 规则 cleanup）。
   * 提交前把 message 写入历史和所选文件所在的第一个 changelist 的 comment（未改动过的 MERGE_MSG 除外）。
   * items 可为空：amend / allowEmpty（仅单仓库项目），或有仓库处于合并中；否则返回 code=noFiles。
   * 选择过期返回 code=staleSelection，此时没有任何仓库被提交。
   */
  'commit.run': { args: { project: ProjectId; items: CommitItem[]; message: string; options: CommitOptions } & TaskArg; result: CommitResult };
  /** 最新的在前。 */
  'commit.messages': { args: { project: ProjectId }; result: string[] };
  /** 把一条消息写入历史（amend 或模板替换用户已写的消息之前调用）。 */
  'commit.saveMessage': { args: { project: ProjectId; message: string }; result: null };
  'commit.setIdentity': { args: { roots: Root[]; name: string; email: string; global: boolean }; result: null };
  'commit.fixCrlf': { args: { global: boolean; roots: Root[]; value: 'true' | 'input' | 'false' }; result: null };

  'stage.status': { args: { project: ProjectId }; result: StageStatus[] };
  'stage.add': { args: { files: FileId[] }; result: null };
  /** git add -N：只登记未版本文件的路径。 */
  'stage.addIntent': { args: { files: FileId[] }; result: null };
  'stage.unstage': { args: { files: FileId[] }; result: null };
  /** 用暂存区内容覆盖工作区。含只登记路径（git add -N）的文件时返回 code=intentToAdd；
   * 会删除占着原位置的其他文件（同名目录里的内容、挡路的上级文件）时返回 code=wouldOverwrite，details={files}。两种情况都不做任何改动。 */
  'stage.revert': { args: { files: FileId[] }; result: null };
  /**
   * 直接写暂存区内容（在暂存 diff 中编辑或按块暂存）。expectedHash 为 content.load 返回的 hash，
   * 与暂存区当前内容不一致时返回 code=fileChanged；null 表示调用者认为暂存区没有该文件，不传则不校验。
   */
  'stage.writeIndex': { args: { file: FileId; text: string; encoding: string; bom: boolean; eol: EolKind; expectedHash?: string | null }; result: null };
  /** commitAll：该仓库没有任何暂存内容时，先暂存全部已跟踪改动（不含未版本文件）；提交失败会恢复暂存区。 */
  'stage.commit': { args: { project: ProjectId; roots: Root[]; message: string; options: CommitOptions; commitAll?: boolean } & TaskArg; result: CommitResult };

  'content.load': { args: { ref: ContentRef }; result: ContentPayload };
  /**
   * 写工作区文件；expectedHash 与磁盘不一致时返回 code=fileChanged。null 表示调用者认为文件尚不存在。
   * 文本无法用 encoding 表示时返回 code=unencodable，不写入。eol 为 mixed 时未改动的行保留原换行。
   * 磁盘上的文件含无法还原的字节（ContentPayload.lossy）时返回 code=lossyText，不写入。
   */
  'content.save': { args: { file: FileId; text: string; encoding: string; bom: boolean; eol: EolKind; expectedHash: string | null }; result: { hash: string } };
  /** 把任意版本的原始内容（可为二进制）写到工作区文件；并发校验同 content.save。 */
  'content.copy': { args: { from: ContentRef; file: FileId; expectedHash: string | null }; result: { hash: string } };
}

export interface StageStatus {
  root: Root;
  staged: FileChange[];
  unstaged: FileChange[];
  /** 过多时截断，总数见 untrackedTotal。 */
  untracked: RepoPath[];
  untrackedTotal?: number;
  conflicts: ConflictFile[];
}

export interface ChangesEvents {
  /** 改动或 changelist 有更新；前端随后调用 changes.get。 */
  'changes.updated': { project: ProjectId; version: number };
}
