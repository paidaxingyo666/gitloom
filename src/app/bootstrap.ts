/** 启动流程：设置 → 主题 → 状态订阅 → 功能登记 → 打开项目。 */
import { isTauri, rpc } from '@/api/client';
import { installKeymap } from '@/actions/registry';
import { initConsole } from '@/features/console/store';
import { cancelInteractions, initInteractions } from '@/features/credentials/register';
import { loadFeatures } from '@/features';
import { initChanges } from '@/state/changes';
import { initLayout, useLayout } from '@/state/layout';
import { initProject } from '@/state/project';
import { flushUiState, getSettings, loadSettings } from '@/state/settings';
import { initTasks } from '@/state/tasks';
import { initTheme } from '@/theme/theme';
import { isModalOpen } from '@/ui';
import { registerAppActions } from './actions/app';
import { registerGitActions } from './actions/git';
import { initFolderDrop } from './dropFolder';
import { installDoubleShift } from './findAction';
import { installContextMenus } from './inputMenu';
import { initGitCheck } from './gitCheck';
import { initShortcuts } from './shortcuts';
import { initNativeMenu } from './nativeMenu';
import { setHome } from './paths';
import { LAST_PROJECT, confirmLeave, openProjectPath, reloadRecent } from './projects';
import { initRootWatch } from './rootWatch';
import { initTrustWatch } from './repoTrust';
import { provideShellServices } from './services';
import { ConsoleTab, LogTab } from './shell/ToolWindows';
import { trackToolWindows } from './toolWindows';
import { blockBrowserKeys, initWindow, refreshWindows, useAppWindows } from './window';

let running: Promise<void> | null = null;

/** 只执行一次；失败后再次调用会重试。 */
export function bootstrap(): Promise<void> {
  running ??= start().catch((e) => {
    running = null;
    throw e;
  });
  return running;
}

/** 关闭窗口前：询问，再写出尚未落盘的界面状态。 */
async function beforeClose(): Promise<boolean> {
  if (!(await confirmLeave('window'))) return false;
  await flushUiState().catch(() => {});
  await refreshWindows();
  if (useAppWindows.getState().windows.length <= 1) cancelInteractions();
  return true;
}

async function start() {
  await loadSettings();
  await loadFeatures();
  initTheme();
  // 编辑器与提交图按字形尺寸排版，先等内置字体就绪；加载异常时不阻塞启动。
  await Promise.race([Promise.all(['13px "Inter Variable"', '13px "JetBrains Mono Variable"'].map((f) => document.fonts.load(f))).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  if (isTauri) await import('@tauri-apps/api/path').then(async (p) => setHome(await p.homeDir())).catch(() => {});
  // 以下都是同步登记，不会失败；可能失败的步骤必须放在前面，否则重试会重复登记。
  initProject();
  initChanges();
  initLayout();
  initTasks();
  initConsole();
  initInteractions();
  provideShellServices();
  registerAppActions();
  registerGitActions();
  useLayout.setState((s) => ({
    gitTabs: [{ id: 'log', title: 'Log', component: LogTab, props: {}, closable: false }, { id: 'console', title: 'Console', component: ConsoleTab, props: {}, closable: false }, ...s.gitTabs.filter((t) => t.id !== 'log' && t.id !== 'console')],
    activeGitTab: s.activeGitTab ?? 'log',
  }));
  initShortcuts();
  installKeymap(isModalOpen);
  blockBrowserKeys();
  installDoubleShift();
  installContextMenus();
  trackToolWindows();
  initWindow(beforeClose);
  initFolderDrop();
  initRootWatch();
  initTrustWatch();
  initNativeMenu();
  void reloadRecent().catch(() => {});
  // 打开失败会自行提示并停在欢迎页，不算启动失败。
  await openInitialProject().catch(() => {});
  initGitCheck();
}

async function openInitialProject() {
  const q = new URLSearchParams(window.location.search);
  const path = q.get('project');
  if (path) return void (await openProjectPath(path, 'this'));
  const s = getSettings();
  const last = s.ui[LAST_PROJECT] as string | undefined;
  if (q.has('welcome') || !last || !s.appearance.reopenLastProject) return;
  // 目录可能已被删除；恢复是便利功能，此时安静地停在欢迎页。
  const recent = await rpc('app.recent', {}).catch(() => []);
  if (recent.some((r) => r.path === last && r.exists)) await openProjectPath(last, 'this');
}
