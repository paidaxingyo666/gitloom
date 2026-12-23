/** IDEA 的 JBPopup 列表：标题、快速搜索、分组、子步骤、右侧附加文字。 */
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { Icon } from './Icon';
import './ListPopup.css';
import { match } from './matcher';
import { openOverlay } from './overlays';
import { anchorElement, Popup } from './Popup';
import type { Anchor } from './Popup';
import { moveActive, PopupList } from './PopupList';
import type { ListItem, ShownItem } from './PopupList';
import type { Placement } from './position';
import { PLAIN_INPUT } from './TextField';
import { cx, isIme } from './util';

export type { ListItem } from './PopupList';

export interface ListPopupProps<T> {
  title?: string;
  items: ListItem<T>[] | (() => Promise<ListItem<T>[]>);
  /** 开始输入后改为在这组平铺的条目中搜索（子菜单里的内容也能直接搜到）。 */
  searchItems?: ListItem<T>[];
  anchor?: Anchor;
  placement?: Placement;
  gap?: number;
  matchWidth?: boolean;
  /** 初始选中项。 */
  selected?: T;
  /** 始终显示搜索框；默认只在键入后出现。 */
  searchField?: boolean;
  searchPlaceholder?: string;
  /** 关闭快速搜索。 */
  noSearch?: boolean;
  /** 底部灰色提示条。 */
  ad?: ReactNode;
  emptyText?: string;
  maxRows?: number;
  minWidth?: number;
  className?: string;
  /** 高亮项变化时调用，可用于即时预览。 */
  onActive?: (value: T) => void;
  onChoose: (value: T, item: ListItem<T>) => void;
  onClose: () => void;
  /** 子列表内部使用。 */
  group?: object;
  onBack?: () => void;
}

export function filterItems<T>(items: ListItem<T>[], query: string): ShownItem<T>[] {
  if (!query.trim()) return items.map((item) => ({ item }));
  const out: ShownItem<T>[] = [];
  let title: string | undefined;
  let emitted: string | undefined;
  for (const item of items) {
    if (typeof item.separatorAbove === 'string') title = item.separatorAbove;
    else if (item.separatorAbove) title = undefined;
    const m = match(query, item.text) ?? (item.searchText ? match(query, item.searchText) && { ranges: [] } : null);
    if (!m) continue;
    // 分组标题跟着组内第一个命中项走，纯分隔线在过滤时没有意义。
    const separatorAbove = title !== emitted ? title : undefined;
    emitted = title;
    out.push({ item: { ...item, separatorAbove }, ranges: m.ranges });
  }
  return out;
}

export function ListPopup<T>(p: ListPopupProps<T>) {
  const [ownGroup] = useState(() => ({}));
  const group = p.group ?? ownGroup;
  const [loaded, setLoaded] = useState<ListItem<T>[] | null>(() => (Array.isArray(p.items) ? p.items : null));
  const items = Array.isArray(p.items) ? p.items : loaded;
  const [query, setQuery] = useState('');
  const pool = query.trim() ? (p.searchItems ?? items) : items;
  const shown = useMemo(() => filterItems(pool ?? [], query), [pool, query]);
  const [active, setActive] = useState(-1);
  const [sub, setSub] = useState<{ index: number; items: ListItem<T>[] } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (typeof p.items !== 'function') return;
    let alive = true;
    void p.items().then(
      (i) => alive && setLoaded(i),
      () => alive && setLoaded([]),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const started = useRef(false);
  // StrictMode 会重复执行下面的副作用，重新挂载时须再次定位到初始选中项。
  useLayoutEffect(() => () => void (started.current = false), []);
  useLayoutEffect(() => {
    setSub(null);
    if (!started.current && !query) {
      if (!items) return;
      started.current = true;
      const i = p.selected === undefined ? -1 : shown.findIndex((s) => s.item.value === p.selected);
      setActive(i >= 0 ? i : moveActive(shown, -1, 1));
      return;
    }
    // 过滤后选中得分最高的一项。
    let best = -1;
    let score = -Infinity;
    shown.forEach((s, i) => {
      const m = s.item.disabled ? null : match(query, s.item.text);
      if (m && m.score > score) [best, score] = [i, m.score];
    });
    setActive(best >= 0 ? best : moveActive(shown, -1, 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, items]);

  const activeItem = shown[active]?.item;
  const highlighted = useRef(activeItem);
  useLayoutEffect(() => {
    if (highlighted.current === activeItem) return;
    const first = !highlighted.current;
    highlighted.current = activeItem;
    // 打开时定位到初始项不算用户的选择。
    if (activeItem && !first) p.onActive?.(activeItem.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeItem]);

  const pick = (i: number) => {
    const item = shown[i]?.item;
    if (!item || item.disabled) return;
    if (item.children) return setSub({ index: i, items: typeof item.children === 'function' ? item.children() : item.children });
    p.onChoose(item.value, item);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isIme(e.nativeEvent)) return;
    const page = Math.max(1, (p.maxRows ?? 20) - 1);
    const mod = isMac ? e.metaKey || e.altKey : e.ctrlKey;
    const caretFree = query === '' || mod;
    const first = () => setActive(moveActive(shown, -1, 1));
    const last = () => setActive(moveActive(shown, shown.length, -1));
    switch (e.key) {
      case 'ArrowDown': if (mod) last(); else setActive(moveActive(shown, active, 1)); break;
      case 'ArrowUp': if (mod) first(); else setActive(moveActive(shown, active, -1)); break;
      case 'PageDown': setActive(moveActive(shown, active, 1, page)); break;
      case 'PageUp': setActive(moveActive(shown, active, -1, page)); break;
      case 'Home': if (!caretFree) return; first(); break;
      case 'End': if (!caretFree) return; last(); break;
      case 'n': case 'p':
        // macOS 的 ⌃N / ⌃P 等同上下方向键。
        if (!isMac || !e.ctrlKey) return;
        setActive(moveActive(shown, active, e.key === 'n' ? 1 : -1));
        break;
      case 'ArrowRight': if (query && !shown[active]?.item.children) return; if (shown[active]?.item.children) pick(active); break;
      case 'ArrowLeft': if (query || !p.onBack) return; p.onBack(); break;
      case 'Enter': pick(active); break;
      case 'Tab': break;
      case 'Escape': if (query) setQuery(''); else if (p.onBack) p.onBack(); else return; break;
      default: return;
    }
    e.preventDefault();
    e.nativeEvent.stopPropagation();
  };

  return (
    <Popup
      anchor={p.anchor}
      placement={p.placement}
      gap={p.gap ?? 2}
      matchWidth={p.matchWidth}
      group={group}
      className={cx('lpopup', p.className)}
      style={{ minWidth: p.minWidth }}
      aria-label={p.title}
      onClose={(r) => (r === 'escape' && p.onBack ? p.onBack() : p.onClose())}
    >
      <div ref={root} className="lpopup-body" onKeyDown={onKeyDown}>
        {p.title && <div className="lpopup-title">{p.title}</div>}
        <div className={cx('lpopup-search', !p.searchField && !query && 'lpopup-search-hidden')}>
          <Icon name="search" />
          <input
            {...PLAIN_INPUT}
            data-autofocus
            role="combobox"
            aria-expanded
            aria-controls={id}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
            aria-label={p.searchPlaceholder ?? p.title ?? tr('Search', '搜索')}
            placeholder={p.searchPlaceholder}
            readOnly={p.noSearch}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
        </div>
        <PopupList
          id={id}
          label={p.title}
          items={shown}
          sizeItems={items ?? undefined}
          active={sub ? sub.index : active}
          maxRows={p.maxRows}
          empty={items ? (p.emptyText ?? tr('Nothing to show', '无内容')) : tr('Loading…', '正在加载…')}
          onActive={(i) => {
            setActive(i);
            if (sub && sub.index !== i) setSub(null);
          }}
          onPick={pick}
        />
        {p.ad && <div className="lpopup-ad">{p.ad}</div>}
      </div>
      {sub && (
        <ListPopup
          key={sub.index}
          items={sub.items}
          anchor={root.current?.querySelector('.plist-active') ?? null}
          placement="right-start"
          group={group}
          onActive={p.onActive}
          onChoose={p.onChoose}
          onClose={p.onClose}
          onBack={() => setSub(null)}
        />
      )}
    </Popup>
  );
}

export type ChooseOptions<T> = Omit<ListPopupProps<T>, 'onChoose' | 'onClose' | 'group' | 'onBack'>;

let current: { anchor: Element | null; close: () => void } | null = null;

/**
 * 弹出列表供用户选择；取消得到 undefined。同一锚点再次调用会关闭已打开的列表。
 * `const branch = await choose({ title: tr('Select Branch', '选择分支'), items, anchor })`
 */
export function choose<T>(opts: ChooseOptions<T>): Promise<T | undefined> {
  const el = anchorElement(opts.anchor);
  const again = !!current && !!el && current.anchor === el;
  current?.close();
  if (again) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const finish = (value?: T) => {
      if (current !== self) return;
      current = null;
      // 同步卸载，保证调用方继续执行时焦点已经归还。
      flushSync(closeOverlay);
      resolve(value);
    };
    const self = { anchor: el, close: () => finish() };
    current = self;
    const closeOverlay = openOverlay(() => <ListPopup {...opts} onChoose={(v) => finish(v)} onClose={() => finish()} />);
  });
}
