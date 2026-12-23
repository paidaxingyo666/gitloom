import { useRef, useState } from 'react';
import type { CSSProperties, ReactNode, Ref } from 'react';
import './Field.css';
import { Icon } from './Icon';
import { ListPopup } from './ListPopup';
import { moveActive } from './PopupList';
import type { ListItem } from './PopupList';
import { tip } from './Tooltip';
import { cx } from './util';

export interface SelectOption<T> {
  value: T;
  label: string;
  icon?: string;
  /** 右侧灰色文字。 */
  trailing?: string;
  disabled?: boolean;
  separatorAbove?: boolean | string;
}

export interface SelectProps<T> {
  value: T;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: string;
  /** 自定义已选值的显示。 */
  renderValue?: (o: SelectOption<T>) => ReactNode;
  disabled?: boolean;
  autoFocus?: boolean;
  tooltip?: ReactNode;
  width?: number | string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLButtonElement>;
  'aria-label'?: string;
  id?: string;
}

/** 不可编辑的下拉框。Space / ↓ 打开（Enter 留给对话框默认按钮），打开后可键入搜索。 */
export function Select<T>({ value, onChange, options, placeholder, renderValue, disabled, autoFocus, tooltip, width, className, style, ref, ...rest }: SelectProps<T>) {
  const own = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const cur = options.find((o) => o.value === value);
  const step = (dir: 1 | -1) => {
    const items = options.map((o) => ({ item: { ...o, text: o.label } }));
    const i = moveActive(items, options.indexOf(cur!), dir, 1, false);
    if (options[i] && options[i] !== cur) onChange(options[i].value);
  };
  return (
    <>
      <button
        {...rest}
        {...tip(tooltip)}
        ref={(el) => {
          own.current = el;
          if (typeof ref === 'function') ref(el);
          else if (ref) ref.current = el;
        }}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        data-autofocus={autoFocus || undefined}
        data-dialog-enter
        className={cx('select', open && 'select-open', className)}
        style={{ width, ...style }}
        onClick={(e) => {
          if (disabled) return;
          e.currentTarget.focus();
          setOpen(!open);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (e.altKey || e.key === 'ArrowDown') setOpen(true);
            else step(-1);
          } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
            // 不把 Enter 变成点击；冒泡给对话框触发默认按钮。
          } else return;
          e.preventDefault();
        }}
      >
        {cur?.icon && <Icon name={cur.icon} disabled={disabled} />}
        <span className={cx('select-value', !cur && 'secondary')}>{cur ? (renderValue?.(cur) ?? cur.label) : placeholder}</span>
        <span className="select-arrow">
          <Icon name="chevronDown" disabled={disabled} />
        </span>
      </button>
      {open && (
        <ListPopup
          anchor={own}
          matchWidth
          className="select-popup"
          items={options.map((o): ListItem<T> => ({ value: o.value, text: o.label, icon: o.icon, trailing: o.trailing, disabled: o.disabled, separatorAbove: o.separatorAbove }))}
          selected={value}
          onClose={() => setOpen(false)}
          onChoose={(v) => {
            setOpen(false);
            if (v !== value) onChange(v);
          }}
        />
      )}
    </>
  );
}
