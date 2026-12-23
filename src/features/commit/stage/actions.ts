/** 暂存区模式的动作与右键菜单（规格 12.2）。 */
import { hasService } from '@/app/serviceUtil';
import { stagedDiffFile, unstagedDiffFile } from '@/features/diff/request';
import { tr } from '@/i18n';
import { services } from '@/services';
import { getSettings, setUiState } from '@/state/settings';
import type { MenuEntry } from '@/ui';
import { changeKind } from './groups';
import { TREE, toItems, type Def } from '../actions';
import { isBusy } from '../commitFlow';
import { dataOf, nameOf, oneLine, stagingOn } from '../common';
import { ignoreMenu } from '../files';
import { useMessage } from '../message';
import { openMergeFor, stageTree } from '../view';
import { acceptSide } from '../files';
import { rollbackUnstaged, stageAllTracked, stageFiles, stagePathsOnly, unstageFiles } from './ops';
import { COMMIT_ALL, commitAllEnabled, useStage } from './store';

const of = (...kinds: string[]) => stageTree.selectedItems().filter((i) => kinds.includes(dataOf(i).kind));
const free = () => stagingOn() && !isBusy();
const has = (...kinds: string[]) => () => free() && of(...kinds).length > 0;
const patchItems = () => toItems(of('staged', 'unstaged'));
const patchName = () => oneLine(useMessage.getState().text || tr('Changes', '更改'), 60);

/** 同一文件的暂存与未暂存改动，用于三方比较。 */
const threeWay = () => {
  const [f] = of('staged', 'unstaged');
  const s = f && useStage.getState().statuses?.find((x) => x.root === f.root);
  const staged = s?.staged.find((c) => c.path === f.path);
  const unstaged = s?.unstaged.find((c) => c.path === f.path || c.oldPath === f.path);
  return f && staged && unstaged ? { root: f.root, staged, unstaged } : null;
};

export function compareThree() {
  const t = threeWay();
  if (!t) return;
  const a = stagedDiffFile(t.root, t.staged);
  const b = unstagedDiffFile(t.root, t.unstaged);
  services.openDiff({
    key: `stage.three:${t.root}:${t.staged.path}`,
    title: tr(`${nameOf(t.staged.path)}: HEAD, Staged and Local`, `${nameOf(t.staged.path)}：HEAD、已暂存与本地`),
    files: [{ root: t.root, path: t.unstaged.path, oldPath: t.staged.oldPath, status: changeKind(t.staged, t.unstaged), left: a.left, middle: a.right, right: b.right }],
    index: 0,
  });
}

export const stageActions = (): Def[] => [
  { id: 'stage.add', text: 'Stage', zh: '暂存', icon: 'add', shortcut: { mac: 'Mod+Alt+A', win: 'Ctrl+Alt+A' }, context: TREE, visible: stagingOn, enabled: has('unstaged', 'untracked', 'ignored'), run: () => stageFiles(of('unstaged', 'untracked', 'ignored')) },
  { id: 'stage.addIntent', text: 'Stage Without Content', zh: '仅暂存路径', visible: stagingOn, enabled: has('untracked'), run: () => stagePathsOnly(of('untracked')) },
  { id: 'stage.unstage', text: 'Unstage', zh: '取消暂存', icon: 'remove', shortcut: { mac: 'Mod+Alt+Z', win: 'Ctrl+Alt+Z' }, context: TREE, visible: stagingOn, enabled: has('staged'), run: () => unstageFiles(of('staged')) },
  { id: 'stage.stashFiles', text: 'Stash Files', zh: '贮藏文件', icon: 'stash', visible: stagingOn, enabled: () => has('staged', 'unstaged', 'untracked')() && hasService('stashFiles'), run: () => services.stashFiles(toItems(of('staged', 'unstaged', 'untracked'))) },
  { id: 'stage.rollback', text: 'Rollback', zh: '回滚', icon: 'rollback', shortcut: { mac: 'Mod+Alt+Z', win: 'Ctrl+Alt+Z' }, context: TREE, visible: stagingOn, enabled: () => has('unstaged')() && !of('staged').length, run: () => rollbackUnstaged(of('unstaged')) },
  { id: 'stage.addAllTracked', text: 'Stage All Tracked', zh: '暂存全部已跟踪', icon: 'selectAll', visible: stagingOn, enabled: () => free() && !!useStage.getState().statuses?.some((s) => s.unstaged.length), run: stageAllTracked },
  { id: 'stage.stashAll', text: 'Stash Silently', zh: '静默贮藏', icon: 'stash', visible: stagingOn, enabled: () => free() && hasService('stashFiles') && allItems().length > 0, run: () => services.stashFiles(allItems()) },
  { id: 'stage.compareThree', text: 'Compare HEAD, Staged and Local Versions', zh: '比较 HEAD、已暂存与本地版本', icon: 'compareSides', visible: stagingOn, enabled: () => hasService('openDiff') && !!threeWay(), run: compareThree },
  { id: 'stage.merge', text: 'Merge…', zh: '合并…', icon: 'merge', visible: stagingOn, enabled: () => has('conflict')() && hasService('resolveConflicts'), run: () => openMergeFor(of('conflict')) },
  { id: 'stage.acceptTheirs', text: 'Accept Theirs', zh: '接受他们的', visible: stagingOn, enabled: has('conflict'), run: () => acceptSide(of('conflict'), 'theirs') },
  { id: 'stage.acceptYours', text: 'Accept Yours', zh: '接受您的', visible: stagingOn, enabled: has('conflict'), run: () => acceptSide(of('conflict'), 'yours') },
  { id: 'stage.createPatch', text: 'Create Patch…', zh: '创建补丁…', icon: 'patch', visible: stagingOn, enabled: () => hasService('createPatch') && patchItems().length > 0, run: () => services.createPatch({ kind: 'local', items: patchItems() }, patchName()) },
  { id: 'stage.copyPatch', text: 'Copy as Patch to Clipboard', zh: '作为补丁复制到剪贴板', visible: stagingOn, enabled: () => hasService('createPatch') && patchItems().length > 0, run: () => services.createPatch({ kind: 'local', items: patchItems() }, patchName(), { toClipboard: true }) },
  { id: 'stage.commitAll', text: 'Commit All when Nothing Is Staged', zh: '没有暂存内容时提交全部', visible: stagingOn, checked: commitAllEnabled, run: () => setUiState(COMMIT_ALL, getSettings().ui[COMMIT_ALL] === false) },
];

/** 已跟踪的全部改动，静默贮藏用。 */
const allItems = () =>
  toItems((useStage.getState().statuses ?? []).flatMap((s) => [...s.staged, ...s.unstaged].map((c) => ({ ...c, root: s.root }))));

export function stageMenu(): MenuEntry[] {
  const only = (...ids: string[]): MenuEntry[] => ids.map((action) => ({ action, hideWhenDisabled: true }));
  const [first, ...rest] = stageTree.selectedItems();
  const history = first && !rest.length && !['untracked', 'ignored'].includes(dataOf(first).kind) && hasService('openFileHistory');
  return [
    ...only('stage.merge', 'stage.acceptTheirs', 'stage.acceptYours', 'stage.add', 'stage.addIntent', 'stage.unstage', 'stage.stashFiles', 'stage.rollback', 'changes.delete'),
    ignoreMenu(of('untracked')),
    '-',
    !!first && 'changes.showDiff',
    ...only('changes.showDiffNewTab', 'stage.compareThree', 'changes.jumpToSource', 'stage.createPatch', 'stage.copyPatch'),
    '-',
    history && { text: tr('Show History', '显示历史'), icon: 'history', run: () => services.openFileHistory({ root: first.root, path: first.path }) },
    '-',
    'changes.refresh',
  ];
}
