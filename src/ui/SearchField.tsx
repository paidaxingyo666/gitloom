/** 搜索框：历史下拉、大小写 / 整词 / 正则开关、清除。 */
import { useImperativeHandle, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode, Ref } from 'react';
import { tr } from '@/i18n';
import { formatShortcut } from '@/actions/registry';
import { IconButton } from './Button';
import { TextField } from './TextField';
import { MenuButtonPopup } from './Menu';
import { cx, isIme, usePersisted } from './util';

export interface SearchOptions {
  matchCase?: boolean;
  words?: boolean;
  regex?: boolean;
}

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** 给出哪些键就显示哪些开关。 */
  options?: SearchOptions;
  onOptionsChange?: (o: SearchOptions) => void;
  /** 历史记录的持久化键；给出后左侧图标变为历史下拉。按 Enter 或失焦时记入。 */
  historyKey?: string;
  /** 从历史中选中一项后回调（onChange 也会触发），用于立即执行搜索。 */
  onHistoryPick?: (value: string) => void;
  /** 回车确认；Shift+Enter 时 backwards 为 true。 */
  onEnter?: (backwards: boolean) => void;
  /** 内容为空时按 Esc；有内容时 Esc 先清空。 */
  onEscape?: () => void;
  placeholder?: string;
  error?: ReactNode;
  suffix?: ReactNode;
  disabled?: boolean;
  autoFocus?: boolean;
  width?: number | string;
  className?: string;
  style?: CSSProperties;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  ref?: Ref<HTMLInputElement>;
  'aria-label'?: string;
}

const HISTORY_LIMIT = 20;
const EMPTY: string[] = [];

export function pushHistory(list: string[], value: string): string[] {
  return value.trim() ? [value, ...list.filter((v) => v !== value)].slice(0, HISTORY_LIMIT) : list;
}

export function SearchField(p: SearchFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(p.ref, () => input.current!);
  const [history, setHistory] = usePersisted<string[]>(p.historyKey && `history.${p.historyKey}`, EMPTY);
  const [open, setOpen] = useState(false);
  const remember = () => {
    if (p.historyKey && p.value.trim() && history[0] !== p.value) setHistory(pushHistory(history, p.value));
  };
  const toggles = (
    [
      ['matchCase', 'matchCase', tr('Match Case', '区分大小写'), 'Alt+C'],
      ['words', 'words', tr('Words', '全字匹配'), 'Alt+W'],
      ['regex', 'regex', tr('Regex', '正则表达式'), 'Alt+X'],
    ] as const
  ).filter(([k]) => p.options && k in p.options);
  const flip = (k: keyof SearchOptions) => p.onOptionsChange?.({ ...p.options, [k]: !p.options?.[k] });

  return (
    <>
      <TextField
        ref={input}
        type="search"
        role="searchbox"
        aria-label={p['aria-label'] ?? p.placeholder ?? tr('Search', '搜索')}
        className={cx('search-field', p.className)}
        style={p.style}
        width={p.width}
        value={p.value}
        onChange={p.onChange}
        placeholder={p.placeholder}
        error={p.error}
        disabled={p.disabled}
        autoFocus={p.autoFocus}
        clearable
        onBlur={remember}
        prefix={
          p.historyKey ? (
            <IconButton
              icon="searchHistory"
              size="inline"
              className="search-history"
              text={tr('Search History', '搜索历史')}
              shortcut={formatShortcut('Alt+Down')}
              tabIndex={-1}
              disabled={p.disabled || !history.length}
              active={open}
              onClick={() => setOpen(!open)}
            />
          ) : (
            'search'
          )
        }
        suffix={
          (toggles.length > 0 || p.suffix) && (
            <span className="search-options">
              {toggles.map(([k, icon, text, key]) => (
                <IconButton key={k} icon={icon} text={text} shortcut={formatShortcut(key)} size="inline" tabIndex={-1} checked={!!p.options![k]} disabled={p.disabled} onClick={() => flip(k)} />
              ))}
              {p.suffix}
            </span>
          )
        }
        onKeyDown={(e) => {
          p.onKeyDown?.(e);
          if (e.defaultPrevented || isIme(e.nativeEvent)) return;
          const toggle = e.altKey && !e.metaKey && !e.ctrlKey && toggles.find(([, , , key]) => e.nativeEvent.code === `Key${key.slice(-1)}`);
          if (toggle) flip(toggle[0]);
          else if (e.key === 'ArrowDown' && e.altKey && history.length) setOpen(true);
          else if (e.key === 'Enter' && p.onEnter) {
            remember();
            p.onEnter(e.shiftKey);
          } else if (e.key === 'Escape' && (p.value || p.onEscape)) {
            if (p.value) p.onChange('');
            else p.onEscape!();
          } else return;
          e.preventDefault();
        }}
      />
      {open && (
        <MenuButtonPopup
          anchor={input.current?.closest('.field') ?? null}
          items={history.map((h) => ({ text: h, run: () => {
            p.onChange(h);
            p.onHistoryPick?.(h);
          } }))}
          selectFirst
          matchWidth
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
