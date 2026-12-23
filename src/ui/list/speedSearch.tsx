/**
 * 快速搜索：在列表/树上直接打字即弹出搜索框。行为同 IDEA 的 SpeedSearchBase：
 * ↑↓ 在匹配项之间循环跳转，Home/End 到首个/最后一个匹配，Esc 关闭，
 * Enter/←/→/PageUp/PageDown 关闭后仍作用于列表，Mod+A 选中全部匹配。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { Icon } from '@/ui/Icon';
import { speedSearchMatcher, type Matcher } from './matcher';

export interface SpeedSearchOptions {
  /** 可聚焦的容器；搜索框渲染在它内部并浮在其上沿。 */
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  count: number;
  /** 该行参与搜索的文本；undefined 表示不参与。 */
  getText: (index: number) => string | undefined;
  /** 当前行，没有时为 -1。 */
  current: () => number;
  onSelect: (index: number) => void;
  onSelectAll?: (rows: number[]) => void;
}

export interface SpeedSearch {
  /** 用于各行高亮；未打开时为 null。 */
  matcher: Matcher | null;
  isOpen: boolean;
  /** 在容器的 onKeyDown 里最先调用；返回 true 表示已处理，调用方不应再处理该键。 */
  handleKeyDown: (e: KeyboardEvent) => boolean;
  /** 在容器的 onBlur 里调用。 */
  handleBlur: (related: EventTarget | null) => void;
  open: (initial?: string) => void;
  close: () => void;
  /** 渲染到容器内部。 */
  box: ReactNode;
}

/** 从 from 开始循环查找下一个匹配行；dir 为 -1 时反向。找不到返回 -1。 */
export function findMatch(count: number, getText: (i: number) => string | undefined, m: Matcher, from: number, dir: 1 | -1): number {
  for (let k = 0; k < count; k++) {
    const i = (((from + k * dir) % count) + count) % count;
    const t = getText(i);
    if (t !== undefined && m.matches(t)) return i;
  }
  return -1;
}

const isPrintable = (e: KeyboardEvent) => e.key.length === 1 && !e.ctrlKey && !e.metaKey && (!e.altKey || isMac) && e.key !== ' ';
const isIme = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229;

export function useSpeedSearch(opts: SpeedSearchOptions): SpeedSearch {
  const [text, setText] = useState<string | null>(null);
  const [miss, setMiss] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef(opts);
  latest.current = opts;
  const textRef = useRef(text);
  textRef.current = text;
  const matcher = useMemo(() => (text === null ? null : speedSearchMatcher(text)), [text]);

  const update = useCallback((value: string) => {
    setText(value);
    textRef.current = value;
    const o = latest.current;
    const m = speedSearchMatcher(value);
    if (!m) return setMiss(false);
    const hit = findMatch(o.count, o.getText, m, Math.max(0, o.current()), 1);
    setMiss(hit < 0);
    if (hit >= 0) o.onSelect(hit);
  }, []);

  const open = useCallback(
    (initial = '') => {
      if (textRef.current === null) update(initial);
      input.current?.focus({ preventScroll: true });
    },
    [update],
  );

  const close = useCallback(() => {
    if (textRef.current === null) return;
    const hadFocus = document.activeElement === input.current;
    textRef.current = null;
    setText(null);
    setMiss(false);
    if (hadFocus) latest.current.rootRef.current?.focus({ preventScroll: true });
  }, []);

  const jump = (from: number, dir: 1 | -1) => {
    const o = latest.current;
    const m = speedSearchMatcher(textRef.current ?? '');
    if (!m || !o.count) return;
    const hit = findMatch(o.count, o.getText, m, from, dir);
    if (hit >= 0) o.onSelect(hit);
  };

  const handleKeyDown = (e: KeyboardEvent): boolean => {
    const o = latest.current;
    if (!o.enabled) return false;
    if (textRef.current === null) {
      const el = e.target as HTMLElement;
      if (el !== o.rootRef.current && el.closest('input, textarea, select, [contenteditable=true]')) return false;
      if (isIme(e)) {
        // 输入法开始组字：先让输入框获得焦点，组字内容直接进入框内。
        open();
        return true;
      }
      const find = e.code === 'KeyF' && (isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey;
      if (!find && !isPrintable(e)) return false;
      if (e.code.startsWith('Numpad') && /^[-+*/]$/.test(e.key)) return false;
      e.preventDefault();
      open(find || e.key === '\\' ? '' : e.key);
      return true;
    }
    if (isIme(e)) return true;
    const cur = o.current();
    switch (e.key) {
      case 'ArrowDown':
        jump(cur + 1, 1);
        break;
      case 'ArrowUp':
        jump(cur < 0 ? o.count - 1 : cur - 1, -1);
        break;
      case 'Home':
        jump(0, 1);
        break;
      case 'End':
        jump(o.count - 1, -1);
        break;
      case 'Escape':
        close();
        break;
      case 'Enter':
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'PageUp':
      case 'PageDown':
        close();
        return false;
      case 'Backspace':
        if (textRef.current.length > 1) return true;
        close();
        break;
      default:
        if (e.code === 'KeyA' && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && o.onSelectAll) {
          const m = speedSearchMatcher(textRef.current);
          const rows: number[] = [];
          if (m)
            for (let i = 0; i < o.count; i++) {
              const t = o.getText(i);
              if (t !== undefined && m.matches(t)) rows.push(i);
            }
          if (rows.length) o.onSelectAll(rows);
          break;
        }
        return true;
    }
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  const handleBlur = (related: EventTarget | null) => {
    if (textRef.current !== null && !latest.current.rootRef.current?.contains(related as Node | null)) {
      textRef.current = null;
      setText(null);
    }
  };

  const box = text === null ? null : <Box ref_={input} rootRef={opts.rootRef} text={text} miss={miss} onChange={update} />;
  return { matcher, isOpen: text !== null, handleKeyDown, handleBlur, open, close, box };
}

function Box(p: { ref_: RefObject<HTMLInputElement | null>; rootRef: RefObject<HTMLElement | null>; text: string; miss: boolean; onChange: (v: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const i = p.ref_.current!;
    i.focus({ preventScroll: true });
    i.setSelectionRange(i.value.length, i.value.length);
    // 浮在列表上沿之外；上方没有空间时压在列表顶部。祖先带 transform 时 fixed 的参照会变，按实测差值修正。
    const place = () => {
      const el = box.current!;
      const r = p.rootRef.current!.getBoundingClientRect();
      el.style.left = `${r.left}px`;
      el.style.top = `${r.top}px`;
      const h = el.offsetHeight;
      const got = el.getBoundingClientRect();
      const wantTop = r.top - h >= 0 ? r.top - h : r.top;
      el.style.left = `${r.left + (r.left - got.left) + 4}px`;
      el.style.top = `${r.top + (wantTop - got.top)}px`;
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
    // 仅在出现时定位与聚焦。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={box} className={p.miss ? 'ss-box ss-miss' : 'ss-box'} data-no-select onMouseDown={(e) => e.stopPropagation()}>
      <Icon name="search" />
      <span className="ss-field">
        <span className="ss-mirror" aria-hidden>
          {p.text || ' '}
        </span>
        <input
          ref={p.ref_}
          size={1}
          value={p.text}
          aria-label={tr('Speed Search', '快速搜索')}
          aria-invalid={p.miss || undefined}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={(e) => p.onChange(e.target.value)}
        />
      </span>
    </div>
  );
}
