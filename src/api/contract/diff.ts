import type { HighlightPolicy, IgnorePolicy } from './app';
import type { ContentPayload, ContentRef, FileChange, LineRange, ProjectId, RepoPath, Root, RootError, TaskArg } from './common';
import type { CommitItem, FileId } from './changes';

/** 行内差异，偏移为相对该 fragment 起始位置的字符（UTF-16 code unit）偏移。 */
export interface InnerFragment {
  left: LineRange;
  right: LineRange;
}

export interface LineFragment {
  left: LineRange;
  right: LineRange;
  /** null：不做行内高亮（整块）；空数组：行内在当前忽略策略下相同。 */
  inner: InnerFragment[] | null;
}

export interface DiffOptions {
  ignorePolicy: IgnorePolicy;
  highlightPolicy: HighlightPolicy;
}

export type MergeChangeType = 'inserted' | 'deleted' | 'modified' | 'conflict';

export interface MergeChunk {
  left: LineRange;
  base: LineRange;
  right: LineRange;
  type: MergeChangeType;
  /** 哪一侧有改动。 */
  leftChanged: boolean;
  rightChanged: boolean;
  /** 可用“魔法棒”自动解决的冲突；给出解决后的文本行（含换行规则见 text）。 */
  resolvable: boolean;
  /** 行内差异，用于高亮；偏移相对各自块起点。 */
  inner: { left: LineRange[]; base: LineRange[]; right: LineRange[] } | null;
}

export interface DiffPair {
  left: ContentPayload;
  right: ContentPayload;
}

export type PatchSource =
  | { kind: 'local'; items: CommitItem[] }
  | { kind: 'commits'; commits: { root: Root; hash: string }[] }
  | { kind: 'range'; root: Root; from: string; to: string | null; paths?: RepoPath[] }
  /** 某提交中的部分文件。 */
  | { kind: 'commitFiles'; root: Root; hash: string; parent: string | null; paths: RepoPath[] };

export interface ParsedPatchFile {
  /** 补丁文件中的序号。 */
  index: number;
  oldPath: RepoPath | null;
  newPath: RepoPath | null;
  status: FileChange['status'];
  binary: boolean;
  hunks: number;
  /** 自动匹配到的目标文件；null 表示未找到。重命名、复制时是现有的源文件，新路径由后端按相同的基准目录推算。 */
  target: { root: Root; path: RepoPath } | null;
  /** 匹配目标时忽略的前导目录层数，原样传给 patch.apply。 */
  strip: number;
  /** 预检结果。 */
  applicable: 'ok' | 'alreadyApplied' | 'conflict' | 'missingBase';
}

/** 差异过大无法比较时，diff.compare / diff.compare3 以 code='tooBig' 失败，界面应提示并降级为纯文本显示。 */
export interface DiffCommands {
  'diff.load': { args: { left: ContentRef; right: ContentRef }; result: DiffPair };
  'diff.compare': { args: { left: string; right: string; options: DiffOptions }; result: LineFragment[] };
  /** 三方比较。 */
  'diff.compare3': { args: { left: string; base: string; right: string; options: DiffOptions }; result: MergeChunk[] };
  /** 尝试自动解决单个冲突块（传入该块三方文本）；无法解决返回 null。 */
  'diff.resolveChunk': { args: { left: string; base: string; right: string; ignorePolicy: IgnorePolicy }; result: string | null };
  /** 两个版本之间（to 为 null 表示工作区）的变更文件。无共同祖先时 code='noMergeBase'，版本不存在时 code='notFound'。 */
  'diff.files': { args: { root: Root; from: string; to: string | null; paths?: RepoPath[]; mergeBase?: boolean } & TaskArg; result: FileChange[] };

  /** basePath 为绝对路径；缺省时单仓库取仓库根，多仓库取项目目录。selection 过期时 code='staleSelection'。
   *  不能用一种编码表示的文件输出为二进制补丁；仓库属性强制按文本比较因而做不到时 code='lossyText'。 */
  'patch.create': { args: { project: ProjectId; source: PatchSource; reverse?: boolean; basePath?: string }; result: { text: string } };
  /** encoding 缺省为 UTF-8；有字符无法表示时 code='unencodable'，不写入。 */
  'patch.save': { args: { path: string; text: string; encoding?: string }; result: null };
  /** 不含补丁时 code='notAPatch'；格式损坏时 code='patchSyntax'，details.line 为行号（从 1 开始）。 */
  'patch.parse': { args: { project: ProjectId; text: string; reverse?: boolean }; result: ParsedPatchFile[] };
  'patch.readFile': { args: { path: string }; result: { text: string } };
  /** 应用补丁到工作区；无法直接应用的块尝试三方合并，仍冲突的文件写入 conflicts 由前端打开合并界面。
   *  冲突文件的内容保持不动；applied 只计实际改动的文件，本来就已应用的不计。
   *  errors[].files 为目标路径，errors[].reason 见 PatchErrorReason。
   *  途中取消时已写入的内容会撤回并以 canceled 失败；撤不回来（文件过大）时返回部分结果，未处理的文件 reason=canceled。 */
  'patch.apply': {
    args: { project: ProjectId; text: string; files: { index: number; target: { root: Root; path: RepoPath }; strip: number; /** 要新建的文件已存在时直接覆盖。 */ overwrite?: boolean }[]; reverse?: boolean; changelist?: string } & TaskArg;
    /** snapshot：有错误或冲突时给出，可传给 patch.rollback 整体撤回。 */
    result: { applied: number; errors: RootError[]; conflicts: PatchConflict[]; snapshot?: string };
  };
  /**
   * 撤回最近一次 patch.apply 对工作区与暂存区的改动。written 为其后在合并界面写入的文件与 content.save 返回的 hash，一并撤回。
   * 之后又被改过的文件（或其暂存状态）保持不动，列在 skipped。
   * 有文件没能恢复时报错，details.files 为未恢复的文件，同一快照可重试。快照只保留最近一次，过期 code='notFound'。
   */
  'patch.rollback': { args: { project: ProjectId; snapshot: string; written?: (FileId & { hash: string })[] }; result: { skipped: FileId[] } };
  /** 更换目标或剥离层数后重新预检，结果与 files 一一对应。 */
  'patch.check': { args: { project: ProjectId; text: string; files: { index: number; target: { root: Root; path: RepoPath } | null; strip: number }[]; reverse?: boolean }; result: ParsedPatchFile['applicable'][] };
  /** 单个文件应用前后的文本；没有目标时只由补丁块拼出。files 只取一项。 */
  'patch.preview': { args: { project: ProjectId; text: string; files: { index: number; target: { root: Root; path: RepoPath } | null; strip: number }[]; reverse?: boolean }; result: { applicable: ParsedPatchFile['applicable']; path: RepoPath | null; binary: boolean; local: string | null; patched: string | null } };
}

/** 单个文件无法应用的原因；出错的文件不会被改动。 */
export type PatchErrorReason =
  /** 要修改或删除的文件不存在。 */
  | 'missingBase'
  /** 新建、重命名的目标已存在。 */
  | 'fileExists'
  /** 要删除的文件有补丁之外的内容。 */
  | 'localChanges'
  /** 文本补丁的目标是二进制文件。 */
  | 'binaryFile'
  /** 二进制内容与补丁不符，message 为 git 原文。 */
  | 'binaryMismatch'
  /** 目标文件的编码无法表示补丁内容。 */
  | 'encoding'
  /** 补丁要改换行符，而本地文件的换行符与补丁两侧都不同。 */
  | 'lineEndings'
  /** 路径指向仓库外、.git 内或经过符号链接。 */
  | 'unsafePath'
  /** 子模块指针、或目标是符号链接。 */
  | 'unsupported'
  | 'invalidArgs'
  /** 内容已写入，仅暂存区未能更新（如被其他 git 进程占用）。 */
  | 'index'
  /** 取消前没有处理到。 */
  | 'canceled'
  | 'io';

export interface PatchConflict {
  root: Root;
  path: RepoPath;
  /** 三方内容：base 缺省表示找不到基准，只能手动处理。 */
  local: string;
  base: string | null;
  patched: string;
}
