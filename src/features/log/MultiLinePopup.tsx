/** “选择…”弹出的多行编辑框：一行一个值，带补全；Cmd/Ctrl+Enter 完成。 */
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { formatShortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { isIme, openOverlay, Popup } from '@/ui';
import type { Anchor } from '@/ui';
import { PopupList, moveActive } from '@/ui/PopupList';
import { PLAIN_INPUT } from '@/ui/TextField';

export interface MultiLineOptions {
  title: string;
  anchor: Anchor;
  initial: string[];
  /** 按当前词给出候选。 */
  complete: (word: string) => string[] | Promise<string[]>;
  /** 断词用的分隔（换行始终算）；路径可能含 `|`，不用它分隔。 */
  separator: '|' | null;
  /** 分支可输入区间与排除项，补全时跳过这些符号。 */
  branches?: boolean;
  validate?: (text: string) => string | null;
}

/** 光标所在词的起点。 */
export function wordStart(text: string, caret: number, o: Pick<MultiLineOptions, 'separator' | 'branches'>): number {
  const before = text.slice(0, caret);
  let at = before.lastIndexOf('\n') + 1;
  if (o.separator) at = Math.max(at, before.lastIndexOf(o.separator) + 1);
  if (o.branches) {
    const dots = before.lastIndexOf('..');
    if (dots >= at) at = dots + 2;
  }
  while (at < caret && /\s/.test(before[at])) at++;
  if (o.branches && before[at] === '-') at++;
  return at;
}

/** 返回输入的文本；取消得到 undefined。 */
export function editValues(o: MultiLineOptions): Promise<string | undefined> {
  return new Promise((resolve) => {
    const close = openOverlay(() => (
      <MultiLinePopup
        {...o}
        onDone={(v) => {
          close();
          resolve(v);
        }}
      />
    ));
  });
}

const MAX = 50;

function MultiLinePopup({ onDone, ...o }: MultiLineOptions & { onDone: (v?: string) => void }) {
  const [text, setText] = useState(o.initial.join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<{ start: number; items: string[]; active: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const seq = useRef(0);
  const id = useId();
  useEffect(() => {
    const el = area.current!;
    el.setSelectionRange(el.value.length, el.value.length);
    return () => {
      seq.current = -1;
    };
  }, []);

  const suggest = async (force = false) => {
    const el = area.current!;
    const start = wordStart(el.value, el.selectionStart, o);
    const word = el.value.slice(start, el.selectionStart);
    const n = ++seq.current;
    if (!word && !force) return setList(null);
    const items = await Promise.resolve(o.complete(word)).catch(() => []);
    if (n !== seq.current) return;
    setList(items.length && !(items.length === 1 && items[0] === word) ? { start, items: items.slice(0, MAX), active: 0 } : null);
  };
  const accept = (i: number) => {
    const el = area.current!;
    const value = list!.items[i];
    const next = text.slice(0, list!.start) + value + text.slice(el.selectionEnd);
    setText(next);
    setList(null);
    seq.current++;
    const caret = list!.start + value.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };
  const finish = () => {
    const bad = o.validate?.(text);
    if (bad) setError(bad);
    else onDone(text);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isIme(e.nativeEvent)) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) finish();
    else if (e.code === 'Space' && e.ctrlKey) void suggest(true);
    else if (!list) return;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setList({ ...list, active: moveActive(list.items.map((t) => ({ item: { value: t, text: t } })), list.active, e.key === 'ArrowDown' ? 1 : -1) });
    else if (e.key === 'Enter' || e.key === 'Tab') accept(list.active);
    else if (e.key === 'Escape') setList(null);
    else return;
    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent.stopPropagation();
  };

  const key = formatShortcut('Mod+Enter') || (isMac ? '⌘↩' : 'Ctrl+Enter');
  const sep = o.separator ? tr('| or new lines', '| 或换行') : tr('new lines', '换行');
  return (
    <Popup anchor={o.anchor} aria-label={o.title} resizable minWidth={260} minHeight={150} className="log-multi" onClose={() => onDone()}>
      <textarea
        ref={area}
        {...PLAIN_INPUT}
        className="log-multi-text"
        data-autofocus
        aria-label={o.title}
        aria-autocomplete="list"
        aria-controls={list ? id : undefined}
        wrap="off"
        value={text}
        onChange={(e) => {
          setText(e.currentTarget.value);
          setError(null);
          void suggest();
        }}
        onKeyDown={onKeyDown}
      />
      {list && (
        <div className="log-multi-list" onMouseDown={(e) => e.preventDefault()}>
          <PopupList id={id} items={list.items.map((t) => ({ item: { value: t, text: t } }))} active={list.active} maxRows={6} onActive={(i) => setList({ ...list, active: i })} onPick={accept} />
        </div>
      )}
      {error && <div className="log-multi-error" role="alert">{error}</div>}
      <div className="log-multi-ad">
        <span>{tr(`Select one or more values separated with ${sep}, use ${key} to finish`, `输入一个或多个值，用 ${sep} 分隔，按 ${key} 完成`)}</span>
        <button type="button" className="btn btn-link" onClick={finish}>{tr('Apply', '应用')}</button>
      </div>
    </Popup>
  );
}
