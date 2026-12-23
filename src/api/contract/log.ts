import type { FileChange, Hash, Person, ProjectId, RepoPath, Root, TaskArg } from './common';

/** 日志过滤条件；各字段之间为“与”，字段内部为“或”。 */
export interface LogFilter {
  /**
   * 分支/标签/HEAD 名；`-name` 表示排除；`A..B` 表示区间（B 省略为 HEAD）；完整哈希表示该提交的历史。
   * 名字不存在且含正则字符时，按整串匹配的正则选取分支。
   */
  branches?: string[];
  /** 仅看这些仓库。 */
  roots?: Root[];
  /** 提交信息；全部由 7 位以上哈希组成时改为按哈希查找，此时忽略其他条件。 */
  text?: string;
  regex?: boolean;
  matchCase?: boolean;
  /** 用户名或邮箱；`*` 表示“我”。 */
  users?: string[];
  /** 毫秒时间戳。 */
  after?: number;
  before?: number;
  paths?: { root: Root; path: RepoPath; isDirectory: boolean }[];
  /** 隐藏合并提交。 */
  noMerges?: boolean;
}

export type LogSort = 'off' | 'bek' | 'linear';

export interface LogOptions {
  sort: LogSort;
  showLongEdges: boolean;
  /** 只沿第一父提交显示；开启时忽略 sort，且不可折叠。 */
  firstParent?: boolean;
}

export type RefKind = 'head' | 'local' | 'remote' | 'tag' | 'other';

export interface RefLabel {
  kind: RefKind;
  /** 例如 main、origin/main、v1.0 */
  name: string;
  /** 当前分支。 */
  current?: boolean;
}

/**
 * 一行里的图元素。坐标单位为“列”，由前端乘以列宽；按数组顺序绘制（节点在最后）。
 * `id` 为该元素在本行 graph 数组中的下标，仅在同一 version 内有效。
 * `color` 为 IDEA 的颜色编号（i32，可为负；0 为默认色），由前端换算成 RGB。
 * `head` 标记当前 HEAD 所在提交；`selected` 不由后端给出，悬停高亮见 log.graphHover。
 */
export type GraphElement =
  | { t: 'node'; id: number; pos: number; color: number; selected?: boolean; head?: boolean }
  | {
      t: 'edge';
      id: number;
      /** 本行内的列。 */
      pos: number;
      /** 相邻行（dir 方向）的列。 */
      otherPos: number;
      dir: 'up' | 'down';
      style: 'solid' | 'dashed';
      color: number;
      /** 在该端画箭头（长边被截断或指向未加载提交）。 */
      arrow?: boolean;
      /** 箭头所在行（边在此终止）。 */
      terminal?: boolean;
      selected?: boolean;
    };

export interface LogCommit {
  root: Root;
  hash: Hash;
  parents: Hash[];
  subject: string;
  author: Person;
  /** 毫秒。 */
  authorTime: number;
  committer: Person;
  commitTime: number;
}

export interface LogRow extends LogCommit {
  refs: RefLabel[];
  graph: GraphElement[];
  /** 属于当前分支历史。 */
  inCurrentBranch: boolean;
  /** 由“我”提交。 */
  mine: boolean;
  /** 比较分支时，target 历史中已进入 source 的提交（同一提交、补丁等价或合并提交，与 IDEA 相同）。 */
  cherryPicked?: boolean;
}

export interface LogViewInfo {
  viewId: string;
  /** 视图内容（行序、过滤、折叠）每次变化加一。 */
  version: number;
  rowCount: number;
  /** 图列的建议宽度（列数）。 */
  graphWidth: number;
  /** 完整历史是否已加载；false 时随后会有 log.updated。 */
  complete: boolean;
  canCollapse: boolean;
  /** 过滤器过于具体无结果、或路径过滤下图被隐藏等。 */
  graphVisible: boolean;
}

export interface CommitDetails extends LogCommit {
  /** 完整提交消息。 */
  message: string;
  signature?: { status: 'good' | 'bad' | 'unknown' | 'expired' | 'expiredKey' | 'revoked' | 'cannotCheck' | 'none'; signer?: string; fingerprint?: string };
  refs: RefLabel[];
}

export interface CommitFiles {
  root: Root;
  hash: Hash;
  /** 普通提交只有一组；合并提交第一组为“相对所有父提交都有变化”的文件，其余组依次相对每个父提交。 */
  groups: { parent: Hash | null; changes: FileChange[] }[];
}

export interface LogCommands {
  /** 打开一个日志视图。先返回最近提交（complete=false），全量载入后推送 log.updated。 */
  'log.open': { args: { project: ProjectId; filter: LogFilter; options: LogOptions } & TaskArg; result: LogViewInfo };
  'log.close': { args: { viewId: string }; result: null };
  'log.setFilter': { args: { viewId: string; filter: LogFilter } & TaskArg; result: LogViewInfo };
  'log.setOptions': { args: { viewId: string; options: LogOptions }; result: LogViewInfo };
  /** 仓库变化后重新读取；无变化时 version 不变。同一项目的其他视图经 log.updated 更新。 */
  'log.refresh': { args: { viewId: string } & TaskArg; result: LogViewInfo };
  /** version 过期时返回 code=staleView，前端应改用最新 version 重取。 */
  'log.rows': { args: { viewId: string; version: number; from: number; count: number }; result: LogRow[] };
  /** 点击图元素：可能跳转到某行，或折叠/展开线性片段。箭头目标不在视图中时 jumpTo 为 null，version 不变。 */
  'log.graphClick': { args: { viewId: string; version: number; row: number; elementId: number }; result: { view: LogViewInfo; jumpTo: number | null } };
  /** 悬停图元素：返回需要整体高亮的行区间内的元素 id；传 null 清除。 */
  'log.graphHover': { args: { viewId: string; version: number; row: number; elementId: number | null }; result: { selected: { row: number; ids: number[] }[]; jumpTo: { row: number | null; hash: Hash | null } | null } };
  'log.collapseAll': { args: { viewId: string }; result: LogViewInfo };
  'log.expandAll': { args: { viewId: string }; result: LogViewInfo };
  /**
   * 定位哈希（可为短哈希）、分支、标签。
   * filteredOut：提交存在但不在当前视图；notFound：不存在，或不在任何引用的历史中。
   * 完整历史尚未加载时会等待加载结束再下结论。
   */
  'log.locate': {
    args: { viewId: string; query: string; root?: Root };
    result: { kind: 'found'; row: number; hash: Hash; root: Root } | { kind: 'filteredOut'; hash: Hash; root: Root } | { kind: 'notFound' };
  };
  /** 某行的父/子提交所在行。 */
  'log.adjacent': { args: { viewId: string; version: number; row: number; direction: 'parent' | 'child' }; result: number[] };
  'log.details': { args: { commits: { root: Root; hash: Hash }[]; withSignature?: boolean }; result: CommitDetails[] };
  'log.files': { args: { commits: { root: Root; hash: Hash }[] } & TaskArg; result: CommitFiles[] };
  'log.containingBranches': { args: { root: Root; hash: Hash } & TaskArg; result: { local: string[]; remote: string[]; tags: string[] } };
  /** 过滤器用户补全。 */
  'log.users': { args: { project: ProjectId }; result: Person[] };
  /** 路径补全：返回匹配的目录与文件。 */
  'log.completePath': { args: { project: ProjectId; query: string; limit: number }; result: { root: Root; path: RepoPath; isDirectory: boolean }[] };
  /** 高亮 target 中已被 cherry-pick 到 source 的提交；传 null 关闭。刷新后自动重算，分支消失则不再高亮。 */
  'log.setCherryPickHighlight': { args: { viewId: string; compare: { root: Root; source: string; target: string } | null } & TaskArg; result: LogViewInfo };
}

export interface LogEvents {
  /** 全量加载完成或后台刷新使视图变化。 */
  /** error：完整历史或全部匹配读取失败，不会再有更新；log.refresh 会重试。 */
  'log.updated': { viewId: string; view: LogViewInfo; error?: string };
}
