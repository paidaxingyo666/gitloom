import { useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { openExternal } from './openUrl';
import './Link.css';
import { Icon } from './Icon';
import { MenuButtonPopup } from './Menu';
import type { MenuEntry } from './menuModel';
import { tip } from './Tooltip';
import { cx } from './util';

interface BaseProps {
  children: ReactNode;
  disabled?: boolean;
  tooltip?: ReactNode;
  className?: string;
  style?: CSSProperties;
  autoFocus?: boolean;
}

/** 文字链接形式的动作按钮。 */
export function ActionLink({ children, onClick, disabled, tooltip, className, icon, autoFocus, ...rest }: BaseProps & { onClick: () => void; icon?: string }) {
  return (
    <button
      {...rest}
      {...tip(tooltip)}
      type="button"
      className={cx('link', className)}
      aria-disabled={disabled || undefined}
      data-autofocus={autoFocus || undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onClick();
      }}
    >
      {icon && <Icon name={icon} disabled={disabled} />}
      {children}
    </button>
  );
}

/** 外部网址链接：在系统浏览器中打开。 */
export function Link({ href, children, external = true, className, tooltip, ...rest }: BaseProps & { href: string; external?: boolean }) {
  return (
    <a
      {...rest}
      {...tip(tooltip ?? href)}
      href={href}
      className={cx('link', className)}
      onClick={(e) => {
        e.preventDefault();
        void openExternal(href);
      }}
    >
      {children}
      {external && <Icon name="externalLink" />}
    </a>
  );
}

/** 点击弹出菜单的链接（文字 + 下拉箭头）。 */
export function DropDownLink({ children, items, disabled, tooltip, className, style }: BaseProps & { items: MenuEntry[] | (() => MenuEntry[]) }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <button
      ref={ref}
      type="button"
      style={style}
      {...tip(tooltip)}
      className={cx('link', 'link-dropdown', className)}
      aria-disabled={disabled || undefined}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => !disabled && setOpen(!open)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown' && !disabled) {
          e.preventDefault();
          setOpen(true);
        }
      }}
    >
      {children}
      <Icon name="chevronDown" disabled={disabled} />
      {open && <MenuButtonPopup anchor={ref} items={items} onClose={() => setOpen(false)} />}
    </button>
  );
}
