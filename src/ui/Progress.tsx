/** 进度与状态展示类小控件。 */
import type { CSSProperties, ReactNode } from 'react';
import { formatShortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import './Progress.css';
import { useActionView } from './actionView';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { ActionLink } from './Link';
import { cx } from './util';

/** value 为 0..1；null 表示进度未知。 */
export function ProgressBar({ value, status, width, className, label }: { value: number | null; status?: 'ok' | 'fail'; width?: number | string; className?: string; label?: string }) {
  const pct = value === null ? undefined : Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div
      className={cx('progress', value === null && 'progress-indeterminate', status && `progress-${status}`, className)}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      style={{ width }}
    >
      {value !== null && <div className="progress-fill" style={{ width: `${pct}%` }} />}
    </div>
  );
}

const FRAMES = [1, 2, 3, 4, 5, 6, 7, 8];

/** 8 帧旋转指示器；全部帧叠放、由 CSS 轮流显示，避免定时器重渲染。 */
export function Spinner({ size = 16, className, label }: { size?: number; className?: string; label?: string }) {
  return (
    <span className={cx('spinner', className)} style={{ width: size, height: size }} role="status" aria-label={label ?? tr('Loading', '正在加载')}>
      {FRAMES.map((f) => (
        <Icon key={f} name={`spinner_${f}`} size={size} style={{ animationDelay: `${(f - 1) * 125}ms` }} />
      ))}
    </span>
  );
}

/** 角标。count：数字圆角；tag：灰色小标签（如 “Current”）；dot：状态点。 */
export function Badge({ children, kind = 'tag', color, className }: { children?: ReactNode; kind?: 'count' | 'tag' | 'dot'; color?: 'blue' | 'green' | 'red'; className?: string }) {
  return <span className={cx('badge', `badge-${kind}`, color && `badge-${color}`, className)}>{kind === 'dot' ? null : children}</span>;
}

export interface BannerAction {
  text: string;
  run: () => void;
}

const BANNER_ICON = { info: 'statusInfo', warning: 'statusWarning', error: 'statusError', success: 'statusSuccess' } as const;

/** 面板或编辑器顶部的横幅。inline 为带圆角边框的内嵌样式。 */
export function Banner(p: { type?: keyof typeof BANNER_ICON; title?: string; children: ReactNode; actions?: BannerAction[]; onClose?: () => void; inline?: boolean; className?: string }) {
  const type = p.type ?? 'info';
  return (
    <div className={cx('banner', `banner-${type}`, p.inline && 'banner-inline', p.className)} role={type === 'error' ? 'alert' : 'status'}>
      <Icon name={BANNER_ICON[type]} />
      <div className="banner-body selectable">
        {p.title && <b className="banner-title">{p.title}</b>}
        <div>{p.children}</div>
        {p.inline && !!p.actions?.length && <BannerActions actions={p.actions} />}
      </div>
      {!p.inline && !!p.actions?.length && <BannerActions actions={p.actions} />}
      {p.onClose && <IconButton icon="closeSmall" text={tr('Close', '关闭')} size="inline" className="banner-close" onClick={p.onClose} />}
    </div>
  );
}

function BannerActions({ actions }: { actions: BannerAction[] }) {
  return (
    <span className="banner-actions">
      {actions.map((a) => (
        <ActionLink key={a.text} onClick={a.run}>
          {a.text}
        </ActionLink>
      ))}
    </span>
  );
}

/** 带分隔线的分组标题（TitledSeparator）。给出 onToggle 时可折叠。 */
export function GroupHeader(p: { children: ReactNode; expanded?: boolean; onToggle?: () => void; right?: ReactNode; className?: string }) {
  const body = (
    <>
      {p.onToggle && <Icon name={p.expanded ? 'chevronDown' : 'chevronRight'} />}
      <span>{p.children}</span>
    </>
  );
  return (
    <div className={cx('group-header', p.className)}>
      {p.onToggle ? (
        <button type="button" className="group-toggle" aria-expanded={!!p.expanded} onClick={p.onToggle}>
          {body}
        </button>
      ) : (
        body
      )}
      <span className="group-line" />
      {p.right}
    </div>
  );
}

export type EmptyLine = string | { text?: string; link?: string; onClick?: () => void; shortcut?: string };

/**
 * 空列表的居中提示（StatusText）。每个元素一行；行内可由多段组成：
 * `lines={['No changes', [{ text: 'You can ' }, { link: 'refresh', onClick }]]}`
 */
export function EmptyState({ lines, className, style }: { lines: (EmptyLine | EmptyLine[])[]; className?: string; style?: CSSProperties }) {
  return (
    <div className={cx('empty-state', className)} style={style}>
      {lines.map((line, i) => (
        <div key={i}>
          {(Array.isArray(line) ? line : [line]).map((part, j) =>
            typeof part === 'string' ? (
              <span key={j}>{part}</span>
            ) : part.link ? (
              <span key={j}>
                {part.text}
                <ActionLink onClick={() => part.onClick?.()}>{part.link}</ActionLink>
                {part.shortcut && <span className="empty-shortcut">{formatShortcut(part.shortcut)}</span>}
              </span>
            ) : (
              <span key={j}>
                {part.text}
                {part.shortcut && <span className="empty-shortcut">{formatShortcut(part.shortcut)}</span>}
              </span>
            ),
          )}
        </div>
      ))}
    </div>
  );
}

/** 快捷键提示：传动作 id 或 `Mod+Shift+K`。 */
export function KeyboardHint({ action, shortcut, boxed, className }: { action?: string; shortcut?: string; boxed?: boolean; className?: string }) {
  const view = useActionView(action ?? '');
  const text = shortcut ? formatShortcut(shortcut) : (view?.shortcut ?? '');
  return text ? <kbd className={cx('kbd', boxed && 'kbd-boxed', className)}>{text}</kbd> : null;
}
