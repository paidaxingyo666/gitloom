/** 分支面板的动作：工具栏、快捷键与右键菜单同源，作用于最近使用的面板。 */
import { getAction } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import type { RepoInfo, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { isFetching } from '@/features/sync/fetch';
import { tr } from '@/i18n';
import { activeRepo, getRepo } from '@/state/project';
import type { MenuEntry } from '@/ui';
import { branchMenu, compareTarget } from './branchMenu';
import { updateBranches } from './checkout';
import { compareBranches, showFilesDiff } from './compare';
import type { DashNode } from './dashboardModel';
import { newBranchDialog, renameBranch } from './dialogs';
import { toggleFavorite } from './favorites';
import { fullRef, branchOf, findRef, isCurrentIn, isMultiRoot, isProtected, localBranch, reposOf, shortRemoteName } from './refs';
import type { BranchTarget } from './refs';
import { defineRemote, manageRemotes, removeRemote } from './RemotesDialog';
import { deleteLocalBranch, deleteRemoteBranches, deleteTag } from './remove';

export interface DashboardApi {
  nodes: readonly DashNode[];
  targets: readonly BranchTarget[];
  repos: readonly RepoInfo[];
  filterLog: () => void;
  navigate: () => void;
  hide: () => void;
  focusFilter: () => void;
  mine: boolean;
  toggleMine: () => void;
}

let current: DashboardApi | null = null;
export const setDashboard = (api: DashboardApi) => (current = api);
export const clearDashboard = (api: DashboardApi | null) => {
  if (current === api) current = null;
};

const api = () => current;
const targets = () => current?.targets ?? [];
const headSelected = () => !!current?.nodes.some((n) => n.type === 'head');
const roots = (): Root[] => current?.repos.map((r) => r.root) ?? [];
const branches = () => targets().filter((t) => t.kind !== 'tag');
const isCurrent = (t: BranchTarget) => reposOf(t.roots).some((r) => isCurrentIn(r, t));

/** HEAD 所指的分支；分离状态为 null。 */
function headTarget(): BranchTarget | null {
  const repo = activeRepo();
  const name = repo && branchOf(repo);
  if (!repo || !name) return null;
  const same = reposOf(roots()).filter((r) => branchOf(r) === name);
  return { roots: same.length ? same.map((r) => r.root) : [repo.root], name, kind: 'local' };
}

const canDelete = () => targets().length > 0 && !headSelected() && targets().every((t) => !isCurrent(t) && !(t.kind === 'remote' && isProtected(shortRemoteName(t.roots, t.name))));

/** 先标签，再本地分支，最后远程分支（确认框）。 */
async function deleteSelected() {
  const list = [...targets()];
  for (const t of list) if (t.kind === 'tag') await deleteTag(t.roots, t.name);
  for (const t of list) if (t.kind === 'local') await deleteLocalBranch(t.roots, t.name);
  const remote = list.filter((t) => t.kind === 'remote' && reposOf(t.roots).some((r) => findRef(r, 'remote', t.name)));
  if (remote.length) await deleteRemoteBranches([...new Set(remote.flatMap((t) => t.roots))], remote.map((t) => t.name));
}

const tracked = () => targets().filter((t) => t.kind === 'local' && reposOf(t.roots).some((r) => localBranch(r, t.name)?.tracking));

async function createFromSelection() {
  if (headSelected() || !targets().length) return newBranchDialog(roots());
  const [t] = branches();
  await newBranchDialog(t.roots, { start: `${fullRef(t)}^0`, startLabel: t.name, name: t.kind === 'remote' ? shortRemoteName(t.roots, t.name) : t.name });
}

/** 恰好两项可比较：两个分支，或 HEAD 与一个分支。 */
function pair(): { a: BranchTarget | null; b: BranchTarget; roots: Root[] } | null {
  const [a, b] = branches();
  if (headSelected() && a && !b) return { a: null, b: a, roots: a.roots };
  if (!a || !b || branches().length !== 2) return null;
  return { a, b, roots: a.roots.filter((r) => b.roots.includes(r)) };
}

const ofPair = (run: (roots: Root[], a: string, b: string) => void) => () => {
  const p = pair();
  if (p?.roots.length) run(p.roots, p.a?.name ?? 'HEAD', p.b.name);
};

const noBranch = () => tr('Select only one branch to proceed create a new branch', '只能选择一个分支来新建分支');

export const DASHBOARD_ACTIONS: Action[] = [
  { id: 'branches.hide', icon: 'hide', text: () => tr('Hide Git Branches', '隐藏 Git 分支'), run: () => api()?.hide() },
  {
    id: 'branches.new', icon: 'add', text: () => tr('New Branch…', '新建分支…'),
    description: () => (branches().length > 1 ? noBranch() : ''),
    isEnabled: () => branches().length <= 1 && (headSelected() || targets().length === branches().length) && !!activeRepo()?.head,
    run: createFromSelection,
  },
  {
    id: 'branches.update', icon: 'update', text: () => tr('Update Selected', '更新所选项'),
    isEnabled: () => !isFetching() && hasService('updateProject') && tracked().length > 0,
    run: () => {
      const list = tracked();
      return updateBranches([...new Set(list.flatMap((t) => t.roots))], list.map((t) => t.name));
    },
  },
  {
    id: 'branches.delete', icon: 'delete', shortcut: { mac: ['Mod+Backspace', 'Mod+Delete'], win: 'Alt+Delete' },
    text: () => (targets().some((t) => t.kind === 'tag') ? tr('Delete', '删除') : targets().length > 1 ? tr('Delete Branches', '删除分支') : tr('Delete Branch', '删除分支')),
    isEnabled: canDelete,
    run: deleteSelected,
  },
  {
    id: 'branches.compare', icon: 'compareSides', shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, text: () => tr('Compare with Current', '与当前分支比较'),
    isEnabled: () => branches().some((t) => !isCurrent(t)),
    run: () => branches().filter((t) => !isCurrent(t)).forEach((t) => compareBranches(t.roots, t.name, compareTarget(t.roots))),
  },
  {
    id: 'branches.mine', icon: 'author', text: () => tr('Show My Branches', '显示我的分支'),
    description: () => tr('Branches whose exclusive commits are all authored by you', '独占提交全部由你创作的分支'),
    isChecked: () => api()?.mine ?? false, run: () => api()?.toggleMine(),
  },
  { id: 'branches.favorite', icon: 'favorite', text: () => tr('Mark/Unmark As Favorite', '标记/取消标记为收藏'), isEnabled: () => targets().length > 0, run: () => toggleFavorite(targets()) },
  {
    id: 'branches.navigate', icon: 'locate', shortcut: { mac: 'Alt+F1', win: 'Alt+F1' }, text: () => tr('Navigate Log to Selected Branch Head', '将日志导航到所选分支头'),
    isEnabled: () => headSelected() || targets().length > 0, run: () => api()?.navigate(),
  },
  {
    id: 'branches.filterLog', text: () => tr('Update Branch Filter in Log', '更新日志中的分支筛选器'),
    isEnabled: () => headSelected() || branches().length > 0, run: () => api()?.filterLog(),
  },
  {
    id: 'branches.rename', shortcut: { mac: ['F2', 'Shift+F6'], win: ['F2', 'Shift+F6'] }, text: () => tr('Rename…', '重命名…'),
    isEnabled: () => targets().length === 1 && targets()[0].kind === 'local',
    run: () => renameBranch(targets()[0].roots, targets()[0].name),
  },
  { id: 'branches.focusFilter', shortcut: { mac: 'Mod+F', win: 'Ctrl+F' }, text: () => tr('Search Branches', '搜索分支'), hidden: true, run: () => api()?.focusFilter() },
  {
    id: 'branches.compareTwo', icon: 'compareSides', text: () => tr('Compare Branches', '比较分支'),
    description: () => (pair() && !pair()!.roots.length ? tr('Select branches from the same repository', '选择来自同一仓库的分支') : ''),
    isEnabled: () => !!pair()?.roots.length, run: ofPair(compareBranches),
  },
  {
    id: 'branches.filesDiff', icon: 'diff', text: () => tr('Show Files Diff', '显示文件差异'),
    description: () => (pair() && !pair()!.roots.length ? tr('Select branches from the same repository', '选择来自同一仓库的分支') : ''),
    isVisible: () => !!pair(), isEnabled: () => !!pair()?.roots.length, run: ofPair(showFilesDiff),
  },
].map((a) => ({ context: 'branches', isVisible: () => !!current, ...a }));

export const DASHBOARD_TOOLBAR = ['branches.new', 'branches.update', 'branches.delete', 'branches.compare', 'branches.mine', 'git.fetch', 'branches.favorite', 'branches.navigate'];

/** 带禁用原因的动作项。 */
const withReason = (id: string): MenuEntry => ({ action: id, disabledReason: getAction(id)?.description?.() });

export function dashboardMenu(): MenuEntry[] {
  const nodes = current?.nodes ?? [];
  const refs = targets();
  const remotes = nodes.filter((n) => n.type === 'remote').flatMap((n) => n.remotes ?? []);
  if (nodes.length && nodes.every((n) => n.type === 'remote')) {
    const edit = remotes.flatMap(({ root, name }) => {
      const repo = getRepo(root);
      const remote = repo?.remotes.find((r) => r.name === name);
      return repo && remote ? [{ repo, remote }] : [];
    });
    const removeAll = async () => {
      for (const { repo, remote } of edit) if (!(await removeRemote(repo.root, remote))) return;
    };
    const inRepo = (r: RepoInfo) => (isMultiRoot() && edit.length > 1 ? tr(` in ${r.name}`, `（${r.name}）`) : '');
    return [
      ...(nodes.length === 1 ? edit.map(({ repo, remote }): MenuEntry => ({ text: `${tr('Edit Remote…', '编辑远程…')}${inRepo(repo)}`, icon: 'edit', run: async () => void (await defineRemote(repo, remote)) })) : []),
      { text: edit.length > 1 ? tr('Remove Remotes', '移除远程') : tr('Remove Remote', '移除远程'), icon: 'delete', disabled: !edit.length, run: removeAll },
    ];
  }
  if (nodes.length === 1 && nodes[0].type === 'section' && nodes[0].kind === 'remote') return [{ text: tr('Manage Remotes…', '管理远程…'), run: () => manageRemotes() }];
  if (headSelected() && !refs.length) {
    const head = headTarget();
    return head ? branchMenu(head) : ['branches.new'];
  }
  if (refs.length === 1 && !headSelected()) return branchMenu(refs[0]);
  if (headSelected() && branches().length === 1 && refs.length === 1) return [withReason('branches.compareTwo'), withReason('branches.filesDiff')];
  if (refs.length > 1) return [withReason('branches.compareTwo'), withReason('branches.filesDiff'), 'branches.update', 'branches.delete'];
  return [];
}
