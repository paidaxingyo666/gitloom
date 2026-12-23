/** 图选项、视图选项与布局菜单。 */
import { toRpcError } from '@/api/client';
import type { LogSort } from '@/api/contract';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { choose } from '@/ui';
import type { Anchor, ListItem, MenuEntry } from '@/ui';
import { COLUMN_IDS, columnTitle } from './columns';
import { singleBranch } from './filters';
import type { LogModel } from './model';
import { getTabProp, setTabProp, type TabProps } from './tabs';

type LogFlags = 'compactReferences' | 'showRefNames' | 'showCommitTimestamp' | 'labelsOnLeft' | 'showDiffPreview';
const flag = (key: LogFlags, text: string): MenuEntry => ({ text, checked: getSettings().log[key], keepOpen: true, run: () => patchSettings({ log: { [key]: !getSettings().log[key] } }) });

type BoolProp = { [K in keyof TabProps]: TabProps[K] extends boolean ? K : never }[keyof TabProps];
const prop = (m: LogModel, key: BoolProp, text: string): MenuEntry => ({ text, checked: getTabProp(m.id, key), keepOpen: true, run: () => setTabProp(m.id, key, !getTabProp(m.id, key)) });

export function graphOptionsMenu(m: LogModel): MenuEntry[] {
  const sort = getTabProp(m.id, 'sort');
  const firstParent = getTabProp(m.id, 'firstParent');
  const { filter, view } = m.state.getState();
  const linear = sort === 'linear';
  const setSort = (v: LogSort) => () => {
    setTabProp(m.id, 'firstParent', false);
    setTabProp(m.id, 'sort', v);
  };
  // 有条件过滤或仅第一父提交时不支持折叠，条目隐藏而不是置灰。
  const collapse = !!view?.canCollapse;
  const empty = !view?.rowCount;
  return [
    { header: tr('Sort', '排序') },
    { text: tr('By Commit Date', '按提交日期'), checked: !firstParent && sort === 'off', keepOpen: true, run: setSort('off') },
    { text: tr('Topologically', '按拓扑'), checked: !firstParent && sort === 'bek', keepOpen: true, run: setSort('bek') },
    { header: tr('Options', '选项') },
    {
      text: tr('First Parent', '仅第一父提交'), checked: firstParent, keepOpen: true,
      run: () => {
        // 与排序互斥；再点一次恢复默认。
        if (!firstParent) setTabProp(m.id, 'sort', 'off');
        setTabProp(m.id, 'firstParent', !firstParent);
      },
    },
    { text: tr('No Merges', '不含合并'), checked: !!filter.noMerges, keepOpen: true, run: () => m.updateFilter({ noMerges: !filter.noMerges }) },
    collapse && { header: tr('Branch Actions', '分支操作') },
    collapse && { text: linear ? tr('Collapse Merges', '折叠合并') : tr('Collapse Linear Branches', '折叠线性分支'), icon: 'collapseAll', disabled: empty, run: m.collapseAll },
    collapse && { text: linear ? tr('Expand Merges', '展开合并') : tr('Expand Linear Branches', '展开线性分支'), icon: 'expandAll', disabled: empty, run: m.expandAll },
  ];
}

export function graphOptionsChanged(m: LogModel, noMerges: boolean): boolean {
  return noMerges || getTabProp(m.id, 'firstParent') || getTabProp(m.id, 'sort') !== 'off';
}

function toggleColumn(id: string) {
  const cur = getSettings().log.columns;
  if (cur.includes(id)) return patchSettings({ log: { columns: cur.filter((c) => c !== id) } });
  // 放回默认次序中的位置，而不是总加在末尾。
  const rank = (c: string) => COLUMN_IDS.indexOf(c as (typeof COLUMN_IDS)[number]);
  const at = cur.findIndex((c) => rank(c) > rank(id));
  return patchSettings({ log: { columns: at < 0 ? [...cur, id] : [...cur.slice(0, at), id, ...cur.slice(at)] } });
}

export function viewOptionsMenu(m: LogModel, anchor: Anchor): MenuEntry[] {
  return [
    { header: tr('Show', '显示') },
    useProject.getState().repos.length > 1 && prop(m, 'rootNames', tr('Root Names', '根名称')),
    flag('compactReferences', tr('Compact References View', '紧凑引用视图')),
    flag('showRefNames', tr('Tag Names', '标记名')),
    prop(m, 'showLongEdges', tr('Long Edges', '长边')),
    flag('showCommitTimestamp', tr('Commit Timestamp', '提交时间戳')),
    flag('labelsOnLeft', tr('References on the Left', '引用在左侧')),
    {
      text: tr('Columns', '列'),
      submenu: () => COLUMN_IDS.filter((c) => c !== 'subject').map((c) => ({ text: columnTitle(c), checked: getSettings().log.columns.includes(c), keepOpen: true, run: () => toggleColumn(c) })),
    },
    { header: tr('Highlight', '高亮') },
    prop(m, 'highlightMyCommits', tr('My Commits', '我的提交')),
    prop(m, 'highlightMergeCommits', tr('Merge Commits', '合并提交')),
    prop(m, 'highlightCurrentBranch', tr('Current Branch', '当前分支')),
    { text: tr('Not Cherry-Picked Commits', '未拣选的提交'), checked: m.state.getState().cherrySource !== null, run: async () => void (await toggleCherryPick(m, anchor)) },
  ];
}

/** 找出所选分支中尚未拣选到当前分支的提交。 */
async function toggleCherryPick(m: LogModel, anchor: Anchor) {
  const { cherrySource, filter } = m.state.getState();
  if (cherrySource !== null) return m.setCherryPick(null, null).catch((e) => notifyError(tr('Cannot turn off highlighting', '无法关闭高亮'), e));
  const { repos } = useProject.getState();
  let source = singleBranch(filter);
  if (!source || source === 'HEAD') {
    const current = new Set(repos.map((r) => r.branch));
    const items: ListItem<string>[] = [];
    const add = (title: string, names: Iterable<string>) => [...new Set(names)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).forEach((n, i) => items.push({ value: n, text: n, icon: 'branch', separatorAbove: i ? undefined : title }));
    add(tr('Local', '本地'), repos.flatMap((r) => r.localBranches.map((b) => b.name)).filter((n) => repos.length > 1 || !current.has(n)));
    add(tr('Remote', '远程'), repos.flatMap((r) => r.remoteBranches.map((b) => b.name)));
    source = (await choose({ title: tr('Select Source Branch', '选择源分支'), items, anchor, searchField: items.length > 10 })) ?? null;
    if (!source) return;
    await m.setFilter({ ...m.state.getState().filter, branches: [source] });
  }
  const name = source;
  // 一个视图同时只能比较一个仓库；多仓库时优先可见且含该分支的仓库。
  const repo = repos.find((r) => [...r.localBranches, ...r.remoteBranches].some((b) => b.name === name) && r.branch !== name);
  if (!repo) return notifyError(tr(`Could not compare with branch ${name}`, `无法与分支 ${name} 比较`), new Error(tr('The branch is not found or is checked out', '找不到该分支，或它就是当前分支')));
  try {
    await runTask(tr('Comparing Branches…', '正在比较分支…'), (taskId) => m.setCherryPick({ root: repo.root, source: getRepo(repo.root)?.branch ?? 'HEAD', target: name }, name, taskId));
  } catch (e) {
    if (!toRpcError(e).canceled) notifyError(tr(`Could not compare with branch ${name}`, `无法与分支 ${name} 比较`), e);
  }
}

export const PREVIEW_RIGHT = 'log.diffPreviewRight';

/** 改动文件面板的“布局”部分。 */
export function layoutMenu(m: LogModel): MenuEntry[] {
  const right = !!getSettings().ui[PREVIEW_RIGHT];
  return [
    { header: tr('Layout', '布局') },
    prop(m, 'showDetails', tr('Show Details', '显示详情')),
    flag('showDiffPreview', tr('Show Diff Preview', '显示差异预览')),
    {
      text: tr('Diff Preview Location', '差异预览位置'),
      submenu: () => [
        { text: tr('Bottom', '底部'), icon: 'previewDiffBottom', checked: !right, run: () => setUiState(PREVIEW_RIGHT, false) },
        { text: tr('Right', '右侧'), icon: 'previewDiffRight', checked: right, run: () => setUiState(PREVIEW_RIGHT, true) },
      ],
    },
  ];
}

