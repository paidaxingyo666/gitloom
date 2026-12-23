/** 窗口操作：桌面端走 Tauri，浏览器开发模式给出等价或空实现。 */
import { create } from 'zustand';
import { isTauri } from '@/api/client';
import type { ProjectInfo } from '@/api/contract';
import { isMac, isWindows } from '@/platform';

export interface WindowState {
  focused: boolean;
  maximized: boolean;
  fullscreen: boolean;
}

export const useWindowState = create<WindowState>(() => ({ focused: typeof document === 'undefined' || document.hasFocus(), maximized: false, fullscreen: false }));

export interface AppWindow {
  label: string;
  path: string | null;
  name: string | null;
  current: boolean;
}

/** 本机打开的全部窗口；浏览器模式只有自己。 */
export const useAppWindows = create<{ windows: AppWindow[] }>(() => ({ windows: [] }));

const win = async () => (await import('@tauri-apps/api/window')).getCurrentWindow();
const invoke = async <T>(cmd: string, args?: Record<string, unknown>) => (await import('@tauri-apps/api/core')).invoke<T>(cmd, args);

const update = (p: Partial<WindowState>) => {
  const s = useWindowState.getState();
  if (Object.entries(p).some(([k, v]) => s[k as keyof WindowState] !== v)) useWindowState.setState(p);
};

async function measure() {
  const w = await win();
  const [maximized, fullscreen] = await Promise.all([w.isMaximized(), w.isFullscreen()]);
  update({ maximized, fullscreen });
}

/**
 * 关闭请求的处理。确认期间再次请求关闭（连按 ⌘Q）只会叠出相同的对话框，因此忽略。
 * 拒绝、出错之后可以重新请求。
 */
export function closeHandler(beforeClose: () => Promise<boolean>, close: () => Promise<unknown>, cancel: () => Promise<unknown>) {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      if (await beforeClose()) await close();
      else await cancel();
    } finally {
      busy = false;
    }
  };
}

/** 会离开页面或弹出浏览器自带界面的快捷键：刷新、打印、查找、缩放、前进后退等。 */
export function isBrowserKey(e: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'metaKey'>): boolean {
  if (e.metaKey) return false;
  if (/^F(3|5|7)$/.test(e.code)) return true;
  if (e.altKey) return !e.ctrlKey && /^Arrow(Left|Right)$/.test(e.code);
  return e.ctrlKey && /^(Key[FGJOPRSU]|Digit0|Numpad(0|Add|Subtract)|Minus|Equal)$/.test(e.code);
}

/**
 * Windows：外壳关闭浏览器快捷键的设置可能要到下一次导航才生效，这里兜底，避免 F5 刷新丢掉未保存的编辑。
 * 只取消默认行为，应用自己的快捷键不受影响。
 */
export function blockBrowserKeys() {
  if (isTauri && isWindows) window.addEventListener('keydown', (e) => isBrowserKey(e) && e.preventDefault());
}

export function initWindow(beforeClose: () => Promise<boolean>) {
  window.addEventListener('focus', () => update({ focused: true }));
  window.addEventListener('blur', () => update({ focused: false }));
  if (!isTauri) {
    document.addEventListener('fullscreenchange', () => update({ fullscreen: !!document.fullscreenElement }));
    return;
  }
  void measure();
  let timer: ReturnType<typeof setTimeout>;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void measure(), 60);
  });
  void win().then((w) => {
    const request = closeHandler(beforeClose, () => w.destroy(), () => invoke('cancel_quit'));
    return w.onCloseRequested((e) => {
      e.preventDefault();
      return request();
    });
  });
  void import('@tauri-apps/api/event').then(({ listen }) => listen('windows-changed', () => void refreshWindows()));
  void refreshWindows();
}

export async function refreshWindows() {
  if (isTauri) useAppWindows.setState({ windows: await invoke<AppWindow[]>('list_windows') });
}

/** 告诉外壳本窗口打开了哪个项目：窗口列表、标题以及窗口销毁时的清理都依赖它。 */
export async function setWindowProject(p: ProjectInfo | null) {
  document.title = p ? p.name : 'GitLoom';
  if (!isTauri) return;
  await invoke('set_window_project', { project: p && { id: p.id, path: p.path, name: p.name } });
  await (await win()).setTitle(document.title);
}

export const minimizeWindow = async () => isTauri && (await win()).minimize();
export const toggleMaximizeWindow = async () => isTauri && (await win()).toggleMaximize();
export const closeWindow = async () => (isTauri ? (await win()).close() : window.close());

export async function toggleFullscreen() {
  if (!isTauri) {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
    return;
  }
  const w = await win();
  await w.setFullscreen(!(await w.isFullscreen()));
  await measure();
}

/** 新窗口；path 为空则显示欢迎页。已有窗口打开该项目时改为激活它。 */
export async function openWindow(path?: string) {
  if (isTauri) return void (await invoke('open_window', { path: path ?? null }));
  const u = new URL(window.location.href);
  if (path) u.searchParams.set('project', path);
  else {
    u.searchParams.delete('project');
    u.searchParams.set('welcome', '1');
  }
  window.open(u, '_blank');
}

export const focusWindow = async (label: string) => isTauri && invoke('focus_window', { label });

/** 按列表顺序切换到下一个 / 上一个窗口。 */
export async function cycleWindow(step: 1 | -1) {
  await refreshWindows();
  const { windows } = useAppWindows.getState();
  const i = windows.findIndex((w) => w.current);
  const next = windows[(i + step + windows.length) % windows.length];
  if (next && !next.current) await focusWindow(next.label);
}

/** 退出应用：逐个关闭窗口，任何一个窗口拒绝都会中止。 */
export const quitApp = async () => (isTauri ? invoke('quit_app') : window.close());

/** 标题栏空白处右键：Windows 惯例的系统菜单由系统绘制。 */
export const showSystemMenu = async (x: number, y: number) => isTauri && !isMac && invoke('show_system_menu', { x, y });
