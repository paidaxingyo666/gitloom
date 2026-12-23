import { tr } from '@/i18n';
import { Icon, tip } from '@/ui';
import { closeWindow, minimizeWindow, toggleMaximizeWindow, useWindowState } from '../window';

/** Windows 自绘的最小化 / 最大化 / 关闭。不进入 Tab 顺序，与系统标题栏一致。 */
export function WindowControls() {
  const maximized = useWindowState((s) => s.maximized);
  const focused = useWindowState((s) => s.focused);
  const icon = (n: string) => (focused ? n : `${n}Inactive`);
  const max = maximized ? tr('Restore', '还原') : tr('Maximize', '最大化');
  return (
    <div className="winctl">
      <button type="button" tabIndex={-1} aria-label={tr('Minimize', '最小化')} {...tip(tr('Minimize', '最小化'))} onClick={() => void minimizeWindow()}><Icon name={icon('winMinimize')} /></button>
      <button type="button" tabIndex={-1} data-window-maximize aria-label={max} {...tip(max)} onClick={() => void toggleMaximizeWindow()}><Icon name={icon(maximized ? 'winRestore' : 'winMaximize')} /></button>
      <button type="button" tabIndex={-1} className="winctl-close" aria-label={tr('Close', '关闭')} {...tip(tr('Close', '关闭'))} onClick={() => void closeWindow()}>
        <Icon name={icon('winClose')} className="winctl-close-normal" />
        <Icon name="winCloseActive" className="winctl-close-hover" />
      </button>
    </div>
  );
}
