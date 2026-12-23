/**
 * 主菜单 Git 与主工具栏用到的全局动作。实现都在各功能提供的 services 里，
 * 服务尚未提供时动作置灰。功能模块可用相同 id 重新登记以覆盖。
 */
import { getAction, registerActions } from '@/actions/registry';
import type { Action, Shortcut } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { CommitItem, FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { Services } from '@/services';
import { useChanges } from '@/state/changes';
import { activateToolWindow, setCommitTab, useLayout } from '@/state/layout';
import { notify, notifyError } from '@/state/notifications';
import { activeRepo, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { choose, runActionLater } from './util';
import { hasConflicts, pickRepo, reposIn } from '../repoOps';
import { guardAction, hasService } from '../serviceUtil';
import { hasSlot } from '../slots';

const hasRepos = () => useProject.getState().repos.length > 0;

interface Def {
  id: string;
  en: string;
  zh: string;
  icon?: string;
  shortcut?: Shortcut;
  needs?: keyof Services;
  enabled?: () => boolean;
  visible?: () => boolean;
  run: () => unknown;
}

const make = (d: Def): Action => ({
  id: d.id,
  text: () => tr(d.en, d.zh),
  icon: d.icon,
  shortcut: d.shortcut,
  isVisible: d.visible,
  isEnabled: () => hasRepos() && (!d.needs || hasService(d.needs)) && (d.enabled?.() ?? true),
  run: guardAction(d.run),
});

const inState = (state: 'merging' | 'rebasing' | 'cherryPicking' | 'reverting') => () => reposIn(state).length > 0;
const withRepo = (state: 'merging' | 'rebasing' | 'cherryPicking' | 'reverting', fn: (root: string) => unknown) => async () => {
  const root = await pickRepo(reposIn(state));
  if (root) await fn(root);
};

function allChanges(): CommitItem[] {
  return (useChanges.getState().snapshot?.changelists ?? []).flatMap((l) => l.changes.map((c) => ({ root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) })));
}

/** 提交窗口中勾选的改动；没有勾选时取全部本地改动。 */
function targetItems(): CommitItem[] {
  const included = hasService('includedItems') ? services.includedItems() : [];
  return included.length ? included : allChanges();
}
const hasChanges = () => (useChanges.getState().snapshot?.changelists ?? []).some((l) => l.changes.length > 0);

async function unshallow() {
  const roots = useProject.getState().repos.filter((r) => r.shallow).map((r) => r.root);
  try {
    const r = await runTask(tr('Unshallowing repository…', '正在取消浅克隆…'), (taskId) => rpc('sync.fetch', { roots, unshallow: true, taskId }));
    if (r.errors.length) notify({ type: 'error', title: tr('Failed to unshallow repository', '取消浅克隆失败'), content: r.errors.map((e) => e.message).join('\n') });
    else notify({ content: tr('The repository was converted to a complete one', '仓库已转换为完整仓库') });
  } catch (e) {
    notifyError(tr('Failed to unshallow repository', '取消浅克隆失败'), e);
  }
}

/** 居中的快速列表；前九项可用数字键直接执行。 */
async function operationsPopup() {
  const ids = ['git.commit', 'git.rollback', '-', 'git.update', 'git.push', 'git.fetch', '-', 'git.branches', 'git.newBranch', 'git.stash', 'git.unstash', 'git.showLog', '-', 'git.createPatch', 'git.applyPatch', 'git.manageRemotes'];
  const id = await choose(tr('VCS Operations', 'VCS 操作'), ids);
  if (id) runActionLater(id);
}

export function showLog() {
  useLayout.setState({ activeGitTab: 'log' });
  activateToolWindow('git');
}

const defs: Def[] = [
  { id: 'git.commit', en: 'Commit…', zh: '提交…', icon: 'commit', shortcut: { mac: 'Mod+K', win: 'Ctrl+K' }, needs: 'openCommit', run: () => services.openCommit() },
  { id: 'git.push', en: 'Push…', zh: '推送…', icon: 'push', shortcut: { mac: 'Mod+Shift+K', win: 'Ctrl+Shift+K' }, needs: 'openPush', run: () => services.openPush() },
  { id: 'git.update', en: 'Update Project…', zh: '更新项目…', icon: 'update', shortcut: { mac: 'Mod+T', win: 'Ctrl+T' }, needs: 'updateProject', run: () => services.updateProject() },
  { id: 'git.pull', en: 'Pull…', zh: '拉取…', needs: 'openPull', run: () => services.openPull() },
  { id: 'git.fetch', en: 'Fetch', zh: '获取', icon: 'fetch', needs: 'fetch', run: () => services.fetch() },
  { id: 'git.unshallow', en: 'Unshallow Repository', zh: '取消浅克隆', visible: () => useProject.getState().repos.some((r) => r.shallow), run: unshallow },
  { id: 'git.merge', en: 'Merge…', zh: '合并…', icon: 'merge', needs: 'openMergeDialog', run: () => services.openMergeDialog() },
  { id: 'git.abortMerge', en: 'Abort Merge', zh: '中止合并', icon: 'abort', needs: 'abortOperation', visible: inState('merging'), run: withRepo('merging', (r) => services.abortOperation(r)) },
  { id: 'git.rebase', en: 'Rebase…', zh: '变基…', needs: 'openRebaseDialog', visible: () => !inState('rebasing')(), run: () => services.openRebaseDialog() },
  { id: 'git.continueRebase', en: 'Continue Rebase', zh: '继续变基', icon: 'resolveContinue', needs: 'continueRebase', visible: inState('rebasing'), run: withRepo('rebasing', (r) => services.continueRebase(r)) },
  { id: 'git.skipRebase', en: 'Skip Commit', zh: '跳过提交', icon: 'skipCommit', needs: 'skipOperation', visible: inState('rebasing'), run: withRepo('rebasing', (r) => services.skipOperation(r)) },
  { id: 'git.abortRebase', en: 'Abort Rebase', zh: '中止变基', icon: 'abort', needs: 'abortOperation', visible: inState('rebasing'), run: withRepo('rebasing', (r) => services.abortOperation(r)) },
  { id: 'git.resolveConflicts', en: 'Resolve Conflicts…', zh: '解决冲突…', icon: 'resolveContinue', needs: 'resolveConflicts', enabled: hasConflicts, run: () => services.resolveConflicts() },
  { id: 'git.branches', en: 'Branches…', zh: '分支…', icon: 'branch', shortcut: { win: 'Ctrl+Shift+Backquote' }, needs: 'openBranchesPopup', run: () => services.openBranchesPopup(document.querySelector<HTMLElement>('[data-branch-widget] button') ?? undefined) },
  { id: 'git.newBranch', en: 'New Branch…', zh: '新建分支…', icon: 'add', shortcut: { mac: 'Mod+Alt+N', win: 'Ctrl+Alt+N' }, needs: 'newBranchDialog', run: () => services.newBranchDialog(useProject.getState().repos.map((r) => r.root)) },
  { id: 'git.newTag', en: 'New Tag…', zh: '新建标签…', needs: 'newTagDialog', run: () => { const r = activeRepo(); return r && services.newTagDialog(r.root); } },
  { id: 'git.resetHead', en: 'Reset HEAD…', zh: '重置 HEAD…', icon: 'reset', needs: 'resetTo', enabled: () => !!activeRepo()?.head, run: () => { const r = activeRepo(); return r?.head && services.resetTo(r.root, r.head); } },
  { id: 'git.showLog', en: 'Show Git Log', zh: '显示 Git 日志', icon: 'twVcs', run: showLog },
  { id: 'git.createPatch', en: 'Create Patch from Local Changes…', zh: '从本地更改创建补丁…', icon: 'patch', needs: 'createPatch', enabled: hasChanges, run: () => services.createPatch({ kind: 'local', items: targetItems() }, 'changes.patch') },
  { id: 'git.applyPatch', en: 'Apply Patch…', zh: '应用补丁…', needs: 'applyPatch', run: () => services.applyPatch('file') },
  { id: 'git.applyPatchClipboard', en: 'Apply Patch from Clipboard…', zh: '应用剪贴板中的补丁…', needs: 'applyPatch', run: () => services.applyPatch('clipboard') },
  { id: 'git.shelve', en: 'Shelve Changes…', zh: '搁置更改…', icon: 'shelve', needs: 'shelve', enabled: hasChanges, run: () => services.shelve(targetItems()) },
  { id: 'git.showShelf', en: 'Show Shelf', zh: '显示搁置', enabled: () => hasSlot('shelfTab'), run: () => setCommitTab('shelf') },
  { id: 'git.stash', en: 'Stash Changes…', zh: '贮藏更改…', icon: 'stash', needs: 'openStashDialog', run: () => services.openStashDialog() },
  { id: 'git.unstash', en: 'Unstash Changes…', zh: '取消贮藏…', enabled: () => hasSlot('stashTab'), run: () => setCommitTab('stash') },
  { id: 'git.rollback', en: 'Rollback…', zh: '回滚…', icon: 'rollback', needs: 'rollback', enabled: hasChanges, run: () => services.rollback(targetItems()) },
  { id: 'git.manageRemotes', en: 'Manage Remotes…', zh: '管理远端…', needs: 'manageRemotes', run: () => services.manageRemotes(activeRepo()?.root) },
  { id: 'git.operations', en: 'VCS Operations Popup…', zh: 'VCS 操作弹窗…', shortcut: { mac: 'Ctrl+V', win: 'Alt+Backquote' }, run: operationsPopup },
  { id: 'git.abortRevert', en: 'Abort Revert', zh: '中止还原', icon: 'abort', needs: 'abortOperation', visible: inState('reverting'), run: withRepo('reverting', (r) => services.abortOperation(r)) },
  { id: 'git.continueCherryPick', en: 'Continue Cherry-Pick', zh: '继续拣选', icon: 'resolveContinue', needs: 'continueRebase', visible: inState('cherryPicking'), run: withRepo('cherryPicking', (r) => services.continueRebase(r)) },
  { id: 'git.abortCherryPick', en: 'Abort Cherry-Pick', zh: '中止拣选', icon: 'abort', needs: 'abortOperation', visible: inState('cherryPicking'), run: withRepo('cherryPicking', (r) => services.abortOperation(r)) },
];

/** 当前编辑器标签对应的文件；差异、文件标签的 props 里带有 file / ref。 */
export function currentFile(): FileId | null {
  const s = useLayout.getState();
  const p = s.editors.find((e) => e.id === s.activeEditor)?.props;
  const f = p?.ref ?? p?.file ?? p?.request?.files?.[p?.request?.index ?? 0] ?? p?.req?.ref;
  return f?.root && f?.path ? { root: f.root, path: f.path } : null;
}
const onFile = (fn: (f: FileId) => unknown) => () => {
  const f = currentFile();
  return f && fn(f);
};
const fileDefs: Def[] = [
  { id: 'file.showHistory', en: 'Show History', zh: '显示历史', icon: 'history', needs: 'openFileHistory', enabled: () => !!currentFile(), run: onFile((f) => services.openFileHistory(f)) },
  { id: 'file.annotate', en: 'Annotate with Git Blame', zh: '使用 Git Blame 注解', icon: 'annotate', needs: 'annotate', enabled: () => !!currentFile(), run: onFile((f) => services.annotate(f)) },
  { id: 'file.compareWithRevision', en: 'Compare with Revision…', zh: '与修订比较…', needs: 'compareWithRevision', enabled: () => !!currentFile(), run: onFile((f) => services.compareWithRevision(f)) },
  { id: 'file.compareWithBranch', en: 'Compare with Branch…', zh: '与分支比较…', needs: 'compareWithBranch', enabled: () => !!currentFile(), run: onFile((f) => services.compareWithBranch(f)) },
];

export function registerGitActions() {
  // 功能模块先于外壳登记了同名动作时以功能模块为准。
  registerActions(...[...defs, ...fileDefs].filter((d) => !getAction(d.id)).map(make));
}
