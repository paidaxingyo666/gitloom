import { registerActions } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { guardAction } from '@/app/serviceUtil';
import { registerSlot } from '@/app/slots';
import { tr } from '@/i18n';
import { provide } from '@/services';
import { activeRepo, useProject } from '@/state/project';
import { activateToolWindow } from '@/state/layout';
import { BranchWidget, openBranchesPopup } from './BranchWidget';
import { checkoutAny } from './checkout';
import { cleanupBranches } from './CleanupDialog';
import { compareBranches, compareWithWorktree } from './compare';
import { DASHBOARD_ACTIONS } from './dashboardActions';
import { checkoutTagOrRevision, newBranchDialog, newTagDialog } from './dialogs';
import { settle } from './execute';
import { branchOf, operationRoots, reposOf } from './refs';
import { manageRemotes } from './RemotesDialog';
import { newWorktree } from './WorktreeDialog';
import { openWorktreesTab, trackWorktreesTab } from './worktrees';

registerSlot('branchWidget', BranchWidget);
provide({
  openBranchesPopup,
  checkout: checkoutAny,
  newBranchDialog,
  newTagDialog,
  compareBranches: (root, a, b) => compareBranches([root], a, b),
  compareWithWorktree: async (root, ref) => compareWithWorktree([root], ref),
  manageRemotes,
  handleMultiRootResult: async (title, r, retry, o) => (await settle(r, retry, { operation: o?.operation ?? 'checkout', errorTitle: title, allowForce: o?.allowForce ?? true })).ok,
});

const repos = () => useProject.getState().repos;
const fresh = () => reposOf(operationRoots()).some((r) => r.fresh);
const single = () => (repos().length === 1 ? repos()[0] : null);

const actions: Action[] = [
  {
    id: 'git.branches', icon: 'branch', shortcut: { mac: 'Ctrl+Shift+Backquote', win: 'Ctrl+Shift+Backquote' },
    text: () => tr('Branches…', '分支…'),
    isEnabled: () => repos().length > 0,
    run: () => openBranchesPopup(),
  },
  {
    id: 'git.newBranch', icon: 'add', shortcut: { mac: 'Mod+Alt+N', win: 'Ctrl+Alt+N' },
    text: () => tr('New Branch…', '新建分支…'),
    description: () => (fresh() ? tr('Cannot create new branch in empty repository. Make initial commit first', '无法在空仓库中创建新分支，请先进行首次提交') : ''),
    isEnabled: () => repos().length > 0 && !fresh(),
    run: guardAction(() => newBranchDialog(operationRoots())),
  },
  {
    id: 'git.checkoutRevision',
    text: () => tr('Checkout Tag or Revision…', '签出标记或修订…'),
    description: () => (fresh() ? tr('Checkout is not possible before the first commit.', '首次提交之前无法签出。') : ''),
    isEnabled: () => repos().length > 0 && !fresh(),
    run: guardAction(() => checkoutTagOrRevision(operationRoots())),
  },
  {
    id: 'git.newTag',
    text: () => tr('New Tag…', '新建标记…'),
    isEnabled: () => !!activeRepo()?.head,
    run: guardAction(async () => {
      const r = activeRepo();
      if (r) await newTagDialog(r.root);
    }),
  },
  { id: 'git.manageRemotes', text: () => tr('Manage Remotes…', '管理远程…'), isEnabled: () => repos().length > 0, run: guardAction(() => manageRemotes(activeRepo()?.root)) },
  {
    id: 'git.worktrees',
    text: () => tr('Worktrees…', '工作树…'),
    isEnabled: () => repos().length > 0,
    run: () => {
      openWorktreesTab();
      activateToolWindow('git');
    },
  },
  {
    id: 'git.newWorktree',
    text: () => tr('New Worktree…', '新建工作树…'),
    isEnabled: () => !!single() && !single()!.fresh,
    run: guardAction(async () => {
      const r = single();
      if (r) await newWorktree(r.root, branchOf(r) ? { kind: 'local', name: branchOf(r)! } : undefined);
    }),
  },
  {
    id: 'git.cleanupBranches',
    text: () => tr('Branches Cleanup…', '分支清理…'),
    isEnabled: () => !!activeRepo()?.head,
    run: guardAction(async () => {
      const r = activeRepo();
      if (r) await cleanupBranches(r.root);
    }),
  },
];
registerActions(...actions, ...DASHBOARD_ACTIONS);
trackWorktreesTab();
