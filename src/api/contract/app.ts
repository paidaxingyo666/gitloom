import type { ProjectId, Root, TaskArg } from './common';

export interface GitInfo {
  path: string;
  /** 例如 "2.47.1"；不可用时为空。 */
  version: string;
  ok: boolean;
  /** 低于最低支持版本 2.19 时为 true。 */
  tooOld: boolean;
  error?: string;
}

export interface AppInfo {
  version: string;
  platform: 'macos' | 'windows' | 'linux';
  dataDir: string;
  git: GitInfo;
}

export interface GitSettings {
  executable: string;
  updateMethod: 'merge' | 'rebase';
  saveChangesPolicy: 'stash' | 'shelve';
  autoUpdateIfPushRejected: boolean;
  protectedBranches: string[];
  previewPushOnCommitAndPush: boolean;
  previewPushProtectedOnly: boolean;
  warnAboutCrlf: boolean;
  warnAboutDetachedHead: boolean;
  warnAboutLargeFiles: boolean;
  largeFileLimitMb: number;
  warnAboutBadFileNames: boolean;
  cherryPickAddSuffix: boolean;
  pushTags: 'none' | 'all' | 'followTags';
  fetchTagsMode: '' | '--prune-tags' | '--tags' | '--no-tags';
  fetchPrune: boolean;
  autoFetch: boolean;
  autoFetchIntervalMinutes: number;
  runHooks: boolean;
  syncBranches: boolean;
  combinedStashesAndShelves: boolean;
  stagingAreaEnabled: boolean;
  useCredentialHelper: boolean;
}

export interface CommitSettings {
  clearInitialMessage: boolean;
  forceNonEmptyMessage: boolean;
  subjectLimit: number;
  bodyLimit: number;
  checkSubjectLimit: boolean;
  checkBodyLimit: boolean;
  checkBlankLine: boolean;
  checkTodo: boolean;
  checkConflictMarkers: boolean;
  signOff: boolean;
  gpgSign: boolean;
  gpgKey: string;
  recentMessagesLimit: number;
}

export interface ChangesSettings {
  changelistsEnabled: boolean;
  partialChangelistsEnabled: boolean;
  deleteEmptyInactiveList: 'ask' | 'yes' | 'no';
  createChangelistsAutomatically: boolean;
  showIgnored: boolean;
  groupByDirectory: boolean;
  groupByRepository: boolean;
  addUnversioned: 'ask' | 'yes' | 'no';
}

export type IgnorePolicy = 'default' | 'trim' | 'ignoreWhitespace' | 'ignoreWhitespaceEmptyLines';
export type HighlightPolicy = 'words' | 'lines' | 'split' | 'chars' | 'none';

export interface DiffSettings {
  ignorePolicy: IgnorePolicy;
  highlightPolicy: HighlightPolicy;
  viewer: 'side' | 'unified';
  syncScroll: boolean;
  collapseUnchanged: boolean;
  contextLines: number;
  showWhitespaces: boolean;
  showLineNumbers: boolean;
  softWraps: boolean;
  autoApplyNonConflicted: boolean;
  alignChanges: boolean;
  goToNextFile: boolean;
}

export interface LogSettings {
  showRefNames: boolean;
  compactReferences: boolean;
  labelsOnLeft: boolean;
  showCommitTimestamp: boolean;
  showDetails: boolean;
  showDiffPreview: boolean;
  showBranchesPanel: boolean;
  showLongEdges: boolean;
  showChangesFromParents: boolean;
  highlightMyCommits: boolean;
  highlightMergeCommits: boolean;
  highlightCurrentBranch: boolean;
  highlightCherryPicked: boolean;
  sort: 'off' | 'bek' | 'linear';
  columns: string[];
  branchClickAction: 'navigate' | 'filter' | 'none';
}

export interface AppearanceSettings {
  theme: 'system' | 'dark' | 'light';
  language: 'system' | 'zh' | 'en';
  uiFontSize: number;
  editorFont: string;
  editorFontSize: number;
  externalEditor: string;
  compactMode: boolean;
  reopenLastProject: boolean;
}

export interface Settings {
  git: GitSettings;
  commit: CommitSettings;
  changes: ChangesSettings;
  diff: DiffSettings;
  log: LogSettings;
  appearance: AppearanceSettings;
  ui: Record<string, any>;
}

export type DeepPartial<T> = T extends any[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> | null } : T;

export interface RecentProject {
  path: string;
  name: string;
  /** 毫秒。 */
  lastOpened: number;
  /** 目录是否仍然存在。 */
  exists: boolean;
  branch?: string;
}

export interface ConsoleLine {
  seq: number;
  time: number;
  root: Root;
  kind: 'command' | 'stdout' | 'stderr';
  text: string;
}

/** 自带配置会执行命令、用户尚未确认的仓库。 */
export interface UntrustedRepository {
  root: Root;
  /** 风险项内容的指纹，确认时原样传回。 */
  fingerprint: string;
  items: { key: string; value: string; file: string }[];
}

export interface ProjectInfo {
  id: ProjectId;
  path: string;
  name: string;
  roots: Root[];
  /** 发现但因 safe.directory 被 git 拒绝的仓库。 */
  dubiousRoots: Root[];
  /** 项目打开后新出现、配置会执行命令的仓库；确认（project.trustConfig）并重新扫描后才加入 roots。 */
  untrustedRoots?: UntrustedRepository[];
  /** 正在使用手动维护的根映射（project.setRoots）。 */
  manualRoots?: boolean;
  /** 手动映射时，自动发现但未登记的仓库（“Unregistered roots”）。 */
  unregisteredRoots?: Root[];
  /** 手动映射中已不是 git 仓库的目录（“Invalid VCS root mapping”）。 */
  invalidRoots?: Root[];
}

export interface CredentialsRequest {
  url: string;
  /** 地址里已写明用户名，不可改。 */
  username: string | null;
  /** 刚才用这些凭据登录失败。 */
  failed: boolean;
  lastUsername: string | null;
  /** active：凭据由 git 的凭据助手保存；available：已配置助手，但设置为不使用。 */
  helper: 'active' | 'available' | null;
}

export type Interaction =
  | { id: string; kind: 'credentials'; payload: CredentialsRequest }
  | { id: string; kind: 'passphrase'; payload: { key: string; failed: boolean; gpg?: boolean } }
  | { id: string; kind: 'sshPassword'; payload: { target: string; failed: boolean } }
  | { id: string; kind: 'hostKey'; payload: { text: string } }
  | { id: string; kind: 'secret'; payload: { text: string; /** 索取 PIN 时为令牌名称。 */ pin?: string } }
  | { id: string; kind: 'commitMessage'; payload: { root: Root; message: string; purpose: 'reword' | 'squash' | 'other' } };

export interface AppCommands {
  'app.info': { args: {}; result: AppInfo };
  /** path 为空串时测试自动探测到的 git。探测失败不抛错，见 GitInfo.error。 */
  'app.testGit': { args: { path: string }; result: GitInfo };
  'app.settings': { args: {}; result: Settings };
  /** 深合并；`ui` 中值为 null 的键会被删除。广播 settings.changed。 */
  'app.patchSettings': { args: { patch: DeepPartial<Settings> }; result: Settings };
  'app.recent': { args: {}; result: RecentProject[] };
  'app.removeRecent': { args: { path: string }; result: null };
  'app.cancelTask': { args: { taskId: string }; result: boolean };
  /**
   * 应答 interaction 事件。取消传 null。
   * credentials → {username,password,remember} 或 {useHelper:true}（改用凭据助手并重跑命令）；passphrase/sshPassword → {value,remember}；
   * hostKey → {accept}；secret → {value}；commitMessage → {message}
   */
  'app.respond': { args: { id: string; value: unknown }; result: boolean };
  /** 尚未应答的 interaction；发出时可能没有窗口，窗口启动时取一次补上。 */
  'app.interactions': { args: {}; result: Interaction[] };
  'app.console': { args: {}; result: ConsoleLine[] };
  'app.clearConsole': { args: {}; result: null };
  /**
   * 用配置的外部编辑器或系统默认程序打开；line 从 1 开始。path 为绝对路径。
   * 只有图片、文档、源码等已知安全的类型交给默认程序，其余改用系统文本编辑器打开，以免运行仓库里的脚本。
   * 本命令与下面两个命令：路径不存在 code=notFound；程序启动失败 code=launchFailed，details={command}。
   */
  'app.openInEditor': { args: { path: string; line?: number }; result: null };
  'app.revealInFileManager': { args: { path: string }; result: null };
  'app.openTerminal': { args: { path: string }; result: null };
  /** 仅 macOS：请系统弹出 Xcode 命令行工具的安装对话框。 */
  'app.installCommandLineTools': { args: {}; result: null };

  /**
   * 打开目录。目录内（含父级、子级）找不到 git 仓库时返回 code=noRepository，details={path}；目录是裸仓库时为 bareRepository。
   * 仓库自带的配置会执行命令且用户未确认过时，不运行 git，返回 code=untrustedConfig，details={path, repositories: UntrustedRepository[]}；
   * project.init 与 project.setRoots 同样如此。
   */
  'project.open': { args: { path: string }; result: ProjectInfo };
  /** 同一目录可被多个窗口打开；每次 open 对应一次 close，全部关闭后才停止监听。 */
  'project.close': { args: { project: ProjectId }; result: null };
  /** 目录不存在时创建。对已有仓库重新 init 时忽略 initialBranch。 */
  'project.init': { args: { path: string; initialBranch?: string }; result: ProjectInfo };
  /** 失败 code：directoryNotEmpty / cannotCreateDirectory（details={path}）、canceled、git。取消后清理半成品目录。 */
  'project.clone': {
    args: { url: string; parentDir: string; directoryName: string; depth?: number; recurseSubmodules?: boolean } & TaskArg;
    result: { path: string };
  };
  /** 重新扫描仓库根并返回最新信息。 */
  'project.rescan': { args: { project: ProjectId }; result: ProjectInfo };
  /** 记住用户已确认这些仓库的配置；风险项变化后会再次要求确认。 */
  'project.trustConfig': { args: { repositories: { root: Root; fingerprint: string }[] }; result: null };
  /** 执行 git config --global --add safe.directory。 */
  'project.trustDirectory': { args: { project: ProjectId; root: Root }; result: ProjectInfo };
  /** 手动维护根映射（Directory Mappings）。传空数组恢复自动发现；含非 git 仓库时 code=noRepository，details={path}。 */
  'project.setRoots': { args: { project: ProjectId; roots: Root[] }; result: ProjectInfo };
}

export interface AppEvents {
  interaction: Interaction;
  'interaction.closed': { id: string };
  'settings.changed': Settings;
  'task.progress': { taskId: string; text: string; fraction: number | null };
  console: ConsoleLine;
  /** 仓库根列表变化（新增、删除、信任后）。 */
  'project.changed': ProjectInfo;
}
