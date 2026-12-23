/**
 * 功能之间的调用接口。每个功能在自己的 `register.ts` 里用 `provide({...})` 提供实现，
 * 其他功能只依赖这里的签名：`services.openDiff({...})`。
 */
import type {
  CommitItem, ContentRef, FileChange, FileId, FileStatus, Hash, HistoryResult, LineRange, LogCommit, LogFilter, MultiRootResult,
  PatchConflict, PatchSource, RepoPath, Root, UndoToken, UpdateResult,
} from '@/api/contract';

export interface DiffSide {
  ref: ContentRef;
  /** 标题，例如版本号、“Your version”、“Local”。 */
  title: string;
  /** 标题显示 HEAD 当前的短哈希，随提交与切换分支更新；title 只在仓库信息载入前使用。 */
  followHead?: boolean;
  /** 允许编辑并保存（仅工作区与暂存区内容）。 */
  editable?: boolean;
}

export interface DiffFile {
  root: Root;
  path: RepoPath;
  oldPath?: RepoPath;
  status: FileStatus;
  left: DiffSide;
  right: DiffSide;
  /** 三栏比较（HEAD | 暂存区 | 本地）时的中间一侧；不支持三栏的查看器只比较左右。 */
  middle?: DiffSide;
  /** 本地改动：显示部分提交复选框、回滚块等。 */
  local?: { changelistId: string };
  submodule?: boolean;
}

export interface DiffRequest {
  /** 标签去重键；相同键复用标签。 */
  key: string;
  title: string;
  files: DiffFile[];
  /** 初始显示的文件下标。 */
  index: number;
  /** 预览标签：随选择变化被替换。 */
  preview?: boolean;
  /** 初始滚动到右侧的行（0 起）。 */
  line?: number;
  /** 使用位置：查看器、忽略与高亮策略等按位置分别记忆。缺省按 key 前缀推断。标签页中一律用 default。 */
  place?: 'commit' | 'log' | 'history' | 'shelf' | 'default';
  /** 差异中切换文件后回调，供来源处的树同步选择。 */
  onNavigate?(index: number): void;
  /** 临时比较（剪贴板、任意两段文本）：允许交换两侧。 */
  swappable?: boolean;
}

export interface CheckoutOptions {
  detach?: boolean;
  /** 新建分支并检出。 */
  newBranch?: string;
  track?: string | false;
  overwrite?: boolean;
}

/** 三方合并请求：结果由 onApply 处理。 */
export interface MergeRequest {
  key: string;
  title: string;
  leftTitle: string;
  centerTitle: string;
  rightTitle: string;
  left: string;
  base: string;
  right: string;
  /** 语法高亮依据的文件名。 */
  fileName: string;
  onApply: (text: string) => Promise<void>;
}

export interface Services {
  // ── 差异与合并 ──
  openDiff(req: DiffRequest): void;
  /** 若已打开预览标签则更新它，否则什么都不做（选择变化时调用）。 */
  updateDiffPreview(req: DiffRequest): void;
  /** 打开单个文件（可编辑的工作区文件或某版本只读）。line 从 0 起。annotate 为真时直接显示注解。 */
  openFile(req: { ref: Extract<ContentRef, { kind: 'worktree' | 'revision' }>; line?: number; annotate?: boolean }): void;
  openMerge(req: MergeRequest): Promise<'applied' | 'aborted'>;
  /**
   * 打开冲突对话框并等待关闭；全部解决返回 true。没有冲突时直接返回 true。
   * reversed：恢复自动保存的改动（更新、智能检出之后）产生的冲突，左右两侧含义相反，见 conflict.list。
   */
  resolveConflicts(
    roots?: Root[],
    opts?: { reversed?: boolean; /** 不显示列表，直接打开该文件的三方合并（双击冲突文件）。 */ file?: FileId; /** 覆盖按仓库状态推断的说明与两侧标题。 */ labels?: { description: string; left: string; right: string } },
  ): Promise<boolean>;
  /**
   * 逐个用三方合并处理补丁/取消搁置产生的冲突。
   * resolved：全部处理完；skipped：用户跳过了一部分（或文件无法读取），其余已写入，每写入一个调用 onResolved；
   * rollback：用户选择“中止并回滚”，合并写入的文件已还原，调用方负责撤回自己先前应用的部分（patch.rollback）。
   */
  resolvePatchConflicts(conflicts: PatchConflict[], titles: { left: string; right: string }, onResolved?: (c: PatchConflict, /** 写入内容的 hash，供 patch.rollback 识别。 */ hash: string) => void): Promise<'resolved' | 'skipped' | 'rollback'>;

  // ── 提交 ──
  /** 激活提交窗口并聚焦消息框。 */
  openCommit(opts?: { message?: string; amend?: boolean; /** 只勾选这些文件或目录（“Commit File…”）。 */ files?: FileId[] }): void;
  /** 提交窗口中勾选的改动。 */
  includedItems(): CommitItem[];
  rollback(items: CommitItem[]): Promise<void>;
  /** 让用户选择 changelist；返回 id。 */
  chooseChangelist(title: string, defaultName?: string): Promise<string | undefined>;
  addToIgnore(files: FileId[]): void;

  // ── 日志 ──
  openLogTab(filter: LogFilter, title?: string): void;
  /** 在主日志中选中提交；被过滤掉时提示并可在新标签打开。 */
  showInLog(root: Root, hash: Hash): void;
  /** 只在主日志中按分支过滤。 */
  filterLogByBranch(names: string[]): void;
  /** 打开一组提交的差异（多选时合并显示）。 */
  showCommitDiff(root: Root, hash: Hash, path?: RepoPath): void;

  // ── 分支 ──
  openBranchesPopup(anchor?: HTMLElement): void;
  checkout(roots: Root[], ref: string, opts?: CheckoutOptions): Promise<boolean>;
  newBranchDialog(roots: Root[], opts?: { start?: string; startLabel?: string; name?: string }): Promise<void>;
  newTagDialog(root: Root, target?: string): Promise<void>;
  compareBranches(root: Root, a: string, b: string): void;
  /** 与工作区比较（文件列表 + 差异）。 */
  compareWithWorktree(root: Root, ref: string): Promise<void>;
  manageRemotes(root?: Root): Promise<void>;
  /** 展示多仓库结果中的本地改动/未版本冲突等，必要时引导重试；返回是否最终成功。 */
  handleMultiRootResult(title: string, r: MultiRootResult, retry?: (mode: 'smart' | 'force') => Promise<MultiRootResult>, opts?: { /** 小写英文操作名（checkout、merge…），用于对话框文案。 */ operation?: string; allowForce?: boolean }): Promise<boolean>;

  // ── 同步 ──
  fetch(roots?: Root[]): Promise<void>;
  /** 更新项目：未选择过方式时弹出对话框。 */
  updateProject(roots?: Root[]): Promise<void>;
  showUpdateResult(r: UpdateResult): void;
  /** upTo 指定时为 “Push All up to Here”。 */
  openPush(opts?: { roots?: Root[]; upTo?: { root: Root; hash: Hash }; /** 推送该本地分支而不是当前分支；只列出有此分支的仓库。 */ branch?: string; /** 来自“提交并推送”：按 previewPushOnCommitAndPush / previewPushProtectedOnly 决定是否跳过对话框直接推送，对话框底部显示对应的复选框。 */ afterCommit?: boolean }): Promise<void>;
  openPull(root?: Root): Promise<void>;

  // ── 历史改写 ──
  openMergeDialog(root?: Root): Promise<void>;
  mergeBranch(roots: Root[], ref: string): Promise<void>;
  openRebaseDialog(root?: Root): Promise<void>;
  /** 多个仓库依次执行，作为一次操作一起提示、一起中止；onto 可按仓库给出。 */
  rebaseOnto(roots: Root | Root[], onto: string | ((root: Root) => string), branch?: string): Promise<void>;
  interactiveRebaseFrom(root: Root, commit: Hash, opts?: { autosquash?: boolean }): Promise<void>;
  continueRebase(root: Root): Promise<void>;
  abortOperation(root: Root): Promise<void>;
  skipOperation(root: Root): Promise<void>;
  cherryPick(commits: { root: Root; hash: Hash }[]): Promise<void>;
  revertCommits(commits: { root: Root; hash: Hash }[]): Promise<void>;
  /** others：同时重置的其他仓库，每个仓库一个提交。 */
  resetTo(root: Root, commit: Hash, others?: { root: Root; hash: Hash }[]): Promise<void>;
  undoCommit(c: LogCommit): Promise<void>;
  reword(c: LogCommit): Promise<void>;
  fixup(c: LogCommit): Promise<void>;
  squashInto(c: LogCommit): Promise<void>;
  squashCommits(commits: LogCommit[]): Promise<void>;
  dropCommits(commits: LogCommit[]): Promise<void>;
  /** 提交中部分文件的操作。 */
  commitChangesAction(kind: 'revert' | 'cherryPick' | 'drop' | 'extract' | 'getFromRevision', root: Root, commit: Hash, files: FileChange[], parent?: Hash): Promise<void>;
  /** 统一处理历史操作结果：成功通知、冲突引导、停下编辑、撤销入口等。 */
  handleHistoryResult(operation: string, root: Root, r: HistoryResult, undo?: UndoToken): Promise<boolean>;

  // ── 工具 ──
  shelve(items: CommitItem[]): Promise<void>;
  /** 不弹窗，按变更列表各存一份；keepLocal 为 “Save to Shelf”（不回滚）。items 取树中选中的改动。 */
  shelveSilently(items: CommitItem[], opts?: { keepLocal?: boolean }): Promise<void>;
  openStashDialog(root?: Root): Promise<void>;
  /** 只贮藏选中的文件（“Stash Files”）；重命名需带 oldPath。 */
  stashFiles(items: CommitItem[]): Promise<void>;
  createPatch(source: PatchSource, suggestedName: string, opts?: { toClipboard?: boolean }): Promise<void>;
  /** path：直接打开该补丁文件，不再弹出文件选择框（例如把 .patch 拖到窗口上）。 */
  applyPatch(from: 'file' | 'clipboard', opts?: { path?: string }): Promise<void>;
  openFileHistory(file: FileId, opts?: { isDirectory?: boolean; startRev?: string }): void;
  openSelectionHistory(file: FileId, lines: LineRange, startRev?: string): void;
  annotate(file: FileId, rev?: string, line?: number): void;
  browseRevision(root: Root, rev: string): void;
  /** 选择一个版本与该文件比较。 */
  compareWithRevision(file: FileId): Promise<void>;
  compareWithBranch(file: FileId): Promise<void>;

  // ── 外壳 ──
  openSettings(page?: string): Promise<void>;
  openCloneDialog(): Promise<void>;
  initRepository(): Promise<void>;
  openProjectDialog(): Promise<void>;
  /** 在外部编辑器/系统默认程序中打开。 */
  editSource(file: FileId, line?: number): void;
  copyToClipboard(text: string): Promise<void>;
}

const impl: Partial<Services> = {};

export function provide(part: Partial<Services>) {
  Object.assign(impl, part);
}

export const services = new Proxy({} as Services, {
  get(_t, name: string) {
    const f = (impl as any)[name];
    if (!f) throw new Error(`Service not available: ${name}`);
    return f;
  },
});
