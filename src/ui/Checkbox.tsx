/** 复选框（含三态）、单选框与单选组。使用原生 input 保证键盘与无障碍语义，外观由 SVG 提供。 */
import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import './Checkbox.css';
import { Icon } from './Icon';
import { tip } from './Tooltip';
import { cx } from './util';

interface ToggleBase {
  children?: ReactNode;
  disabled?: boolean;
  tooltip?: ReactNode;
  className?: string;
  style?: CSSProperties;
  autoFocus?: boolean;
  /** 控件下方的灰色说明。 */
  comment?: ReactNode;
  tabIndex?: number;
  'aria-label'?: string;
}

export interface CheckboxProps extends ToggleBase {
  /** 'mixed' 为部分选中。 */
  checked: boolean | 'mixed';
  /** 部分选中时点击得到 true。 */
  onChange: (checked: boolean) => void;
}

export function Checkbox({ checked, onChange, children, disabled, tooltip, className, style, autoFocus, comment, ...rest }: CheckboxProps) {
  const ref = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const mixed = checked === 'mixed';
  useEffect(() => {
    ref.current!.indeterminate = mixed;
  }, [mixed]);
  const icon = `checkBox${mixed ? 'IndeterminateSelected' : checked ? 'Selected' : ''}${disabled ? 'Disabled' : focused ? 'Focused' : ''}`;
  return (
    <Toggle {...{ className, style, comment, disabled, tooltip }} label={children}>
      <input
        {...rest}
        ref={ref}
        type="checkbox"
        checked={checked === true}
        disabled={disabled}
        data-autofocus={autoFocus || undefined}
        onChange={() => {
          // WebKit 点击复选框不会移动焦点。
          ref.current?.focus();
          onChange(checked !== true);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      />
      <Icon name={icon} />
    </Toggle>
  );
}

export interface RadioProps extends ToggleBase {
  checked: boolean;
  onSelect: () => void;
  /** 同一组单选框的 name，相同 name 之间可用方向键切换。 */
  name: string;
}

export function Radio({ checked, onSelect, name, children, disabled, tooltip, className, style, autoFocus, comment, ...rest }: RadioProps) {
  const [focused, setFocused] = useState(false);
  return (
    <Toggle {...{ className, style, comment, disabled, tooltip }} label={children}>
      <input
        {...rest}
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        data-autofocus={autoFocus || undefined}
        onChange={(e) => {
          e.currentTarget.focus();
          onSelect();
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      />
      <Icon name={`radio${checked ? 'Selected' : ''}${disabled ? 'Disabled' : focused ? 'Focused' : ''}`} />
    </Toggle>
  );
}

function Toggle(p: { children: ReactNode; label?: ReactNode; disabled?: boolean; tooltip?: ReactNode; className?: string; style?: CSSProperties; comment?: ReactNode }) {
  return (
    <div className={cx('toggle', p.disabled && 'toggle-disabled', p.className)} style={p.style}>
      <label {...tip(p.tooltip)}>
        <span className="toggle-box">{p.children}</span>
        {p.label !== undefined && p.label !== null && <span className="toggle-label">{p.label}</span>}
      </label>
      {p.comment && <div className="toggle-comment">{p.comment}</div>}
    </div>
  );
}

export interface RadioOption<T> {
  value: T;
  label: ReactNode;
  comment?: ReactNode;
  disabled?: boolean;
  tooltip?: ReactNode;
}

export function RadioGroup<T extends string | number>(p: { value: T; onChange: (v: T) => void; options: RadioOption<T>[]; label?: string; horizontal?: boolean; autoFocus?: boolean; className?: string }) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={p.label} className={cx('radio-group', p.horizontal && 'radio-group-horizontal', p.className)}>
      {p.options.map((o) => (
        <Radio key={o.value} name={name} checked={o.value === p.value} onSelect={() => p.onChange(o.value)} disabled={o.disabled} tooltip={o.tooltip} comment={o.comment} autoFocus={p.autoFocus && o.value === p.value}>
          {o.label}
        </Radio>
      ))}
    </div>
  );
}
