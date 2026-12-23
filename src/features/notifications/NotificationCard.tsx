import { useLayoutEffect, useRef, useState } from 'react';
import { tr } from '@/i18n';
import { services } from '@/services';
import { closeBalloon, notifyError, removeNotification } from '@/state/notifications';
import type { Notification, NotificationAction } from '@/state/notifications';
import { DropDownLink, ActionLink, Icon, IconButton, cx, openContextMenu } from '@/ui';
import './notifications.css';

const ICON = { info: 'statusInfo', warning: 'statusWarning', error: 'statusError' } as const;
/** 直接显示的动作数，其余收进 “More”。 */
const INLINE_ACTIONS = 2;

async function run(n: Notification, a: NotificationAction, inBalloon: boolean) {
  // 时间线中的条目保留，动作可以再次执行。
  if (inBalloon && !a.keepOpen) closeBalloon(n.id);
  try {
    await a.run();
  } catch (e) {
    notifyError(a.text, e);
  }
}

export function relativeTime(ms: number, now = Date.now()): string {
  const min = Math.floor((now - ms) / 60000);
  if (min < 1) return tr('Moments ago', '刚刚');
  if (min < 60) return tr(min === 1 ? 'A minute ago' : `${min} minutes ago`, `${min} 分钟前`);
  const d = new Date(ms);
  const p = (v: number) => String(v).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? tr(`Today ${time}`, `今天 ${time}`) : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

export const plainText = (n: Notification) => [n.title, n.content].filter(Boolean).join('\n');

export function NotificationCard({ n, balloon }: { n: Notification; balloon?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  // 只有标题或只有正文时，内容占据标题的位置。
  const title = n.title || undefined;
  const content = n.content?.trim() || undefined;
  useLayoutEffect(() => {
    const el = body.current;
    if (el && !expanded) setOverflow(el.scrollHeight > el.clientHeight + 1);
  }, [content, expanded]);
  const actions = n.actions ?? [];
  const inline = actions.length > INLINE_ACTIONS + 1 ? actions.slice(0, INLINE_ACTIONS) : actions;
  const more = actions.slice(inline.length);
  return (
    <div
      className={cx('noti', balloon && 'noti-balloon', expanded && 'expanded')}
      role={balloon ? (n.type === 'error' ? 'alert' : 'status') : 'listitem'}
      onContextMenu={(e) =>
        openContextMenu(e, [
          { text: tr('Copy', '复制'), icon: 'copy', run: () => services.copyToClipboard(plainText(n)) },
          !balloon && { text: tr('Remove', '移除'), run: () => removeNotification(n.id) },
        ])
      }
    >
      <Icon name={ICON[n.type]} className="noti-icon" />
      <div className="noti-main">
        {title && <div className="noti-title">{title}</div>}
        {content && <div ref={body} className="noti-content selectable">{content}</div>}
        {!!actions.length && (
          <div className="noti-actions">
            {inline.map((a) => <ActionLink key={a.text} onClick={() => void run(n, a, !!balloon)}>{a.text}</ActionLink>)}
            {!!more.length && <DropDownLink items={more.map((a) => ({ text: a.text, run: () => run(n, a, !!balloon) }))}>{tr('More', '更多')}</DropDownLink>}
          </div>
        )}
      </div>
      {!balloon && <span className="noti-time">{relativeTime(n.time)}</span>}
      <div className="noti-buttons">
        {(overflow || expanded) && <IconButton size="inline" icon={expanded ? 'chevronUp' : 'chevronDown'} text={expanded ? tr('Collapse', '收起') : tr('Expand', '展开')} onClick={() => setExpanded(!expanded)} />}
        <IconButton size="inline" icon="closeSmall" text={balloon ? tr('Close', '关闭') : tr('Remove', '移除')} onClick={() => (balloon ? closeBalloon(n.id) : removeNotification(n.id))} />
      </div>
    </div>
  );
}
