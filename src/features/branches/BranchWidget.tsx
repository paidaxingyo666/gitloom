/** 主工具栏的分支控件与分支弹窗的开关。 */
import { useRef } from 'react';
import { create } from 'zustand';
import { useIncoming } from '@/features/sync/incoming';
import { tr } from '@/i18n';
import { useActiveRepo, useProject } from '@/state/project';
import { Icon, openOverlay, tip } from '@/ui';
import { BranchesPanel } from './BranchesPopup';
import './branches.css';
import { inOutOf, inOutText } from './InOut';
import { branchOf, widgetText } from './refs';

const usePopup = create<{ close: (() => void) | null }>(() => ({ close: null }));

/** 再次调用则关闭。 */
export function openBranchesPopup(anchor?: HTMLElement) {
  const { close } = usePopup.getState();
  if (close) return close();
  if (!useProject.getState().repos.length) return;
  const at = anchor ?? document.querySelector<HTMLElement>('[data-branch-widget] button');
  const group = {};
  const closeOverlay = openOverlay(() => <BranchesPanel anchor={at} group={group} onCloseAll={shut} />);
  function shut() {
    if (usePopup.getState().close !== shut) return;
    usePopup.setState({ close: null });
    closeOverlay();
  }
  usePopup.setState({ close: shut });
}

export function BranchWidget() {
  const ref = useRef<HTMLButtonElement>(null);
  const repo = useActiveRepo();
  const multi = useProject((s) => s.repos.length > 1);
  const open = usePopup((s) => !!s.close);
  const incoming = useIncoming();
  if (!repo)
    return (
      <button type="button" className="widget" disabled>
        <Icon name="branch" />
        <span>Git</span>
      </button>
    );
  const w = widgetText(repo, multi);
  const io = inOutOf(incoming, [repo], branchOf(repo) ?? '');
  const lines = [w.tooltip, ...inOutText(io, multi)];
  return (
    <button
      ref={ref}
      type="button"
      className="widget"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={tr(`Git branch: ${w.text}`, `Git 分支：${w.text}`)}
      onClick={() => openBranchesPopup(ref.current!)}
      {...tip(open ? undefined : <span className="br-prewrap">{lines.join('\n')}</span>)}
    >
      <Icon name={w.icon} />
      <span className="ellipsis">{w.text}</span>
      {io.incoming !== undefined && <Icon name="incomingUpdate" />}
      {io.outgoing !== undefined && <Icon name="outgoingPush" />}
      <Icon name="chevronDown" />
    </button>
  );
}
