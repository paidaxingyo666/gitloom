import { useEffect, useMemo, useReducer } from 'react';
import { tr } from '@/i18n';
import { removeNotification, useNotifications } from '@/state/notifications';
import { ActionLink, EmptyState } from '@/ui';
import { NotificationCard } from './NotificationCard';

/** 通知工具窗口：时间线，最新的在最上面。 */
export function NotificationsView() {
  const items = useNotifications((s) => s.items);
  const sections = useMemo(() => {
    const list = [...items].reverse();
    return [
      { title: tr('Suggestions', '建议'), list: list.filter((n) => n.suggestion) },
      { title: tr('Timeline', '时间线'), list: list.filter((n) => !n.suggestion) },
    ].filter((s) => s.list.length);
  }, [items]);
  // 相对时间每分钟刷新。
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 30000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="noti-view" tabIndex={-1} data-tool-window-focus>
      {sections.length ? (
        <div className="noti-scroll">
          {sections.map((s) => (
            <section key={s.title} aria-label={s.title}>
              <div className="noti-head">
                <span>{s.title}</span>
                <ActionLink onClick={() => s.list.forEach((n) => removeNotification(n.id))}>{tr('Clear all', '全部清除')}</ActionLink>
              </div>
              <div className="noti-list" role="list">
                {s.list.map((n) => <NotificationCard key={n.id} n={n} />)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <EmptyState lines={[tr('Suggestions, events,', '建议、事件'), tr('and errors will appear here', '和错误会显示在这里')]} />
      )}
    </div>
  );
}
