import { useEffect } from 'react';
import { tr } from '@/i18n';
import { activateToolWindow, useLayout } from '@/state/layout';
import { useNotifications } from '@/state/notifications';
import { ActionLink } from '@/ui';
import { NotificationCard } from './NotificationCard';

/** 同时显示的气泡数，更早的只提示数量。 */
const MAX = 4;

/** 右下角的通知气泡，新的在最下方。通知工具窗口打开时不重复显示。 */
export function Balloons() {
  const items = useNotifications((s) => s.items);
  const inToolWindow = useLayout((s) => s.visible.notifications);
  const shown = items.filter((n) => n.balloon);
  useEffect(() => {
    if (inToolWindow && items.some((n) => n.balloon || !n.read)) useNotifications.setState({ items: items.map((n) => (n.balloon || !n.read ? { ...n, balloon: false, read: true } : n)) });
  }, [inToolWindow, items]);
  if (inToolWindow || !shown.length) return null;
  const hidden = shown.length - MAX;
  return (
    <div className="noti-stack" aria-label={tr('Notifications', '通知')}>
      {hidden > 0 && (
        <div className="noti-hidden">
          <ActionLink onClick={() => activateToolWindow('notifications')}>{tr(`${hidden} more`, `还有 ${hidden} 条`)}</ActionLink>
        </div>
      )}
      {shown.slice(-MAX).map((n) => <NotificationCard key={n.id} n={n} balloon />)}
    </div>
  );
}
