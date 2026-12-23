/**
 * 公共类型。整个 contract 目录是前后端之间唯一的类型来源：
 * Rust 侧用 serde(rename_all = "camelCase") 与这里逐字段对应。
 */

/** 仓库根目录。后端给出的绝对路径，前端只当作不透明 id 使用，不要自行拼接或拆分。 */
export type Root = string;
/** 40 位（或 sha256 仓库 64 位）十六进制提交哈希。 */
export type Hash = string;
export type ProjectId = string;
/** 仓库内路径一律相对仓库根、以 `/` 分隔（Windows 也是）。 */
export type RepoPath = string;

export type FileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typeChanged'
  | 'unversioned'
  | 'ignored'
  | 'conflict';

/** 一处文件变更。`path` 为变更后的路径；删除时为原路径；重命名/复制时 `oldPath` 为原路径。 */
export interface FileChange {
  path: RepoPath;
  oldPath?: RepoPath;
  status: FileStatus;
  submodule?: boolean;
  /** 二进制文件或未统计时缺省。 */
  additions?: number;
  deletions?: number;
  /** 重命名、复制的内容相似度（0–100）；来源没有给出时缺省。 */
  similarity?: number;
}

export interface Person {
  name: string;
  email: string;
}

/** 半开区间 [start, end)，行号从 0 开始。 */
export type LineRange = [start: number, end: number];

/** 文件内容的统一引用方式，供 diff、注解、保存等使用。 */
export type ContentRef =
  | { kind: 'empty' }
  | { kind: 'worktree'; root: Root; path: RepoPath }
  | { kind: 'index'; root: Root; path: RepoPath; stage?: 0 | 1 | 2 | 3 }
  | { kind: 'revision'; root: Root; rev: string; path: RepoPath }
  | { kind: 'shelf'; project: ProjectId; shelfId: string; root: Root; path: RepoPath; side: 'base' | 'patched' }
  | { kind: 'text'; text: string; name?: string };

export type EolKind = 'lf' | 'crlf' | 'cr' | 'mixed' | 'none';

/** 载入的内容。文本的换行统一为 `\n`，原始换行见 `eol`。 */
export interface ContentPayload {
  exists: boolean;
  binary: boolean;
  /** 文本内容；二进制、不存在时为空串，超过大小上限时只有开头一段（tooLarge）。 */
  text: string;
  encoding: string;
  bom: boolean;
  eol: EolKind;
  /** 混有该编码无法还原的字节，text 中显示为替代字符；只能查看，不能编辑或写回。 */
  lossy?: boolean;
  size: number;
  /** 原始字节的 SHA-1，写回时做并发校验。 */
  hash: string;
  /** 图片等可预览的二进制，data URL。 */
  imageDataUrl?: string;
  /** 超过上限（20 MB）：text 只是开头的预览，过大的历史版本则为空。不能编辑或写回。 */
  tooLarge?: boolean;
  isSymlink?: boolean;
  /** 子模块指向的提交。 */
  submoduleCommit?: Hash;
}

/** 耗时操作可带的任务参数：带上后可用 app.cancelTask 取消，并收到 task.progress。 */
export interface TaskArg {
  taskId?: string;
}

/** 某个仓库上失败的操作。 */
export interface RootError {
  root: Root;
  message: string;
  /** 识别出的原因，见各命令说明；未识别时缺省。 */
  reason?: string;
  files?: RepoPath[];
}
