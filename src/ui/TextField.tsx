import { useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { CSSProperties, InputHTMLAttributes, KeyboardEvent, ReactNode, Ref } from 'react';
import { tr } from '@/i18n';
import { IconButton } from './Button';
import './Field.css';
import { Icon } from './Icon';
import { cx, isIme } from './util';
import { useValidation } from './validation';
import type { ValidationProps } from './validation';

export interface TextFieldProps extends ValidationProps, Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'size' | 'prefix' | 'width' | 'onClick'> {
  value: string;
  onChange: (value: string) => void;
  /** 前缀图标名或任意节点。 */
  prefix?: string | ReactNode;
  /** 后缀节点，通常是 `<IconButton size="inline">`。 */
  suffix?: ReactNode;
  /** 有内容时显示清除按钮。 */
  clearable?: boolean;
  mono?: boolean;
  width?: number | string;
  /** 打开时全选文字，配合 autoFocus。 */
  selectOnFocus?: boolean;
  /** Enter（非输入法组字）；调用后不再触发对话框默认按钮。 */
  onEnter?: (e: KeyboardEvent<HTMLInputElement>) => void;
  ref?: Ref<HTMLInputElement>;
  className?: string;
  style?: CSSProperties;
}

/** 输入类控件不需要系统的拼写纠正与自动大写。 */
export const PLAIN_INPUT = { spellCheck: false, autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off' } as const;

export function TextField({ value, onChange, prefix, suffix, clearable, mono, width, selectOnFocus, onEnter, error, warning, className, style, ref, autoFocus, disabled, readOnly, onKeyDown, onFocus, ...rest }: TextFieldProps) {
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!);
  const v = useValidation({ error, warning }, root);
  return (
    <div
      ref={root}
      className={cx('field', disabled && 'field-disabled', readOnly && 'field-readonly', v.className, className)}
      style={{ width, ...style }}
      {...v.handlers}
      onMouseDown={(e) => {
        // 点击图标与留白也聚焦输入框。
        if (e.target !== input.current && !(e.target as Element).closest('button, input')) {
          e.preventDefault();
          input.current?.focus();
        }
      }}
    >
      {typeof prefix === 'string' ? <Icon name={prefix} className="field-prefix" disabled={disabled} /> : prefix}
      <input
        {...PLAIN_INPUT}
        type="text"
        {...rest}
        ref={input}
        className={cx('field-input', mono && 'mono')}
        value={value}
        disabled={disabled}
        readOnly={readOnly}
        aria-invalid={v.invalid || undefined}
        data-autofocus={autoFocus || undefined}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.currentTarget.value)}
        onFocus={(e) => {
          if (selectOnFocus) e.currentTarget.select();
          onFocus?.(e);
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.key === 'Enter' && onEnter && !e.defaultPrevented && !isIme(e.nativeEvent)) {
            e.preventDefault();
            onEnter(e);
          }
        }}
      />
      {clearable && value !== '' && !disabled && !readOnly && (
        <IconButton
          icon="closeSmall"
          text={tr('Clear', '清除')}
          size="inline"
          tabIndex={-1}
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}
        />
      )}
      {suffix}
      {v.bubble}
    </div>
  );
}

export interface TextAreaProps extends ValidationProps {
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  /** 随内容增高，直到此行数。 */
  maxRows?: number;
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  selectOnFocus?: boolean;
  noWrap?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLTextAreaElement>;
  'aria-label'?: string;
}

export function TextArea({ value, onChange, rows = 3, maxRows, mono, error, warning, className, style, ref, autoFocus, selectOnFocus, noWrap, disabled, ...rest }: TextAreaProps) {
  const root = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => area.current!);
  const v = useValidation({ error, warning }, root);
  useLayoutEffect(() => {
    const el = area.current!;
    if (!maxRows) return;
    el.style.height = 'auto';
    const line = parseFloat(getComputedStyle(el).lineHeight) || 18;
    el.style.height = `${Math.min(el.scrollHeight, maxRows * line + 10)}px`;
  }, [value, maxRows]);
  return (
    <div ref={root} className={cx('field', 'field-area', disabled && 'field-disabled', v.className, className)} style={style} {...v.handlers}>
      <textarea
        {...rest}
        {...PLAIN_INPUT}
        ref={area}
        rows={rows}
        wrap={noWrap ? 'off' : undefined}
        className={cx('field-input', mono && 'mono')}
        value={value}
        disabled={disabled}
        aria-invalid={v.invalid || undefined}
        data-autofocus={autoFocus || undefined}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        onFocus={(e) => selectOnFocus && e.currentTarget.select()}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      {v.bubble}
    </div>
  );
}
