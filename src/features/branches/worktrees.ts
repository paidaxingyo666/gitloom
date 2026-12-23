/** 工作树：可用性、标签页的显示规则、打开与删除。 */
import { isTauri, rpc, toRpcError } from '@/api/client';
import type { Root, Worktree } from '@/api/contract';
import { displayPath, samePath, splitPath } from '@/app/paths';
import { openWindow, refreshWindows, useAppWindows } from '@/app/window';
import { tr } from '@/i18n';
import { closeGitTab, openGitTab, useLayout } from '@/state/layout';
import { notify, notifyError } from '@/state/notifications';
import { reloadRepos, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { WorktreesTab } from './WorktreesTab';

const TAB = 'worktrees';
const stateKey = () => `branches.worktreesTab.${useProject.getState().project?.path ?? ''}`;

export const worktreeName = (w: Pick<Worktree, 'path'>) => splitPath(w.path).name;

const showTab = (activate: boolean) => {
  const { activeGitTab } = useLayout.getState();
  const tab = { id: TAB, title: tr('Worktrees', '工作树'), component: WorktreesTab, props: {}, closable: true };
  if (activate) openGitTab(tab);
  // 自动出现的标签不抢占当前标签，也不弹出被隐藏的工具窗口。
  else useLayout.setState((s) => ({ gitTabs: s.gitTabs.some((t) => t.id === TAB) ? s.gitTabs : [...s.gitTabs, tab], activeGitTab }));
};

export function openWorktreesTab() {
  setUiState(stateKey(), 'shown');
  showTab(true);
}

/** 手动打开过则显示，手动关闭过则不显示，否则工作树多于一个时显示。 */
export function trackWorktreesTab() {
  let project: string | null = null;
  const sync = () => {
    const s = useProject.getState();
    if (!s.ready || !s.project || !useLayout.getState().gitTabs.length) return;
    const first = project !== s.project.id;
    project = s.project.id;
    const open = useLayout.getState().gitTabs.some((t) => t.id === TAB);
    const saved = getSettings().ui[stateKey()] as 'shown' | 'closed' | undefined;
    const many = s.repos.length === 1 && s.repos[0].worktrees.length > 1;
    if (!open && (saved === 'shown' ? first : saved !== 'closed' && many)) showTab(false);
    else if (open && first && saved !== 'shown' && !many) closeGitTab(TAB);
  };
  useProject.subscribe(sync);
  useLayout.subscribe((s, old) => {
    if (s.gitTabs === old.gitTabs) return;
    const had = old.gitTabs.some((t) => t.id === TAB);
    const has = s.gitTabs.some((t) => t.id === TAB);
    // 标签由用户关闭；切换项目时整批清空的不算。
    if (had && !has && s.gitTabs.length && useProject.getState().project?.id === project && useProject.getState().ready) setUiState(stateKey(), 'closed');
    else if (!had && !has && s.gitTabs.length) sync();
  });
}

/** 正在其他窗口中打开的工作树。 */
export const windowOf = (path: string) => useAppWindows.getState().windows.find((w) => !w.current && w.path && samePath(w.path, path));

export const openWorktree = (path: string) =>
  openWindow(path).catch((e) => void notifyError(tr('Could not open worktree', '无法打开工作树'), e));

async function closeWindowOf(path: string): Promise<boolean> {
  const w = windowOf(path);
  if (!w || !isTauri) return !w;
  const { Window } = await import('@tauri-apps/api/window');
  await (await Window.getByLabel(w.label))?.close();
  // 对方窗口可能弹出未保存提示，等它真正关闭。
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 200));
    await refreshWindows();
    if (!windowOf(path)) return true;
  }
  return false;
}

export async function deleteWorktrees(root: Root, items: Worktree[]): Promise<void> {
  const one = items.length === 1;
  const ok = await confirm({
    title: one ? tr('Delete Worktree', '删除工作树') : tr('Delete Worktrees', '删除工作树'),
    message: one ? tr(`Delete worktree at \`${displayPath(items[0].path)}\`?`, `删除位于“${displayPath(items[0].path)}”的工作树？`) : tr(`Are you sure you want to delete ${items.length} selected worktrees?`, `确定要删除所选的 ${items.length} 个工作树吗？`),
    okText: one ? tr('Delete Worktree', '删除工作树') : tr('Delete Worktrees', '删除工作树'),
    danger: true,
  });
  if (!ok) return;
  for (const w of items) {
    const path = displayPath(w.path);
    const title = tr('Worktree deletion failed', '删除工作树失败');
    try {
      const opened = windowOf(w.path);
      if (opened) {
        const close = await confirm({
          title: tr('Delete Worktree', '删除工作树'),
          message: tr(`Worktree ${path} is currently opened in ${opened.name ?? 'another window'}.\nDo you want to close it first?`, `工作树 ${path} 正在${opened.name ? `“${opened.name}”` : '其他窗口'}中打开。\n要先关闭它吗？`),
          okText: tr('Close and Delete', '关闭并删除'),
          cancelText: tr('Do Not Delete', '不删除'),
        });
        if (!close || !(await closeWindowOf(w.path))) continue;
      }
      const remove = (force: boolean) => runTask(tr(`Deleting worktree ${path}…`, `正在删除工作树 ${path}…`), () => rpc('worktree.remove', { root, path: w.path, force }), { cancellable: false });
      try {
        await remove(false);
      } catch (e) {
        if (toRpcError(e).code !== 'worktreeDirty') throw e;
        const force = await confirm({
          type: 'warning',
          title: tr('Delete Worktree', '删除工作树'),
          message: tr(`Worktree \`${path}\` contains modified or untracked files. They will be lost.`, `工作树“${path}”中有已修改或未跟踪的文件，删除后将丢失。`),
          okText: tr('Delete Anyway', '仍然删除'),
          danger: true,
        });
        if (!force) continue;
        await remove(true);
      }
      notify({ content: tr(`Successfully deleted worktree \`${path}\``, `已成功删除工作树“${path}”`) });
    } catch (e) {
      notifyError(title, e);
    }
  }
  await reloadRepos().catch((e) => void notifyError(tr('Could not refresh repositories', '无法刷新仓库信息'), e));
}
