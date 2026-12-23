/** 提交窗口的动作：工具栏、右键菜单与快捷键同源。作用对象为树中选中的内容。 */
import { joinPath } from '@/app/paths';
import { registerActions, type Action, type Shortcut } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { CommitItem, FileId } from '@/api/contract';
import { guard, hasService } from '@/app/serviceUtil';
import { OCCURRENCE, QUICK_PREVIEW, goOccurrence, occurrence } from '@/app/actions/occurrence';
import { gitSubmenu } from '@/features/history/fileMenu';
import { tr } from '@/i18n';
import { services } from '@/services';
import { reloadChanges, useChanges } from '@/state/changes';
import { useProject } from '@/state/project';
import { patchSettings, getSettings } from '@/state/settings';
import type { MenuEntry } from '@/ui';
import type { ChangeItem } from '@/ui/changes';
import { canAmend, setAmend, useAmend } from './amend';
import { isAutosquash } from './autosquash';
import { deleteChangelists, editChangelist, moveToAnotherList, newChangelist, setActiveList } from './changelists';
import { cancelCommit, canCommit, commit, isBusy } from './commitFlow';
import { activeList, allChanges, changelistsOn, dataOf, fileId, focusMessage, isChange, oneLine, stagingOn } from './common';
import { acceptSide, addToVcs, deleteFiles, ignoreMenu, revertResolved, uniqueFiles } from './files';
import { listOfGroup } from './groups';
import { includeKeys } from './openCommit';
import { reloadCommitInfo, useHistory, useMessage } from './message';
import { rollbackKeys } from './RollbackDialog';
import { usePopups } from './popups';
import { stageActions, stageMenu } from './stage/actions';
import { listTree, openMergeFor, showDiff, tree } from './view';

export interface Def {
  id: string;
  text: string | (() => string);
  zh?: string;
  icon?: string;
  shortcut?: Shortcut;
  context?: string;
  visible?: () => boolean;
  enabled?: () => boolean;
  checked?: () => boolean;
  hidden?: boolean;
  run: () => unknown;
}

/** 树获得焦点时有效的快捷键作用域；消息框里不应响应 Delete、F2 等。 */
export const TREE = 'commitTree';

export const define = (d: Def): Action => ({
  id: d.id,
  text: typeof d.text === 'function' ? d.text : () => tr(d.text as string, d.zh!),
  icon: d.icon,
  shortcut: d.shortcut,
  context: d.context,
  hidden: d.hidden,
  isVisible: d.visible,
  isEnabled: () => useProject.getState().repos.length > 0 && (d.enabled?.() ?? true),
  isChecked: d.checked,
  run: () => guard(() => tr('Operation Failed', '操作失败'), d.run),
});

// ── 选择 ──

const selected = () => listTree.selectedItems();
const ofKind = (...kinds: string[]) => selected().filter((i) => kinds.includes(dataOf(i).kind));
const changes = () => selected().filter((i) => isChange(i) && dataOf(i).listId);
const selectedLists = () =>
  listTree
    .selectedGroups()
    .map(listOfGroup)
    .filter((id): id is string => id !== null);
/** 选中的列表，或所选改动唯一所属的列表。 */
function targetList(): string | null {
  const direct = selectedLists();
  const ids = new Set(direct.length ? direct : changes().map((i) => dataOf(i).listId));
  return ids.size === 1 ? [...ids][0] : null;
}
const list = (id: string | null) => useChanges.getState().snapshot?.changelists.find((l) => l.id === id);

export const toItems = (items: readonly ChangeItem[]): CommitItem[] => [...new Map(items.map((i) => [`${i.root}\u0000${i.path}`, { root: i.root, path: i.path, ...(i.oldPath ? { oldPath: i.oldPath } : null) }])).values()];
const files = (items: readonly ChangeItem[]): FileId[] => uniqueFiles(items);
const free = () => !isBusy();
/** 选中的改动；没有选中改动时为活动列表的全部改动。 */
function patchItems(): CommitItem[] {
  const own = changes();
  if (own.length) return toItems(own);
  return (activeList(useChanges.getState().snapshot)?.changes ?? []).map((c) => ({ root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) }));
}
const patchName = () => oneLine(list(targetList())?.comment || useMessage.getState().text || tr('Changes', '更改'), 60);

const lists = () => changelistsOn();
const key = (mac: string | string[], win: string | string[]): Shortcut => ({ mac, win });

const DEFS: Def[] = [
  { id: 'changes.refresh', text: 'Refresh', zh: '刷新', icon: 'refresh', run: () => Promise.all([reloadChanges(true), reloadCommitInfo()]) },
  { id: 'changes.merge', text: 'Merge…', zh: '合并…', icon: 'merge', enabled: () => free() && ofKind('conflict').length > 0 && hasService('resolveConflicts'), run: () => openMergeFor(files(ofKind('conflict'))) },
  { id: 'changes.acceptTheirs', text: 'Accept Theirs', zh: '接受他们的', enabled: () => free() && ofKind('conflict').length > 0, run: () => acceptSide(files(ofKind('conflict')), 'theirs') },
  { id: 'changes.acceptYours', text: 'Accept Yours', zh: '接受您的', enabled: () => free() && ofKind('conflict').length > 0, run: () => acceptSide(files(ofKind('conflict')), 'yours') },
  { id: 'changes.revertResolved', text: 'Revert Resolved', zh: '还原已解决', enabled: () => free() && selected().length > 0 && selected().every((i) => dataOf(i).kind === 'resolved'), run: () => revertResolved(files(selected())) },
  {
    id: 'changes.commitFile',
    text: () => (selected().length > 1 ? tr('Commit Files…', '提交文件…') : tr('Commit File…', '提交文件…')),
    icon: 'commit',
    enabled: () => free() && ofKind('change', 'unversioned').length > 0,
    run: () => {
      includeKeys(new Set(ofKind('change', 'unversioned').map((i) => i.key!)));
      focusMessage();
    },
  },
  {
    id: 'git.rollback',
    text: 'Rollback…',
    zh: '回滚…',
    icon: 'rollback',
    shortcut: key('Mod+Alt+Z', 'Ctrl+Alt+Z'),
    enabled: () => free() && !stagingOn() && allChanges(useChanges.getState().snapshot).length > 0,
    run: () => rollbackKeys(new Set(changes().map((i) => i.key!))),
  },
  { id: 'changes.showDiff', text: 'Show Diff', zh: '显示差异', icon: 'diff', shortcut: key('Mod+D', 'Ctrl+D'), context: 'commit', enabled: () => hasService('openDiff') && tree().allItems().length > 0, run: () => showDiff() },
  { id: 'changes.showDiffNewTab', text: 'Show Diff in a New Tab', zh: '在新标签页中显示差异', icon: 'openNewTab', enabled: () => hasService('openDiff') && tree().selectedItems().length > 0, run: () => showDiff('tab') },
  // 树带复选框时空格由树用来切换勾选（与 IDEA 相同），轮不到这里。
  { id: 'changes.quickPreview', text: 'Quick Preview', zh: '快速预览', shortcut: QUICK_PREVIEW, context: TREE, enabled: () => hasService('openDiff') && tree().selectedItems().length > 0, run: () => showDiff() },
  { id: 'changes.nextOccurrence', text: 'Next Occurrence', zh: '下一处', icon: 'down', shortcut: OCCURRENCE.next, context: TREE, enabled: () => !!occurrence(tree(), 1), run: () => goOccurrence(tree(), 1) },
  { id: 'changes.previousOccurrence', text: 'Previous Occurrence', zh: '上一处', icon: 'up', shortcut: OCCURRENCE.previous, context: TREE, enabled: () => !!occurrence(tree(), -1), run: () => goOccurrence(tree(), -1) },
  {
    id: 'changes.jumpToSource',
    text: 'Jump to Source',
    zh: '跳转到源',
    icon: 'edit',
    shortcut: key(['F4', 'Mod+Down'], 'F4'),
    context: TREE,
    enabled: () => tree().selectedItems().some((i) => i.status !== 'deleted' && !i.path.endsWith('/')),
    run: () => jumpToSource(tree().selectedItems()),
  },
  {
    id: 'changes.copyPath',
    text: 'Copy Path',
    zh: '复制路径',
    shortcut: key('Mod+Shift+C', 'Ctrl+Shift+C'),
    context: TREE,
    enabled: () => tree().selectedItems().length > 0,
    run: () => services.copyToClipboard(tree().selectedItems().map((i) => joinPath(i.root, i.path)).join('\n')),
  },
  {
    id: 'changes.deleteList',
    text: () => (selectedLists().length > 1 ? tr('Delete Changelists', '删除变更列表') : tr('Delete Changelist', '删除变更列表')),
    icon: 'remove',
    shortcut: key(['Delete', 'Mod+Backspace'], 'Delete'),
    context: TREE,
    visible: lists,
    enabled: () => free() && selectedLists().length > 0,
    run: () => deleteChangelists(selectedLists()),
  },
  {
    id: 'changes.delete',
    text: 'Delete…',
    zh: '删除…',
    shortcut: key(['Delete', 'Mod+Backspace'], 'Delete'),
    context: TREE,
    enabled: () => free() && !(stagingOn() ? false : selectedLists().length) && tree().selectedItems().some((i) => i.status !== 'deleted' && dataOf(i).kind !== 'amend'),
    run: () => deleteFiles(files(tree().selectedItems().filter((i) => i.status !== 'deleted' && dataOf(i).kind !== 'amend'))),
  },
  {
    id: 'changes.addToVcs',
    text: 'Add to VCS',
    zh: '添加到 VCS',
    icon: 'add',
    shortcut: key('Mod+Alt+A', 'Ctrl+Alt+A'),
    context: TREE,
    visible: () => !stagingOn(),
    enabled: () => free() && ofKind('unversioned', 'ignored').length > 0,
    run: async () => {
      const ignored = files(ofKind('ignored'));
      const plain = files(ofKind('unversioned'));
      if (plain.length) await addToVcs(plain);
      if (ignored.length) await addToVcs(ignored, { ignored: true });
    },
  },
  {
    id: 'changes.removeFromVcs',
    text: 'Remove from VCS',
    zh: '从 VCS 中移除',
    enabled: () => free() && changes().length > 0 && changes().length === selected().length && changes().every((i) => i.status === 'deleted'),
    run: async () => {
      await rpc('stage.add', { files: files(changes()) });
      await reloadChanges(true);
    },
  },
  { id: 'changes.newList', text: 'New Changelist…', zh: '新建变更列表…', icon: 'add', visible: lists, enabled: free, run: () => newChangelist() },
  { id: 'changes.setActiveList', text: 'Set Active Changelist', zh: '设为活动变更列表', shortcut: key('Ctrl+Space', 'Ctrl+Space'), context: TREE, visible: lists, enabled: () => free() && list(targetList())?.active === false, run: () => setActiveList(targetList()!) },
  { id: 'changes.editList', text: 'Edit Changelist…', zh: '编辑变更列表…', icon: 'edit', shortcut: key(['F2', 'Shift+F6'], ['F2', 'Shift+F6']), context: TREE, visible: lists, enabled: () => free() && targetList() !== null, run: () => editChangelist(targetList()!) },
  {
    id: 'changes.move',
    text: () => (selectedLists().length ? tr('Move Files to Another Changelist…', '将文件移到另一变更列表…') : tr('Move to Another Changelist…', '移到另一变更列表…')),
    shortcut: key('Mod+Shift+M', 'Alt+Shift+M'),
    context: TREE,
    visible: lists,
    enabled: () => free() && (changes().length > 0 || ofKind('unversioned').length > 0),
    run: () => moveToAnotherList(selected()),
  },
  { id: 'changes.createPatch', text: 'Create Patch from Local Changes…', zh: '从本地更改创建补丁…', icon: 'patch', enabled: () => hasService('createPatch') && patchItems().length > 0, run: () => services.createPatch({ kind: 'local', items: patchItems() }, patchName()) },
  { id: 'changes.copyPatch', text: 'Copy as Patch to Clipboard', zh: '作为补丁复制到剪贴板', enabled: () => hasService('createPatch') && patchItems().length > 0, run: () => services.createPatch({ kind: 'local', items: patchItems() }, patchName(), { toClipboard: true }) },
  { id: 'changes.shelve', text: 'Shelve Changes…', zh: '搁置更改…', icon: 'shelve', enabled: () => free() && hasService('shelve') && patchItems().length > 0, run: () => services.shelve(patchItems()) },
  {
    id: 'changes.shelveSilently',
    text: 'Shelve Silently',
    zh: '静默搁置',
    icon: 'shelve',
    shortcut: key('Mod+Shift+H', 'Ctrl+Shift+H'),
    context: 'commit',
    enabled: () => free() && !stagingOn() && hasService('shelveSilently') && patchItems().length > 0,
    run: () => services.shelveSilently(patchItems()),
  },
  { id: 'changes.expandAll', text: 'Expand All', zh: '全部展开', icon: 'expandAll', shortcut: key('Mod+Equal', 'Ctrl+Equal'), context: TREE, run: () => tree().tree?.expandAll() },
  { id: 'changes.collapseAll', text: 'Collapse All', zh: '全部折叠', icon: 'collapseAll', shortcut: key('Mod+Minus', 'Ctrl+Minus'), context: TREE, run: () => tree().tree?.collapseAll(true) },
  { id: 'changes.groupByDirectory', text: 'Directory', zh: '目录', shortcut: key('Ctrl+P', 'Ctrl+Alt+P'), context: TREE, checked: () => grouping().directory, run: () => setGrouping({ directory: !grouping().directory }) },
  { id: 'changes.groupByRepository', text: 'Repository', zh: '仓库', checked: () => grouping().repository, run: () => setGrouping({ repository: !grouping().repository }) },
  { id: 'changes.showIgnored', text: 'Ignored Files', zh: '忽略的文件', checked: () => getSettings().changes.showIgnored, run: toggleIgnored },

  { id: 'commit.commit', text: 'Commit', zh: '提交', icon: 'commit', shortcut: key(['Mod+Enter', 'Ctrl+Enter'], 'Ctrl+Enter'), context: 'commit', enabled: canCommit, run: () => commit() },
  { id: 'commit.commitAndPush', text: 'Commit and Push…', zh: '提交并推送…', shortcut: key('Mod+Alt+K', 'Ctrl+Alt+K'), context: 'commit', enabled: () => canCommit() && hasService('openPush'), run: () => commit({ push: true }) },
  { id: 'commit.commitAndRebase', text: 'Commit and Rebase…', zh: '提交并变基…', visible: () => isAutosquash(useMessage.getState().text) && !useAmend.getState().on, enabled: () => canCommit() && hasService('interactiveRebaseFrom'), run: () => commit({ rebase: true }) },
  { id: 'commit.runChecks', text: 'Run Commit Checks', zh: '运行提交检查', enabled: canCommit, run: () => commit({ checksOnly: true }) },
  { id: 'commit.cancel', text: 'Cancel Commit', zh: '取消提交', enabled: isBusy, run: cancelCommit },
  { id: 'commit.amend', text: 'Amend Commit', zh: '修正提交', icon: 'amendInline', shortcut: key('Ctrl+Alt+M', 'Alt+M'), context: 'commit', checked: () => useAmend.getState().on, enabled: () => free() && canAmend(), run: () => setAmend(!useAmend.getState().on) },
  { id: 'commit.history', text: 'Commit Message History', zh: '提交消息历史', icon: 'searchHistory', shortcut: key('Ctrl+M', 'Ctrl+M'), context: 'commit', enabled: () => free() && useMessage.getState().ready && useHistory.getState().messages.length > 0, run: () => usePopups.setState({ open: 'history' }) },
  { id: 'commit.options', text: 'Show Commit Options', zh: '显示提交选项', icon: 'settings', shortcut: key('Ctrl+O', 'Ctrl+O'), context: 'commit', run: () => usePopups.setState({ open: 'options' }) },
];

export const grouping = () => {
  const s = getSettings();
  // 暂存区模式的分组单独记忆，默认都开（规格 12.1）。
  if (stagingOn()) return { directory: s.ui['stage.groupByDirectory'] !== false, repository: s.ui['stage.groupByRepository'] !== false };
  return { directory: s.changes.groupByDirectory, repository: s.changes.groupByRepository };
};

function setGrouping(v: { directory?: boolean; repository?: boolean }) {
  const patch = stagingOn()
    ? { ui: { ...(v.directory === undefined ? null : { 'stage.groupByDirectory': v.directory }), ...(v.repository === undefined ? null : { 'stage.groupByRepository': v.repository }) } }
    : { changes: { ...(v.directory === undefined ? null : { groupByDirectory: v.directory }), ...(v.repository === undefined ? null : { groupByRepository: v.repository }) } };
  return patchSettings(patch);
}

async function toggleIgnored() {
  await patchSettings({ changes: { showIgnored: !getSettings().changes.showIgnored } });
  await reloadChanges(true);
}

export function jumpToSource(items: readonly ChangeItem[]) {
  for (const i of items.filter((x) => x.status !== 'deleted' && !x.path.endsWith('/')).slice(0, 10)) {
    if (hasService('openFile')) services.openFile({ ref: { kind: 'worktree', ...fileId(i) } });
    else services.editSource(fileId(i));
  }
}

/** 右键菜单，次序见规格第 11 节；条件不满足的条目隐藏。 */
export function contextMenu(): MenuEntry[] {
  if (stagingOn()) return stageMenu();
  const only = (...ids: string[]): MenuEntry[] => ids.map((action) => ({ action, hideWhenDisabled: true }));
  const unversioned = files(ofKind('unversioned'));
  const target = files(selected().filter((i) => dataOf(i).kind !== 'amend'));
  return [
    ...only('changes.merge', 'changes.acceptTheirs', 'changes.acceptYours'),
    '-',
    ...only('changes.revertResolved', 'changes.commitFile'),
    changes().length > 0 && 'git.rollback',
    ...only('changes.move'),
    selected().length > 0 && 'changes.showDiff',
    ...only('changes.showDiffNewTab', 'changes.jumpToSource'),
    '-',
    ...only('changes.delete', 'changes.addToVcs'),
    ignoreMenu(unversioned),
    ...only('changes.removeFromVcs'),
    '-',
    'changes.newList',
    ...(selectedLists().length ? only('changes.deleteList') : []),
    ...only('changes.setActiveList', 'changes.editList'),
    ...(changes().length ? only('changes.createPatch', 'changes.copyPatch', 'changes.shelve') : []),
    '-',
    'changes.refresh',
    '-',
    target.length > 0 && gitSubmenu({ files: target, directory: false }),
  ];
}

export const viewOptionsMenu = (): MenuEntry[] => [{ header: tr('Group By', '分组依据') }, 'changes.groupByDirectory', 'changes.groupByRepository', '-', { header: tr('Show', '显示') }, 'changes.showIgnored'];

export function registerCommitActions() {
  registerActions(...[...DEFS, ...stageActions()].map(define));
}
