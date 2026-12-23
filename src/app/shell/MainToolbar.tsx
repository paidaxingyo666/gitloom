import { useRef } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import { useActiveRepo, useProject } from '@/state/project';
import { Icon, IconButton, Toolbar, cx, tip, useActionViews } from '@/ui';
import { runAction } from '@/actions/registry';
import { isTauri } from '@/api/client';
import { operationText } from '../repoOps';
import { hasService } from '../serviceUtil';
import { useSlot } from '../slots';
import { showSystemMenu, toggleMaximizeWindow, useWindowState } from '../window';
import { useMenuMode } from '../menu';
import { askTrust } from '../projects';
import { MainMenuButton } from './MainMenuButton';
import { ProjectWidget } from './ProjectWidget';
import { WindowControls } from './WindowControls';

const INTERACTIVE = 'button, input, a, select, textarea, [role=button], [role=menubar], [data-no-drag]';

/** 主工具栏兼标题栏：空白处拖动窗口，双击最大化（macOS 遵循系统设置），Windows 右键出系统菜单。 */
export function TitleBar({ children, className, controls = true }: { children?: ReactNode; className?: string; controls?: boolean }) {
  const fullscreen = useWindowState((s) => s.fullscreen);
  const down = (e: MouseEvent) => {
    if (e.button !== 0 || !isTauri || (e.target as Element).closest(INTERACTIVE)) return;
    // 双击的第二下不能启动拖动，否则收不到 dblclick。Chromium 的 pointerdown 不带点击次数，只能用 mousedown。
    if (e.detail === 2) return void toggleMaximizeWindow();
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().startDragging());
  };
  const menu = (e: MouseEvent) => {
    if ((e.target as Element).closest(INTERACTIVE)) return;
    e.preventDefault();
    void showSystemMenu(e.clientX, e.clientY);
  };
  return (
    <header className={cx('titlebar', className, isMac && !fullscreen && 'titlebar-mac')} onMouseDown={down} onContextMenu={menu}>
      {children}
      {!isMac && controls && <WindowControls />}
    </header>
  );
}

export function MainToolbar() {
  const Branch = useSlot('branchWidget') ?? BranchFallback;
  const Operation = useSlot('operationWidget') ?? OperationButtons;
  const dirty = useProject((s) => s.project?.roots.length ?? 0) > 0;
  const separate = useMenuMode() === 'separate' && !isMac;
  const toolbar = (
    <TitleBar controls={!separate}>
      {!isMac && !separate && <MainMenuButton />}
      <ProjectWidget />
      <div className="titlebar-branch" data-branch-widget>{dirty ? <Branch /> : <NoRepository />}</div>
      <Operation />
      <Toolbar size="large" noOverflow label={tr('Git', 'Git')} items={[{ action: 'git.fetch', icon: 'fetch_20' }, { action: 'git.update', icon: 'update_20' }, { action: 'git.commit', icon: 'twCommit_20' }, { action: 'git.push', icon: 'push_20' }]} className="titlebar-git" />
      <span className="titlebar-space" />
      <Toolbar size="large" noOverflow label={tr('Main Toolbar', '主工具栏')} items={[{ action: 'app.findAction', icon: 'search_20' }, { action: 'app.settings', icon: 'settings_20' }]} />
    </TitleBar>
  );
  if (!separate) return toolbar;
  return (
    <>
      <TitleBar className="titlebar-menu"><MainMenuButton /><span className="titlebar-space" /></TitleBar>
      {toolbar}
    </>
  );
}

function NoRepository() {
  // 上次拒绝信任后仍可在此重新决定。
  const untrusted = useProject((s) => (s.project?.dubiousRoots.length ? s.project : null));
  return (
    <button type="button" className="widget" onClick={() => (untrusted ? void askTrust(untrusted) : runAction('project.init'))} {...tip(tr('Configure a version control for the project', '为项目配置版本控制'))}>
      {tr('Version Control', '版本控制')}
    </button>
  );
}

/** 分支功能未接入时的替代控件：显示当前分支或进行中的操作。 */
function BranchFallback() {
  const ref = useRef<HTMLButtonElement>(null);
  const repo = useActiveRepo();
  const special = repo && operationText(repo);
  const text = repo ? (repo.state === 'detached' ? (repo.head?.slice(0, 8) ?? '') : (special ?? repo.branch ?? '')) : 'Git';
  return (
    <button ref={ref} type="button" className="widget" aria-haspopup="menu" disabled={!hasService('openBranchesPopup')} onClick={() => services.openBranchesPopup(ref.current!)} {...tip(special ?? text)}>
      <Icon name={special ? 'statusWarning' : 'branch'} />
      <span className="ellipsis">{text}</span>
      <Icon name="chevronDown" />
    </button>
  );
}

const OPERATIONS = [
  ['git.resolveConflicts', 'ok'], ['git.continueRebase', 'ok'], ['git.abortRebase', 'bad'], ['git.abortMerge', 'bad'],
  ['git.continueCherryPick', 'ok'], ['git.abortCherryPick', 'bad'], ['git.abortRevert', 'bad'],
] as const;

/** 合并、变基等进行中时紧跟分支控件的彩色图标按钮。 */
function OperationButtons() {
  const views = useActionViews(OPERATIONS.map(([id]) => id));
  const rebasing = useProject((s) => s.repos.some((r) => r.state === 'rebasing'));
  const shown = OPERATIONS.filter(([id], i) => {
    const v = views[i];
    return v?.visible && v.enabled && !(id === 'git.resolveConflicts' && rebasing);
  });
  if (!shown.length) return null;
  return (
    <div className="ops" role="toolbar" aria-label={tr('Operation in progress', '进行中的操作')}>
      {shown.map(([id, kind]) => {
        const v = views.find((x) => x?.id === id)!;
        return <IconButton key={id} size="large" className={cx('op', `op-${kind}`)} icon={v.icon!} text={v.text} onClick={() => runAction(id)} />;
      })}
    </div>
  );
}
