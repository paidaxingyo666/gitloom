/** 弹窗内的虚拟滚动列表，供 ListPopup、Select、ComboBox 共用。 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode, Ref } from 'react';
import { isWindows } from '@/platform';
import { Highlighted } from './Highlighted';
import { Icon } from './Icon';
import './ListPopup.css';
import type { Range } from './matcher';
import { tip } from './Tooltip';
import { cx } from './util';

export interface ListItem<T> {
  value: T;
  text: string;
  icon?: string;
  /** 自定义图标节点（头像、色块等），优先于 icon。 */
  iconNode?: ReactNode;
  /** 紧跟文字的灰色说明。 */
  secondary?: string;
  /** secondary 是路径：放不下时省略中间，保留最能区分的末级目录。 */
  secondaryIsPath?: boolean;
  /** 右对齐的灰色文字。 */
  trailing?: ReactNode;
  tooltip?: ReactNode;
  disabled?: boolean;
  /** 勾选标记。 */
  checked?: boolean;
  bold?: boolean;
  /** 此项之前的分隔线；字符串则为带标题的分组。 */
  separatorAbove?: boolean | string;
  /** 参与搜索的文字，默认 text。 */
  searchText?: string;
  /** 子步骤：选中后在右侧展开。 */
  children?: ListItem<T>[] | (() => ListItem<T>[]);
}

export interface ShownItem<T> {
  item: ListItem<T>;
  ranges?: Range[];
}

const ROW = 24;
const SEP = 9;
const TITLE = 26;

const heightOf = (i: ListItem<unknown>, first: boolean) => ROW + (typeof i.separatorAbove === 'string' ? TITLE : i.separatorAbove && !first ? SEP : 0);

export interface PopupListProps<T> {
  items: ShownItem<T>[];
  active: number;
  onActive: (i: number, by: 'mouse') => void;
  onPick: (i: number, e: MouseEvent) => void;
  maxRows?: number;
  id: string;
  label?: string;
  empty?: ReactNode;
  /** 用来估算宽度的全部项；过滤时传未过滤的列表，宽度就不会随输入跳动。 */
  sizeItems?: ListItem<T>[];
  ref?: Ref<HTMLDivElement>;
}

export function PopupList<T>({ items, active, onActive, onPick, maxRows = 20, id, label, empty, sizeItems, ref }: PopupListProps<T>) {
  const box = useRef<HTMLDivElement | null>(null);
  const [scroll, setScroll] = useState({ top: 0, height: maxRows * ROW });
  const mouse = useRef({ x: -1, y: -1 });
  const offsets = useMemo(() => {
    const o = [0];
    items.forEach((s, i) => o.push(o[i] + heightOf(s.item, i === 0)));
    return o;
  }, [items]);
  const total = offsets[items.length];
  const icons = useMemo(() => items.some((s) => s.item.icon || s.item.iconNode || s.item.checked !== undefined), [items]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || active < 0 || active >= items.length) return;
    const bottom = offsets[active + 1];
    const top = active === 0 ? 0 : bottom - ROW;
    const view = el.clientHeight || maxRows * ROW;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + view) el.scrollTop = bottom - view;
    if (el.scrollTop !== scroll.top || view !== scroll.height) setScroll({ top: el.scrollTop, height: view });
    // 仅在活动项或内容变化时滚动，用户滚动时不干预
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, offsets]);

  const find = (y: number) => {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (offsets[m + 1] <= y) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  const from = Math.max(0, find(scroll.top) - 4);
  const to = Math.min(items.length, find(scroll.top + scroll.height) + 5);

  return (
    <div
      ref={(el) => {
        box.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      id={id}
      role="listbox"
      aria-label={label}
      className="plist"
      style={{ maxHeight: maxRows * ROW }}
      onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      // 焦点始终在搜索框或触发控件上。
      onMouseDown={(e) => e.preventDefault()}
    >
      {items.length === 0 && empty && <div className="plist-empty">{empty}</div>}
      <PlistSizer items={sizeItems ?? items.map((s) => s.item)} scrolls={total > maxRows * ROW} />
      <div className="plist-inner" style={{ height: total }}>
        {items.slice(from, to).map(({ item, ranges }, k) => {
          const i = from + k;
          return (
            <div key={i} className="plist-slot" role="presentation" style={{ top: offsets[i] }}>
              {typeof item.separatorAbove === 'string' ? (
                <div className={cx('plist-title', i > 0 && 'plist-title-line')}>{item.separatorAbove}</div>
              ) : (
                item.separatorAbove && i > 0 && <div className="plist-sep" />
              )}
              <div
                id={`${id}-${i}`}
                role="option"
                aria-selected={active === i}
                aria-disabled={item.disabled || undefined}
                aria-setsize={items.length}
                aria-posinset={i + 1}
                className={cx('plist-row', active === i && 'plist-active', item.disabled && 'plist-disabled')}
                {...tip(item.tooltip, { placement: 'right-start' })}
                onMouseMove={(e) => {
                  if (mouse.current.x === e.clientX && mouse.current.y === e.clientY) return;
                  mouse.current = { x: e.clientX, y: e.clientY };
                  if (!item.disabled && active !== i) onActive(i, 'mouse');
                }}
                onClick={(e) => !item.disabled && onPick(i, e)}
              >
                {icons && <span className="plist-icon">{item.iconNode ?? (item.icon ? <Icon name={item.icon} disabled={item.disabled} /> : item.checked ? <Icon name="checked" /> : null)}</span>}
                <span className={cx('plist-text', item.bold && 'plist-bold', item.secondaryIsPath && 'plist-with-path')}>
                  {item.secondaryIsPath ? <span className="plist-name"><Highlighted text={item.text} ranges={ranges} /></span> : <Highlighted text={item.text} ranges={ranges} />}
                  {item.secondary && (item.secondaryIsPath ? <PathText path={item.secondary} /> : <span className="plist-secondary">{item.secondary}</span>)}
                </span>
                {item.trailing && <span className="plist-trailing">{item.trailing}</span>}
                {item.children && <Icon name="chevronRight" className="plist-chevron" />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PathText({ path }: { path: string }) {
  const at = Math.max(0, path.lastIndexOf('/'), isWindows ? path.lastIndexOf('\\') : 0);
  return (
    <span className="plist-secondary plist-path">
      <span>{path.slice(0, at)}</span>
      <span>{path.slice(at)}</span>
    </span>
  );
}

/** 虚拟列表的行是绝对定位的，用最长的几项撑出自然宽度，避免滚动时宽度跳动。 */
function PlistSizer<T>({ items, scrolls }: { items: ListItem<T>[]; scrolls: boolean }) {
  const longest = useMemo(() => {
    // CJK 字符约为拉丁字符的两倍宽。
    const len = (s: string) => s.length + (s.match(/[\u2e80-\uffff]/g)?.length ?? 0);
    const width = (i: ListItem<T>) => len(i.text) + len(i.secondary ?? '') + (typeof i.trailing === 'string' ? len(i.trailing) + 3 : 0);
    let top: { item: ListItem<T>; w: number }[] = [];
    for (const item of items) {
      const w = width(item);
      if (top.length < 3 || w > top[2].w) top = [...top, { item, w }].sort((a, b) => b.w - a.w).slice(0, 3);
    }
    return top.map((t) => t.item);
  }, [items]);
  return (
    <div className={cx('plist-sizer', scrolls && 'plist-sizer-scroll')} aria-hidden>
      {longest.map((i, k) => (
        <div key={k} className="plist-row">
          <span className="plist-icon" />
          <span className="plist-text">
            {i.text}
            {i.secondary && <span className="plist-secondary">{i.secondary}</span>}
          </span>
          {i.trailing && <span className="plist-trailing">{i.trailing}</span>}
          {i.children && <span className="plist-chevron plist-icon" />}
        </div>
      ))}
    </div>
  );
}

/** 从 from 沿 dir 移动 step 个可用项；到头不循环时返回边界。 */
export function moveActive(items: ShownItem<unknown>[], from: number, dir: 1 | -1, step = 1, wrap = true): number {
  const n = items.length;
  const usable = (i: number) => !items[i].item.disabled;
  if (!n) return -1;
  if (step === 1) {
    for (let k = 1; k <= n; k++) {
      let i = (from < 0 && dir < 0 ? n : from) + dir * k;
      if (i < 0 || i >= n) {
        if (!wrap) return from;
        i = ((i % n) + n) % n;
      }
      if (usable(i)) return i;
    }
    return -1;
  }
  let i = Math.max(0, Math.min(n - 1, from + dir * step));
  while (i >= 0 && i < n && !usable(i)) i += dir;
  if (i < 0 || i >= n) return moveActive(items, dir > 0 ? n : -1, dir > 0 ? -1 : 1, 1, false);
  return i;
}
