/** 从访达 / 资源管理器拖入：目录即打开，补丁文件则打开“应用补丁”。 */
import { create } from 'zustand';
import { isTauri } from '@/api/client';
import { isModalOpen } from '@/ui';
import { services } from '@/services';
import { useProject } from '@/state/project';
import { openProjectPath } from './projects';
import { guard } from './serviceUtil';
import { tr } from '@/i18n';

export const useFolderDrag = create<{ over: boolean }>(() => ({ over: false }));

/** 补丁只能应用到已打开的项目；没有项目时按普通文件处理。 */
export function openDropped(paths: string[]): void {
  if (!paths.length || isModalOpen()) return;
  const [path] = paths;
  if (paths.length === 1 && /\.(patch|diff)$/i.test(path) && useProject.getState().project) void guard(tr('Apply Patch', '应用补丁'), () => services.applyPatch('file', { path }));
  else void openProjectPath(path);
}

export function initFolderDrop() {
  // 浏览器默认会用拖入的文件替换整个页面。
  const isFile = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', (e) => isFile(e) && e.preventDefault());
  window.addEventListener('drop', (e) => isFile(e) && e.preventDefault());
  if (!isTauri) return;
  void import('@tauri-apps/api/webview').then(({ getCurrentWebview }) =>
    getCurrentWebview().onDragDropEvent(({ payload }) => {
      // 应用内的 HTML5 拖放不带文件路径。
      if (payload.type === 'enter') useFolderDrag.setState({ over: payload.paths.length > 0 && !isModalOpen() });
      else if (payload.type === 'leave') useFolderDrag.setState({ over: false });
      else if (payload.type === 'drop') {
        useFolderDrag.setState({ over: false });
        openDropped(payload.paths);
      }
    }),
  );
}
