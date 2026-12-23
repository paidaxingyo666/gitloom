import { useEffect } from 'react';
import type { CSSProperties } from 'react';
import { tr } from '@/i18n';
import { closeGitTab, useLayout } from '@/state/layout';
import { useSettings } from '@/state/settings';
import { EmptyState } from '@/ui';
import type { TabItem } from '@/ui';
import { registerDropTarget } from '@/ui/tree/dnd';
import { acceptsChanges, dropChanges } from '@/features/shelf/dnd';
import { useCommitTabs, useSlot } from '../slots';
import type { SlotName } from '../slots';
import { ErrorBoundary } from '../ErrorBoundary';
import { ToolWindow } from './ToolWindow';

interface Props {
  shown: boolean;
  style: CSSProperties;
}

export function SlotView({ name }: { name: SlotName }) {
  const C = useSlot(name);
  if (!C) return <EmptyState style={{ height: '100%' }} lines={[tr('Nothing to show', '没有可显示的内容')]} />;
  return <ErrorBoundary compact><C /></ErrorBoundary>;
}

export function CommitToolWindow(p: Props) {
  const active = useLayout((s) => s.commitTab);
  const shelf = !!useSlot('shelfTab');
  const stash = !!useSlot('stashTab');
  const visible = useCommitTabs();
  const combined = useSettings((s) => s.git.combinedStashesAndShelves);
  const tabs: TabItem[] = [{ id: 'changes', title: tr('Commit', '提交') }];
  if (shelf && visible.shelf && !combined) tabs.push({ id: 'shelf', title: tr('Shelf', '搁置') });
  const shelfTab = combined ? 'stash' : 'shelf';
  const droppable = tabs.length > 1 || (stash && visible.stash);
  // 更改可以直接拖到“搁置”标签的标题上，不必先切换过去。
  useEffect(() => {
    const el = droppable && document.querySelector<HTMLElement>(`[data-tool-window="commit"] [data-tab="${shelfTab}"]`);
    if (!el) return;
    const leave = () => el.removeAttribute('data-drop-over');
    const off = registerDropTarget(el, {
      over: (p) => {
        el.toggleAttribute('data-drop-over', acceptsChanges(p));
        return acceptsChanges(p);
      },
      leave,
      drop: (p) => (leave(), dropChanges(p)),
    });
    return () => (leave(), off());
  }, [droppable, shelfTab]);
  if (stash && visible.stash) tabs.push({ id: 'stash', title: combined ? tr('Stashes and Shelves', '贮藏与搁置') : tr('Stash', '贮藏') });
  return (
    <ToolWindow
      id="commit"
      title={tr('Commit', '提交')}
      {...p}
      tabs={tabs.length > 1 ? tabs : undefined}
      activeTab={active}
      onSelectTab={(t) => useLayout.setState({ commitTab: t as typeof active })}
      render={(t) => <SlotView name={t === 'shelf' ? 'shelfTab' : t === 'stash' ? 'stashTab' : 'commitToolWindow'} />}
    />
  );
}

export const FilesToolWindow = (p: Props) => <ToolWindow id="files" title={tr('Files', '文件')} {...p} render={() => <SlotView name="filesToolWindow" />} />;
export const NotificationsToolWindow = (p: Props) => <ToolWindow id="notifications" title={tr('Notifications', '通知')} {...p} render={() => <SlotView name="notificationsToolWindow" />} />;

export function LogTab() {
  return <SlotView name="logTab" />;
}
export function ConsoleTab() {
  return <SlotView name="consoleTab" />;
}
/** 固定标签的初始标题随语言变化；日志功能会把主标签的标题改为带过滤条件的形式。 */
const tabTitle = (t: { id: string; title: string }) => (t.id === 'log' && t.title === 'Log' ? tr('Log', '日志') : t.id === 'console' ? tr('Console', '控制台') : t.title);

export function GitToolWindow(p: Props) {
  const tabs = useLayout((s) => s.gitTabs);
  const active = useLayout((s) => s.activeGitTab);
  return (
    <ToolWindow
      id="git"
      title="Git"
      showTitle
      {...p}
      tabs={tabs.map((t) => ({ id: t.id, title: tabTitle(t), tooltip: tabTitle(t), closable: t.closable }))}
      activeTab={active}
      onSelectTab={(t) => useLayout.setState({ activeGitTab: t })}
      onCloseTab={closeGitTab}
      render={(id) => {
        const t = tabs.find((x) => x.id === id);
        return t ? <ErrorBoundary compact><t.component {...t.props} /></ErrorBoundary> : null;
      }}
    />
  );
}
