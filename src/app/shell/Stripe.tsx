import { tr } from '@/i18n';
import { runAction } from '@/actions/registry';
import { useLayout } from '@/state/layout';
import type { ToolWindowId } from '@/state/layout';
import { useNotifications } from '@/state/notifications';
import { setUiState, useUiState } from '@/state/settings';
import { Icon, cx, openContextMenu, tip, useActionView } from '@/ui';
import { useSlot } from '../slots';
import { hideToolWindow, useActiveToolWindow } from '../toolWindows';

const NAMES = 'shell.stripeNames';

function StripeButton({ id, icon, dot }: { id: ToolWindowId; icon: string; dot?: boolean }) {
  const visible = useLayout((s) => s.visible[id]);
  const active = useActiveToolWindow((s) => s.active === id) && visible;
  const [names] = useUiState(NAMES, false);
  const view = useActionView(`toolWindow.${id}`);
  const text = view?.text ?? id;
  return (
    <button
      type="button"
      className={cx('stripe-btn', visible && 'visible', active && 'active')}
      aria-pressed={visible}
      aria-label={text}
      tabIndex={-1}
      // 保持焦点在工具窗口内，切换逻辑据此判断“已激活则隐藏”。
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => (active ? hideToolWindow(id) : runAction(`toolWindow.${id}`))}
      {...tip(text, { shortcut: view?.shortcut, placement: id === 'notifications' ? 'left-start' : 'right-start' })}
    >
      <span className="stripe-icon"><Icon name={icon} />{dot && <span className="stripe-dot" />}</span>
      {names && <span className="stripe-name">{text}</span>}
    </button>
  );
}

export function Stripe({ side }: { side: 'left' | 'right' }) {
  const files = !!useSlot('filesToolWindow');
  const unread = useNotifications((s) => s.items.some((n) => !n.read));
  const [names] = useUiState(NAMES, false);
  return (
    <nav
      className={cx('stripe', `stripe-${side}`, names && 'stripe-names')}
      aria-label={tr('Tool Windows', '工具窗口')}
      onContextMenu={(e) => openContextMenu(e, [{ text: tr('Show Tool Window Names', '显示工具窗口名称'), checked: names, run: () => setUiState(NAMES, !names) }])}
    >
      {side === 'left' ? (
        <>
          <StripeButton id="commit" icon="twCommit_20" />
          {files && <StripeButton id="files" icon="twProject_20" />}
          <span className="stripe-space" />
          <StripeButton id="git" icon="twVcs_20" />
        </>
      ) : (
        <StripeButton id="notifications" icon="twNotifications_20" dot={unread} />
      )}
    </nav>
  );
}
