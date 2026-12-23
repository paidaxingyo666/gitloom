import type { ContentPayload, EolKind, FileChange, Hash, LineRange, Person, ProjectId, RepoPath, Root, RootError, TaskArg } from './common';
import type { CommitItem, ConflictFile, FileId } from './changes';
import type { LogCommit } from './log';
import type { PatchConflict } from './diff';
import type { RepoState } from './repo';

export interface MergeTexts {
  root: Root;
  path: RepoPath;
  /** 左：你的。rebase/cherry-pick 等情况下的左右含义由后端按 IDEA 规则处理。 */
  left: ContentPayload;
  base: ContentPayload;
  right: ContentPayload;
  leftTitle: SideTitle;
  rightTitle: SideTitle;
  /** 工作区当前内容（可能含冲突标记）。 */
  current: ContentPayload;
  /** 左右是否相对 git 的 ours/theirs 反转。 */
  reversed: boolean;
}

/**
 * 用于生成 “Changes from main” / “Rebased commit abc123 from feature” 等标题。
 * `commit`：来自某提交但没有唯一对应的分支名，显示短哈希。
 * `rebaseOnto`：已变基的提交以及（branch 存在时）来自该分支的提交。
 */
export interface SideTitle {
  kind: 'branch' | 'commit' | 'rebaseCommit' | 'rebaseOnto' | 'cherryPick' | 'revert' | 'stash' | 'patch' | 'local' | 'unknown';
  branch?: string;
  hash?: Hash;
  subject?: string;
  author?: Person;
  time?: number;
  /** 完整提交消息，用于对话框说明。 */
  message?: string;
  /** “Show Details” 要列出的提交区间 from..to；缺省时（且有 hash）显示该单个提交。 */
  range?: { from: Hash; to: Hash };
}

export interface ShelvedChange extends FileChange {
  root: Root;
  binary: boolean;
}

export interface ShelvedList {
  id: string;
  description: string;
  /** 毫秒。 */
  time: number;
  /** unshelve 后移入“已应用”。 */
  recycled: boolean;
  /** 被删除但仍可恢复。 */
  deleted: boolean;
  changes: ShelvedChange[];
}

export interface StashEntry {
  root: Root;
  /** stash@{n} 中的 n。 */
  index: number;
  hash: Hash;
  message: string;
  branch: string | null;
  time: number;
  author: Person;
}

export interface FileRevision extends LogCommit {
  /** 该版本中的文件路径（重命名跟踪）。 */
  path: RepoPath;
  message: string;
  status: FileChange['status'];
  /** 该版本的第一个父提交对应的路径；新增时为 null。 */
  previousPath: RepoPath | null;
}

export interface BlameLine {
  /** 索引到 commits。 */
  commit: number;
  /** 原文件行号，从 0 开始。 */
  originalLine: number;
}

export interface BlameCommit {
  hash: Hash;
  author: Person;
  authorTime: number;
  committerTime: number;
  subject: string;
  /** 该提交中的路径。 */
  path: RepoPath;
  /** 尚未提交的本地改动。 */
  uncommitted: boolean;
  /** 上一个版本（Annotate Previous Revision）。 */
  previous: { hash: Hash; path: RepoPath } | null;
}

export interface BlameResult {
  commits: BlameCommit[];
  lines: BlameLine[];
}

export interface TreeEntry {
  name: string;
  path: RepoPath;
  kind: 'file' | 'directory' | 'submodule' | 'symlink';
  size?: number;
}

export interface ToolsCommands {
  /**
   * 各命令的 `reversed` 缺省时按仓库状态判断（变基、git am 时反转）。
   * 恢复自动保存的改动（smart checkout / update 之后的 restoreConflicts）时 git 不留状态标记，
   * 前端必须显式传 true，此时左侧是用户保存的改动；手动应用 stash 不反转，与 IDEA 一致。
   */
  'conflict.list': { args: { project: ProjectId; roots?: Root[]; reversed?: boolean }; result: (ConflictFile & { submodule?: boolean })[] };
  /** 文件已不处于冲突状态时返回 code=notConflicted。 */
  'conflict.load': { args: { file: FileId; reversed?: boolean }; result: MergeTexts };
  /** 整文件采用一侧（处理修改/删除冲突），并 git add/rm。已解决的文件被跳过，以 reason=notConflicted 列出。
   * 冲突文件的位置被未跟踪文件占着时，该仓库不做改动，reason=wouldOverwrite、files 为这些文件；conflict.restore 相同。 */
  'conflict.accept': { args: { files: FileId[]; side: 'yours' | 'theirs'; reversed?: boolean } & TaskArg; result: { errors: RootError[] } };
  /**
   * 保存合并结果并标记为已解决。错误 code：notConflicted、notMergeable（子模块/符号链接）、
   * unencodable（有字符无法用该编码表示）、fileChanged（expectedHash 与磁盘内容不一致）。
   * eol 为 mixed 时，未改动的行保留各自原来的行尾。
   */
  'conflict.resolve': { args: { file: FileId; text: string; encoding: string; bom: boolean; eol: EolKind; expectedHash?: string }; result: null };
  /** 撤回已解决（或放弃手工编辑），恢复冲突标记（git checkout -m）。没有冲突记录的文件以 reason=notRestorable 列出，内容不动。 */
  'conflict.restore': { args: { files: FileId[] }; result: { errors: RootError[] } };
  'conflict.titles': { args: { root: Root; reversed?: boolean }; result: { left: SideTitle; right: SideTitle; state: RepoState; reversed: boolean } };

  'shelf.list': { args: { project: ProjectId; includeDeleted?: boolean }; result: ShelvedList[] };
  /**
   * 保存改动并（除非 keepLocal）从工作区回滚；先落盘校验再回滚，新增与未版本文件会被移除。
   * code：nothingToShelve（只有目录、子模块或没有改动）、unmerged、staleSelection、
   * pathOccupied（回滚会删掉占着原位置的其他文件，details 为 { root, files }；一起选中即可）；
   * rollbackFailed 表示已搁置但未能完全回滚，details 为 { id, errors: RootError[] }。
   */
  'shelf.create': { args: { project: ProjectId; items: CommitItem[]; description: string; keepLocal?: boolean } & TaskArg; result: { id: string } };
  /**
   * files 缺省为全部。removeApplied 时成功的部分从搁置移到“已应用”。changelist 缺省时放回搁置前所在的列表。
   * 冲突与出错的文件不改动工作区并留在搁置中。errors.reason：notFound（文件不存在）、targetExists（重命名目标已存在）、
   * binaryConflict、typeConflict、fileChanged、isDirectory、shelfCorrupted、io；
   * index / changelist 表示内容已应用，仅暂存区或归属未能更新。
   * 原列表已不存在且开启“自动创建变更列表”时，归入与搁置同名的列表。
   * 有错误或冲突时给出 snapshot，可用 patch.rollback 整体撤回（不恢复搁置本身的归类，因此需要撤回能力时先传 removeApplied: false，处理完再 shelf.markApplied）。
   */
  'shelf.unshelve': {
    args: { project: ProjectId; id: string; files?: FileId[]; changelist?: string; removeApplied: boolean } & TaskArg;
    result: { applied: number; errors: RootError[]; conflicts: PatchConflict[]; snapshot?: string };
  };
  'shelf.rename': { args: { project: ProjectId; id: string; description: string }; result: null };
  /** 把文件移到“已应用”：用户在合并界面处理完 unshelve 冲突后调用。 */
  'shelf.markApplied': { args: { project: ProjectId; id: string; files?: FileId[] }; result: null };
  /** 第一次删除移入“最近删除”；permanent 直接删除。files 指定时只删部分文件。 */
  'shelf.delete': { args: { project: ProjectId; id: string; files?: FileId[]; permanent?: boolean }; result: null };
  /** time 缺省为现在；撤销删除时传入原时间。 */
  'shelf.restore': { args: { project: ProjectId; id: string; time?: number }; result: null };
  /** 列出 shelf.import 会导入的补丁文件，供导入前确认。 */
  'shelf.findPatches': { args: { paths: string[] }; result: string[] };
  /** paths 可含目录（递归收集 .patch / .diff）。每个补丁文件成为一份搁置，读不了的列在 errors。files 只导入补丁中的这些序号（用于单个补丁文件）。 */
  'shelf.import': { args: { project: ProjectId; paths: string[]; files?: number[]; description?: string } & TaskArg; result: { ids: string[]; errors: { path: string; message: string }[] } };
  /** 导出为 git 格式补丁（含二进制与重命名），供 Create Patch / Copy as Patch 使用。basePath 含义同 patch.create。 */
  'shelf.exportPatch': { args: { project: ProjectId; id: string; files?: FileId[]; basePath?: string }; result: { text: string } };
  /** 搁置的存放位置；custom 为空表示默认。 */
  'shelf.location': { args: { project: ProjectId }; result: { current: string; defaultDir: string; custom: string | null } };
  /** 改变存放位置（dir 为空恢复默认）；moveExisting 时移走已有搁置，失败则一切维持原样。 */
  'shelf.setLocation': { args: { project: ProjectId; dir: string | null; moveExisting: boolean }; result: null };
  'shelf.cleanRecycled': { args: { project: ProjectId }; result: null };

  'stash.list': { args: { project: ProjectId }; result: StashEntry[] };
  /** paths 按字面匹配；重命名需同时给出新旧路径。指定 paths 时 includeUntracked 默认为 true（与 IDEA 一致）。
   *  目录与文件互换且不含未跟踪文件时 code=pathOccupied（git 会丢掉它们）。 */
  'stash.push': { args: { root: Root; message?: string; keepIndex?: boolean; includeUntracked?: boolean; paths?: RepoPath[] } & TaskArg; result: { created: boolean } };
  /**
   * 校验 hash，防止列表已变化时操作到别的 stash（code=notFound）；冲突时 stash 保留。
   * localChanges / untracked 非空表示被拦下且工作区未改动。code：indexConflict（reinstateIndex 失败）、unmerged（已有未解决冲突）。
   */
  'stash.apply': { args: { root: Root; hash: Hash; pop: boolean; reinstateIndex?: boolean } & TaskArg; result: { conflicts: RepoPath[]; localChanges: RepoPath[]; untracked: RepoPath[] } };
  /** code：localChanges / untracked（details 为 { root, files }）、unmerged。 */
  'stash.branch': { args: { root: Root; hash: Hash; branch: string } & TaskArg; result: { conflicts: RepoPath[] } };
  'stash.drop': { args: { root: Root; hash: Hash }; result: null };
  /** 重新登记刚被 drop 的 stash。 */
  'stash.restore': { args: { root: Root; hash: Hash; message: string }; result: null };
  'stash.clear': { args: { root: Root }; result: null };
  'stash.files': { args: { root: Root; hash: Hash }; result: { changes: FileChange[]; untracked: FileChange[]; index: FileChange[]; parent: Hash; indexCommit: Hash | null; untrackedCommit: Hash | null } };

  /**
   * 文件历史（跟踪重命名）；目录则为普通 log -- path。
   * complete=false 时返回的是快速首批（最多 30 条、不含重命名之前的历史），稍后推送一次 history.updated。
   * 事件可能先于本命令的返回值到达，前端需先订阅，并按 historyId 暂存未知 id 的事件。
   * truncated：达到每个路径 1000 个版本的上限。
   */
  'history.open': { args: { root: Root; path: RepoPath; isDirectory: boolean; startRev?: string; /** 从所有分支与标签出发；忽略 startRev。 */ allBranches?: boolean } & TaskArg; result: { historyId: string; revisions: FileRevision[]; complete: boolean; truncated: boolean } };
  /**
   * 取某修订的内容覆盖工作区文件（Get）。path 为该修订中的路径，localPath 为现在的路径；不同则先改名回历史路径。
   * 该修订中没有此文件时删除本地文件。目标已被其他文件占用时 code=fileExists，details 为 { files }。
   * localPath 有未提交的内容（含未跟踪、被忽略、有冲突）时返回 code=wouldOverwrite 且不做改动；用户同意后带 overwrite 重试。
   */
  'history.get': { args: { root: Root; rev: string; path: RepoPath; localPath: RepoPath; overwrite?: boolean }; result: null };
  'history.close': { args: { historyId: string }; result: null };
  /**
   * 选中行范围的历史；每个版本给出当时对应的行范围。lines 是工作区文件（或 startRev 版本）中的行。
   * 选区在更旧的版本中不存在时到此为止。changed=false 的版本在“仅显示变化”时隐藏。二进制文件返回 code=binary。
   */
  'history.selection': { args: { root: Root; path: RepoPath; lines: LineRange; startRev?: string } & TaskArg; result: (FileRevision & { lines: LineRange; changed: boolean })[] };
  /** rev 缺省为工作区（含未提交改动）。ignoreWhitespace 缺省为 true（同 IDEA）；detectCopies 检测跨文件移动（-C），包含 detectMoves（-M）。 */
  'history.blame': { args: { root: Root; path: RepoPath; rev?: string; ignoreWhitespace?: boolean; detectMoves?: boolean; detectCopies?: boolean } & TaskArg; result: BlameResult };
  /** 浏览某版本的目录；rev 为 null 表示工作区已跟踪与未忽略的文件。 */
  'history.tree': { args: { root: Root; rev: string | null; path: RepoPath }; result: TreeEntry[] };
  /** 按名称搜索文件（用于打开历史/注解/过滤）。 */
  'history.searchFiles': { args: { project: ProjectId; query: string; limit: number }; result: FileId[] };
}

export interface ToolsEvents {
  /** revisions 是完整列表，替换（而非追加到）首批结果；error 存在时计算失败，保留首批结果。 */
  'history.updated': { historyId: string; revisions: FileRevision[]; complete: boolean; truncated?: boolean; error?: { code: string; message: string } };
  'shelf.changed': { project: ProjectId };
}
