/** 打开、关闭、初始化项目以及最近项目列表。 */
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { ProjectInfo, RecentProject } from '@/api/contract';
import { tr } from '@/i18n';
import { closeEditor, useLayout } from '@/state/layout';
import { type LeaveKind, canLeave } from '@/state/leave';
import { notify, notifyError } from '@/state/notifications';
import { closeProject, openProject, reloadRepos, useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { useTasks } from '@/state/tasks';
import { confirm, messageBox } from '@/ui';
import { services } from '@/services';
import { assignColors } from './projectIdentity';
import { displayPath, samePath } from './paths';
import { pickDirectory } from './pickers';
import { withTrust } from './repoTrust';
import { focusWindow, openWindow, refreshWindows, setWindowProject, useAppWindows } from './window';

/** 重启后要恢复的项目；用户主动关闭项目时清空。 */
export const LAST_PROJECT = 'shell.lastProject';

export const useRecent = create<{ items: RecentProject[]; loaded: boolean }>(() => ({ items: [], loaded: false }));

export async function reloadRecent() {
  const items = await rpc('app.recent', {});
  assignColors(items.map((i) => i.path));
  useRecent.setState({ items, loaded: true });
}

export async function removeRecent(paths: string[]) {
  useRecent.setState((s) => ({ items: s.items.filter((i) => !paths.includes(i.path)) }));
  for (const path of paths) await rpc('app.removeRecent', { path });
}

/** 正在打开的目录；用于显示进度并避免重复点击。 */
export const useOpening = create<{ path: string | null }>(() => ({ path: null }));

/** 依次关闭编辑器标签；有标签拒绝（未保存）时返回 false。 */
export async function closeAllEditors(keep?: string): Promise<boolean> {
  for (const e of [...useLayout.getState().editors]) if (e.id !== keep && !(await closeEditor(e.id))) return false;
  return true;
}

function resetTabs() {
  useLayout.setState((s) => {
    const gitTabs = s.gitTabs.filter((t) => !t.closable);
    return { gitTabs, activeGitTab: gitTabs[0]?.id ?? null, editors: [], activeEditor: null, maximized: null };
  });
}

/** 项目已在后端打开后的共同收尾。 */
async function entered(p: ProjectInfo) {
  assignColors([p.path]);
  setUiState(LAST_PROJECT, p.path);
  void setWindowProject(p);
  void reloadRecent();
  if (p.invalidRoots?.length) {
    notify({
      type: 'error',
      key: 'invalidRoots',
      title: tr('Invalid VCS root mapping', '无效的仓库根映射'),
      content: p.invalidRoots
        .map((r) => tr(`The directory ${displayPath(r)} is registered as a Git root, but no Git repositories were found there.`, `目录 ${displayPath(r)} 登记为 Git 根，但其中没有找到 Git 仓库。`))
        .join('\n'),
      actions: [{ text: tr('Configure…', '配置…'), run: () => services.openSettings('mappings') }],
    });
  }
  await askTrust(p);
}

/** git 因目录属主不同而拒绝访问时，经用户同意再加入 safe.directory。 */
export async function askTrust(p: ProjectInfo) {
  for (const root of p.dubiousRoots) {
    const ok = await confirm({
      title: tr('Untrusted Repository', '不受信任的仓库'),
      message: tr(
        `Git refuses to work in "${displayPath(root)}" because it is owned by a different user.\nTrusting it runs "git config --global --add safe.directory" for this directory. Only trust repositories you know: their configuration can run commands.`,
        `“${displayPath(root)}”的所有者与当前用户不同，Git 拒绝在其中工作。\n信任后会为该目录执行 “git config --global --add safe.directory”。仓库配置可以执行命令，请只信任你了解的仓库。`,
      ),
      type: 'warning',
      okText: tr('Trust Repository', '信任仓库'),
    });
    if (!ok) continue;
    try {
      const project = await rpc('project.trustDirectory', { project: p.id, root });
      if (useProject.getState().project?.id === p.id) {
        useProject.setState({ project });
        await reloadRepos();
      }
    } catch (e) {
      notifyError(tr('Failed to Trust Repository', '无法信任仓库'), e);
    }
  }
}

/** 离开项目或关闭窗口前依次询问：运行中的任务、各功能登记的检查、未保存的标签。返回 false 表示留下。 */
export async function confirmLeave(kind: LeaveKind): Promise<boolean> {
  const running = useTasks.getState().tasks.filter((t) => !t.canceling);
  if (running.length) {
    const ok = await confirm({
      title: tr('Background Tasks Are Running', '后台任务正在运行'),
      message: `${running.map((t) => t.title).join('\n')}\n\n${
        kind === 'window'
          ? tr('Close the window anyway? Running tasks continue until they finish or the application exits.', '仍要关闭窗口吗？任务会继续运行，直到完成或应用退出。')
          : tr('Leave the project anyway? Running tasks continue until they finish.', '仍要离开项目吗？任务会继续运行，直到完成。')
      }`,
      type: 'warning',
      okText: kind === 'window' ? tr('Close', '关闭') : tr('Leave', '离开'),
    });
    if (!ok) return false;
  }
  return (await canLeave(kind)) && closeAllEditors();
}

/** 离开当前项目；用户可拒绝。 */
async function leave(): Promise<boolean> {
  if (!useProject.getState().project) return true;
  if (!(await confirmLeave('project'))) return false;
  resetTabs();
  await closeProject();
  return true;
}

async function openHere(path: string): Promise<boolean> {
  if (useOpening.getState().path) return false;
  useOpening.setState({ path });
  const previous = useProject.getState().project?.path;
  try {
    if (!(await leave())) return false;
    try {
      await entered(await withTrust(() => openProject(path)));
      return true;
    } catch (e) {
      // 可能是打开之后的步骤失败，后端已打开的项目不能遗留。
      await closeProject().catch(() => {});
      const err = toRpcError(e);
      if (err.code === 'noRepository') {
        const init = await confirm({
          title: tr('Create Git Repository', '创建 Git 仓库'),
          message: tr(`The directory "${displayPath(path)}" is not under Git.\nDo you want to create a Git repository there?`, `目录“${displayPath(path)}”不在 Git 管理之下。\n要在其中创建 Git 仓库吗？`),
          okText: tr('Create', '创建'),
        });
        if (init) return await initAt(path);
      } else if (err.code === 'bareRepository') {
        await messageBox({
          title: tr('Bare Repository', '裸仓库'),
          message: tr(`"${displayPath(path)}" is a bare repository without a working tree, which is not supported.\nClone it and open the clone instead.`, `“${displayPath(path)}”是没有工作区的裸仓库，无法打开。\n请克隆它，然后打开克隆出的仓库。`),
          type: 'error',
        });
      } else notifyError(tr('Cannot Open Project', '无法打开项目'), e);
      // 不信任的项目不必在下次启动时再问一遍。
      if (err.canceled && getSettings().ui[LAST_PROJECT] === path) setUiState(LAST_PROJECT, undefined);
      // 打开失败时回到原来的项目，避免用户莫名停在欢迎页。
      if (previous) await openProject(previous).then(entered);
      else await setWindowProject(null);
      return false;
    }
  } catch (e) {
    notifyError(tr('Cannot Open Project', '无法打开项目'), e);
    return false;
  } finally {
    useOpening.setState({ path: null });
  }
}

/** 初始化并直接采用返回的项目：project.init 已经替我们打开过一次。 */
async function initAt(path: string): Promise<boolean> {
  try {
    const project = await withTrust(() => rpc('project.init', { path }));
    useProject.setState({ project, repos: [], activeRoot: project.roots[0] ?? null, ready: false });
    await reloadRepos();
    await entered(project);
    return true;
  } catch (e) {
    notifyError(tr('Git Init Failed', 'Git 初始化失败'), e);
    return false;
  }
}

/**
 * 打开目录。where 省略时：没有项目则在本窗口打开，否则询问（可记住）。
 * 已在其他窗口打开的项目直接切换过去。
 */
export async function openProjectPath(path: string, where?: 'this' | 'new'): Promise<boolean> {
  const cur = useProject.getState().project;
  if (cur && samePath(cur.path, path)) return true;
  await refreshWindows();
  const other = useAppWindows.getState().windows.find((w) => !w.current && w.path && samePath(w.path, path));
  if (other) {
    await focusWindow(other.label);
    return true;
  }
  if (!where && cur) {
    const r = await confirm({
      title: tr('Open Project', '打开项目'),
      message: tr('Where would you like to open the project?', '要在哪里打开该项目？'),
      okText: tr('This Window', '当前窗口'),
      extra: tr('New Window', '新窗口'),
      doNotAsk: { key: 'openProject' },
    });
    if (!r) return false;
    where = r === 'extra' ? 'new' : 'this';
  }
  if (where === 'new') {
    await openWindow(path);
    return true;
  }
  return openHere(path);
}

/** 关闭项目并回到欢迎页。 */
export async function closeCurrentProject() {
  if (!(await leave())) return;
  setUiState(LAST_PROJECT, undefined);
  await setWindowProject(null);
  await reloadRecent();
}

export async function openProjectDialog() {
  const path = await pickDirectory({ title: tr('Open Git Repository', '打开 Git 仓库') });
  if (path) await openProjectPath(path);
}

/** “Create Git Repository…”：选择目录后初始化；目录已在 Git 下时先确认。 */
export async function initRepository() {
  const path = await pickDirectory({
    title: tr('Create Git Repository', '创建 Git 仓库'),
    message: tr('Select directory where the new Git repository will be created.', '选择要创建新 Git 仓库的目录。'),
  });
  if (!path) return;
  const cur = useProject.getState().project;
  const under = cur?.roots.some((r) => samePath(r, path) || path.replace(/\\/g, '/').startsWith(`${r.replace(/\\/g, '/')}/`));
  if (under) {
    const ok = await confirm({
      title: tr('Git Init', 'Git 初始化'),
      message: tr(`The selected directory ${displayPath(path)} is already under Git.\nAre you sure that you want to create a new VCS root?`, `所选目录 ${displayPath(path)} 已在 Git 管理之下。\n确定要创建新的仓库根吗？`),
      type: 'warning',
      okText: tr('Yes', '是'),
      cancelText: tr('No', '否'),
    });
    if (!ok) return;
  }
  // 在当前项目内部创建：只需重新扫描根，不离开当前项目。
  if (cur && (under || samePath(cur.path, path) || path.replace(/\\/g, '/').startsWith(`${cur.path.replace(/\\/g, '/')}/`))) {
    try {
      const p = await withTrust(() => rpc('project.init', { path }));
      // init 额外打开了一个项目，这里不需要它。
      await rpc('project.close', { project: p.id });
      const now = await rpc('project.rescan', { project: cur.id });
      // 手动映射不会自动包含新仓库，而用户刚刚明确创建了它。
      if (now.manualRoots) await rpc('project.setRoots', { project: cur.id, roots: [...new Set([...now.roots, ...now.dubiousRoots, ...p.roots])] });
    } catch (e) {
      notifyError(tr('Git Init Failed', 'Git 初始化失败'), e);
    }
    return;
  }
  if (!(await leave())) return;
  if (!(await initAt(path))) await setWindowProject(null);
}
