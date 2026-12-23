import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode, Ref } from 'react';
import { tr } from '@/i18n';
import './Button.css';
import { Icon } from './Icon';
import { MenuButtonPopup } from './Menu';
import type { MenuEntry } from './menuModel';
import { tip } from './Tooltip';
import { cx } from './util';

export interface ButtonProps {
  children?: ReactNode;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  /** default 普通；primary 蓝底默认按钮；danger 红底；link 链接样式；success 绿底（Resolve/Continue）。 */
  variant?: 'default' | 'primary' | 'danger' | 'success' | 'link';
  icon?: string;
  disabled?: boolean;
  /** 悬停提示；禁用时也会显示，可用来说明原因。 */
  tooltip?: ReactNode;
  shortcut?: string;
  autoFocus?: boolean;
  className?: string;
  style?: CSSProperties;
  tabIndex?: number;
  ref?: Ref<HTMLButtonElement>;
  'aria-label'?: string;
  'data-default'?: boolean;
}

export function Button({ children, onClick, variant = 'default', icon, disabled, tooltip, shortcut, autoFocus, className, ref, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      {...tip(tooltip, { shortcut })}
      ref={ref}
      type="button"
      className={cx('btn', `btn-${variant}`, className)}
      aria-disabled={disabled || undefined}
      data-autofocus={autoFocus || undefined}
      onClick={(e) => {
        if (disabled) return;
        // WebKit 点击按钮不会移动焦点。
        e.currentTarget.focus();
        onClick?.(e);
      }}
    >
      {icon && <Icon name={icon} disabled={disabled} />}
      {children}
    </button>
  );
}

export interface SplitButtonProps extends Omit<ButtonProps, 'variant'> {
  variant?: 'default' | 'primary';
  /** 下拉菜单内容。 */
  menu: MenuEntry[] | (() => MenuEntry[]);
  menuTooltip?: ReactNode;
}

/** 分裂按钮：左侧执行默认动作，右侧箭头或 ↓ / Alt+Enter 弹出其余选项。 */
export function SplitButton({ menu, menuTooltip, variant = 'default', disabled, className, onClick, ...p }: SplitButtonProps) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled || !(e.key === 'ArrowDown' || (e.key === 'Enter' && e.altKey))) return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(true);
  };
  return (
    <div ref={root} className={cx('split', `split-${variant}`, disabled && 'split-disabled', className)} onKeyDown={onKeyDown}>
      <Button {...p} variant={variant} disabled={disabled} onClick={onClick} />
      <button
        type="button"
        tabIndex={-1}
        className="split-arrow"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        aria-label={tr('Show more options', '显示更多选项')}
        {...tip(menuTooltip)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => !disabled && setOpen(!open)}
      >
        <Icon name="chevronDown" disabled={disabled} />
      </button>
      {open && <MenuButtonPopup anchor={root} items={menu} placement="bottom-end" onClose={() => setOpen(false)} />}
    </div>
  );
}

export interface IconButtonProps {
  icon: string;
  /** 无障碍名称与提示标题。 */
  text: string;
  shortcut?: string;
  description?: ReactNode;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  /** 勾选状态（切换按钮）。 */
  checked?: boolean;
  /** 弹出内容正在显示，保持按下外观。 */
  active?: boolean;
  /** 右下角小三角，表示会弹出菜单。 */
  dropdown?: boolean;
  /** small 22px（面板工具栏，默认）；large 30px（主工具栏）；inline 16px（输入框内）。 */
  size?: 'small' | 'large' | 'inline';
  /** 显示文字而不只是图标。 */
  showText?: boolean;
  tabIndex?: number;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLButtonElement>;
  noTooltip?: boolean;
}

export function IconButton(p: IconButtonProps) {
  return (
    <button
      ref={p.ref}
      type="button"
      className={cx('iconbtn', `iconbtn-${p.size ?? 'small'}`, p.showText && 'iconbtn-text', p.active && 'iconbtn-active', p.className)}
      style={p.style}
      aria-label={p.text}
      aria-pressed={p.checked}
      aria-haspopup={p.dropdown ? 'menu' : undefined}
      aria-expanded={p.dropdown ? !!p.active : undefined}
      aria-disabled={p.disabled || undefined}
      tabIndex={p.tabIndex}
      {...(p.noTooltip ? null : tip(p.text, { shortcut: p.shortcut, description: p.description }))}
      // 工具栏按钮不抢焦点，否则作用于当前焦点面板的动作会失去上下文。
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => !p.disabled && p.onClick?.(e)}
    >
      {p.icon && <Icon name={p.icon} disabled={p.disabled} />}
      {p.showText && <span className="iconbtn-label">{p.text}</span>}
      {p.dropdown && <span className="iconbtn-corner" />}
    </button>
  );
}
