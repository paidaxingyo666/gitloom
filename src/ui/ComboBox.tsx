import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { tr } from '@/i18n';
import './Field.css';
import { Icon } from './Icon';
import { filterItems } from './ListPopup';
import { Popup } from './Popup';
import { moveActive, PopupList } from './PopupList';
import type { ListItem } from './PopupList';
import { TextField } from './TextField';
import type { TextFieldProps } from './TextField';
import { cx, isIme } from './util';

export type ComboOption = string | (Omit<ListItem<string>, 'text'> & { text?: string });

export interface ComboBoxProps extends Omit<TextFieldProps, 'suffix' | 'onEnter'> {
  /** 候选项；函数形式按输入内容异步取得（不再本地过滤）。 */
  options: ComboOption[] | ((query: string) => Promise<ComboOption[]>);
  /** 从列表选中时回调（onChange 也会触发）。 */
  onPick?: (value: string) => void;
  /** 键入时是否自动弹出补全，默认 true。 */
  completeOnType?: boolean;
  emptyText?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

const toItem = (o: ComboOption): ListItem<string> => (typeof o === 'string' ? { value: o, text: o } : { ...o, text: o.text ?? o.value });

/** 可输入的下拉框：键入时过滤补全；↓ 或箭头展开全部，Enter / Tab 采纳，Esc 关闭。 */
export function ComboBox({ options, onPick, completeOnType = true, emptyText, value, onChange, disabled, className, ref, onKeyDown, onBlur, ...rest }: ComboBoxProps) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!);
  /** all：展开全部；typed：按输入过滤。 */
  const [open, setOpen] = useState<'all' | 'typed' | null>(null);
  const [active, setActive] = useState(-1);
  const [remote, setRemote] = useState<ListItem<string>[] | null>(null);
  const id = useId();
  const field = () => input.current?.closest('.field') ?? null;

  const fetcher = typeof options === 'function' ? options : null;
  const latest = useRef(fetcher);
  latest.current = fetcher;
  const query = open === 'typed' ? value : '';
  useEffect(() => {
    if (!open || !latest.current) return;
    let alive = true;
    const t = setTimeout(() => {
      latest.current!(query).then(
        (r) => alive && setRemote(r.map(toItem)),
        () => alive && setRemote([]),
      );
    }, query ? 120 : 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [open, query]);

  const local = Array.isArray(options) ? options : null;
  const shown = useMemo(() => {
    if (!open) return [];
    return filterItems(local ? local.map(toItem) : (remote ?? []), query);
  }, [open, local, remote, query]);
  // 补全列表为空，或唯一候选与输入相同时没有必要弹出。
  const visible = !!open && (open === 'all' || (shown.length > 0 && !(shown.length === 1 && shown[0].item.value === value)));

  const show = (mode: 'all' | 'typed', items = mode === 'all' && local ? local.map(toItem) : null) => {
    setOpen(mode);
    setActive(items ? items.findIndex((i) => i.value === value) : -1);
  };
  const pick = (i: number) => {
    const item = shown[i]?.item;
    if (!item || item.disabled) return;
    setOpen(null);
    onChange(item.value);
    onPick?.(item.value);
  };

  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || isIme(e.nativeEvent)) return;
    const move = (dir: 1 | -1, step = 1) => setActive(moveActive(shown, active, dir, step));
    if (!visible) {
      if (e.key !== 'ArrowDown') return;
      show('all');
    } else if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'PageDown') move(1, 9);
    else if (e.key === 'PageUp') move(-1, 9);
    else if (e.key === 'Enter' && active >= 0 && !e.metaKey && !e.ctrlKey) pick(active);
    else if (e.key === 'Tab' && !e.shiftKey && active >= 0) pick(active);
    else if (e.key === 'Escape') setOpen(null);
    else return;
    e.preventDefault();
    e.nativeEvent.stopPropagation();
  };

  return (
    <>
      <TextField
        {...rest}
        ref={input}
        role="combobox"
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        aria-autocomplete="list"
        aria-activedescendant={visible && active >= 0 ? `${id}-${active}` : undefined}
        value={value}
        disabled={disabled}
        className={cx('combo', className)}
        onChange={(v) => {
          onChange(v);
          if (completeOnType) {
            // 清空后没有可补全的内容，铺开全部候选只会挡住下面的控件。
            setOpen(v ? 'typed' : null);
            setActive(-1);
          }
        }}
        onKeyDown={keyDown}
        onBlur={(e) => {
          setOpen(null);
          onBlur?.(e);
        }}
        suffix={
          <button
            type="button"
            tabIndex={-1}
            className="select-arrow"
            aria-label={tr('Show Options', '显示选项')}
            aria-disabled={disabled || undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (disabled) return;
              input.current?.focus();
              if (visible) setOpen(null);
              else show('all');
            }}
          >
            <Icon name="chevronDown" disabled={disabled} />
          </button>
        }
      />
      {visible && (
        <Popup anchor={field()} gap={2} matchWidth autoFocus={false} className="lpopup" role="presentation" onClose={() => setOpen(null)}>
          <div className="lpopup-body">
            <PopupList
              id={id}
              items={shown}
              active={active}
              maxRows={12}
              onActive={setActive}
              onPick={pick}
              empty={!local && !remote ? tr('Loading…', '正在加载…') : (emptyText ?? tr('No suggestions', '没有候选项'))}
            />
          </div>
        </Popup>
      )}
    </>
  );
}
