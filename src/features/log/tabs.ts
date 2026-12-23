/** 日志标签：每个标签的过滤条件与视图设置、持久化、恢复，以及到模型的映射。 */
import { create } from 'zustand';
import { on } from '@/api/client';
import type { LogFilter, LogOptions, LogSort } from '@/api/contract';
import { tr } from '@/i18n';
import { useLayout, type GitTab } from '@/state/layout';
import { useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState, useSettingsStore } from '@/state/settings';
import { isEmptyFilter, normalizeFilter, pushRecent, tabTitle, type PathValue } from './filters';
import { LogModel } from './model';

export const MAIN = 'log';

/** 主标签直接用设置里的值，其他标签各自保存。 */
interface SharedProps {
  showDetails: boolean;
  showBranchesPanel: boolean;
  showLongEdges: boolean;
  sort: LogSort;
  highlightMyCommits: boolean;
  highlightMergeCommits: boolean;
  highlightCurrentBranch: boolean;
}
interface OwnProps {
  rootNames: boolean;
  onlyAffected: boolean;
  firstParent: boolean;
  regex: boolean;
  matchCase: boolean;
  widths: Record<string, number>;
}
export type TabProps = SharedProps & OwnProps;

const SHARED: (keyof SharedProps)[] = ['showDetails', 'showBranchesPanel', 'showLongEdges', 'sort', 'highlightMyCommits', 'highlightMergeCommits', 'highlightCurrentBranch'];
const NO_WIDTHS: Record<string, number> = {};
const OWN: OwnProps = { rootNames: false, onlyAffected: false, firstParent: false, regex: false, matchCase: false, widths: NO_WIDTHS };

interface TabRecord {
  id: string;
  filter: LogFilter;
  props: Partial<TabProps>;
  /** 固定标题（例如“更新信息”），不随过滤条件变化。 */
  title?: string;
}

export interface Recent {
  branches: string[][];
  users: string[][];
  paths: PathValue[][];
}

interface State {
  /** 项目路径，用作保存的键。 */
  project: string | null;
  records: Record<string, TabRecord>;
  recent: Recent;
}

const NO_RECENT: Recent = { branches: [], users: [], paths: [] };
export const useLogTabs = create<State>(() => ({ project: null, records: {}, recent: NO_RECENT }));

const isShared = (k: keyof TabProps): k is keyof SharedProps => (SHARED as string[]).includes(k);

function readProp<K extends keyof TabProps>(id: string, key: K): TabProps[K] {
  const log = useSettingsStore.getState().settings!.log;
  if (id === MAIN && isShared(key)) return log[key] as TabProps[K];
  const own = useLogTabs.getState().records[id]?.props[key];
  if (own !== undefined) return own as TabProps[K];
  if (!isShared(key)) return OWN[key as keyof OwnProps] as TabProps[K];
  // 新标签沿用主标签的高亮与详情显示，图选项与分支面板用初始值。
  if (key === 'showBranchesPanel' || key === 'showLongEdges') return false as TabProps[K];
  return (key === 'sort' ? 'off' : log[key]) as TabProps[K];
}
export const getTabProp = readProp;

export function useTabProp<K extends keyof TabProps>(id: string, key: K): TabProps[K] {
  useSettingsStore((s) => (isShared(key) ? s.settings!.log[key] : null));
  useLogTabs((s) => s.records[id]?.props[key]);
  return readProp(id, key);
}

export function setTabProp<K extends keyof TabProps>(id: string, key: K, value: TabProps[K]) {
  if (id === MAIN && isShared(key)) void patchSettings({ log: { [key]: value } });
  else patchRecord(id, (r) => ({ ...r, props: { ...r.props, [key]: value } }));
  models.get(id)?.syncOptions();
  if (key === 'firstParent' || key === 'sort') updateTitles();
}

function patchRecord(id: string, fn: (r: TabRecord) => TabRecord) {
  useLogTabs.setState((s) => ({ records: { ...s.records, [id]: fn(s.records[id] ?? { id, filter: {}, props: {} }) } }));
  save();
}

const optionsOf = (id: string): LogOptions => ({
  sort: readProp(id, 'sort'),
  showLongEdges: readProp(id, 'showLongEdges'),
  ...(readProp(id, 'firstParent') ? { firstParent: true } : null),
});

// ── 模型 ──

const models = new Map<string, LogModel>();

export function getLogModel(id = MAIN): LogModel | null {
  const project = useProject.getState().project;
  if (!project) return null;
  syncProject();
  let m = models.get(id);
  if (!m) {
    m = new LogModel(id, project.id, useLogTabs.getState().records[id]?.filter ?? {}, {
      options: () => optionsOf(id),
      onFilter: (filter) => {
        patchRecord(id, (r) => ({ ...r, filter }));
        updateTitles();
      },
      openInNewTab: (filter, target) => {
        const model = openLogTab(filter);
        void model?.jumpTo(target.hash, { root: target.root, commit: true });
      },
    });
    models.set(id, m);
  }
  return m;
}
export const openModels = () => [...models.values()].filter((m) => m.isOpen);

/** 当前显示的日志标签；不在日志标签时为主日志。 */
export function activeLogId(): string {
  const id = useLayout.getState().activeGitTab;
  return id && isLogTab(id) ? id : MAIN;
}
export const activeLogModel = () => getLogModel(activeLogId());

// ── 标签 ──

const PREFIX = 'log-';
const isLogTab = (id: string) => id === MAIN || id.startsWith(PREFIX);

let component: GitTab['component'] | null = null;
/** 由 register 注入标签内容组件，避免与界面模块循环引用。 */
export const setTabComponent = (c: GitTab['component']) => (component = c);

const titleOf = (id: string) =>
  useLogTabs.getState().records[id]?.title ??
  tabTitle(models.get(id)?.state.getState().filter ?? useLogTabs.getState().records[id]?.filter ?? {}, { firstParent: readProp(id, 'firstParent'), linear: readProp(id, 'sort') === 'linear' }, useProject.getState().repos);

const gitTab = (id: string): GitTab => ({ id, title: titleOf(id), component: component!, props: { tab: id }, closable: true });

const rangeOf = (f: LogFilter) => JSON.stringify([f.branches, f.roots]);

export function openLogTab(filter: LogFilter, title?: string): LogModel | null {
  if (!useProject.getState().project || !component) return null;
  syncProject();
  // “更新信息”等自定标题的标签仍开着时切过去；范围相同即为同一次更新，用户可能已改过其他条件。
  const range = rangeOf(normalizeFilter(filter));
  const open = title && useLayout.getState().gitTabs.find((t) => {
    const r = useLogTabs.getState().records[t.id];
    return r?.title && rangeOf(r.filter) === range;
  });
  if (open) {
    useLayout.setState({ activeGitTab: open.id });
    return getLogModel(open.id);
  }
  const id = `${PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  patchRecord(id, (r) => ({ ...r, filter: normalizeFilter(filter), props: { regex: !!filter.regex, matchCase: !!filter.matchCase }, ...(title ? { title } : null) }));
  const model = getLogModel(id);
  useLayout.setState((s) => ({ gitTabs: [...s.gitTabs, gitTab(id)], activeGitTab: id }));
  return model;
}

function updateTitles() {
  const { gitTabs } = useLayout.getState();
  const next = gitTabs.map((t) => {
    if (!isLogTab(t.id)) return t;
    const title = titleOf(t.id);
    return title === t.title ? t : { ...t, title };
  });
  if (next.some((t, i) => t !== gitTabs[i])) useLayout.setState({ gitTabs: next });
}

// ── 保存与恢复 ──

const storageKey = (project: string) => `log.tabs:${project}`;

function save() {
  const { project, records, recent } = useLogTabs.getState();
  if (!project) return;
  // 设置按键深合并，删除的字段会残留；存成字符串才能整体替换。
  setUiState(storageKey(project), JSON.stringify({ records: Object.values(records), recent }));
}

export function addRecent<K extends keyof Recent>(kind: K, value: Recent[K][number]) {
  useLogTabs.setState((s) => ({ recent: { ...s.recent, [kind]: pushRecent(s.recent[kind] as unknown[][], value as unknown[]) } }));
  save();
}

let syncing = false;
/** 项目变化时丢弃旧模型并恢复新项目的标签。 */
function syncProject() {
  const path = useProject.getState().project?.path ?? null;
  if (syncing || path === useLogTabs.getState().project) return;
  syncing = true;
  try {
    models.forEach((m) => m.dispose());
    models.clear();
    let records: TabRecord[] = [];
    let recent = NO_RECENT;
    const raw = path ? getSettings().ui[storageKey(path)] : undefined;
    if (typeof raw === 'string') {
      try {
        const v = JSON.parse(raw);
        records = Array.isArray(v.records) ? v.records : [];
        recent = { ...NO_RECENT, ...v.recent };
      } catch {
        // 内容损坏时从头开始，不影响使用。
      }
    }
    // 没有过滤条件的附加标签最多恢复一个。
    let blank = false;
    records = records.filter((r) => {
      if (r.id === MAIN || !isEmptyFilter(r.filter)) return true;
      const keep = !blank;
      blank = true;
      return keep;
    });
    useLogTabs.setState({ project: path, records: Object.fromEntries(records.map((r) => [r.id, r])), recent });
    useLayout.setState((s) => {
      const others = s.gitTabs.filter((t) => t.id === MAIN || !isLogTab(t.id));
      const gitTabs = [...others, ...(component ? records.filter((r) => r.id !== MAIN).map((r) => gitTab(r.id)) : [])];
      return { gitTabs, activeGitTab: gitTabs.some((t) => t.id === s.activeGitTab) || s.activeGitTab === null ? s.activeGitTab : MAIN };
    });
    updateTitles();
  } finally {
    syncing = false;
  }
}

const HISTORY_KINDS = ['head', 'refs', 'config', 'state'];

/** 登记一次：跟踪项目、仓库与标签的变化。 */
export function initLogTabs() {
  useProject.subscribe((s, p) => {
    if (s.project?.path !== p.project?.path) syncProject();
    else if (s.repos !== p.repos) updateTitles();
  });
  useLayout.subscribe((s, p) => {
    if (s.gitTabs === p.gitTabs || syncing) return;
    const open = new Set(s.gitTabs.map((t) => t.id));
    const closed = p.gitTabs.filter((t) => t.id !== MAIN && isLogTab(t.id) && !open.has(t.id));
    if (closed.length) {
      for (const t of closed) {
        models.get(t.id)?.dispose();
        models.delete(t.id);
      }
      useLogTabs.setState((st) => {
        const records = { ...st.records };
        for (const t of closed) delete records[t.id];
        return { records };
      });
      save();
    }
    updateTitles();
  });
  useSettingsStore.subscribe((s, p) => {
    if (s.settings?.log !== p.settings?.log) models.forEach((m) => m.syncOptions());
    if (s.settings?.log !== p.settings?.log || s.settings?.appearance.language !== p.settings?.appearance.language) updateTitles();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 订阅会立即建立连接；登记阶段设置已载入，此时连接是安全的。
  on('log.updated', ({ view, error }) => models.forEach((m) => m.onUpdated(view, error)));
  on('repo.changed', (e) => {
    if (e.project !== useProject.getState().project?.id || !e.kinds.some((k) => HISTORY_KINDS.includes(k))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // 同一项目的视图共用后端数据，刷新一个即可，其余经 log.updated 更新。
      void openModels()[0]?.refresh(true);
    }, 100);
  });
}

export const newTabText = () => tr('Open New Git Log Tab', '打开新的 Git 日志标签页');
