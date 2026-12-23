/** 右键菜单与下拉菜单。 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import './Menu.css';
import { Icon } from './Icon';
import { buildMenu, isSelectable, nextRow, typeSelect } from './menuModel';
import type { MenuEntry, MenuRow, MenuRowItem } from './menuModel';
import { openOverlay } from './overlays';
import { anchorElement, Popup } from './Popup';
import type { Anchor } from './Popup';
import { pointRect } from './position';
import type { Placement } from './position';
import { Spinner } from './Progress';
import { hideTooltip, tip } from './Tooltip';
import { cx, isIme } from './util';

export type { MenuEntry } from './menuModel';

const SUBMENU_DELAY = 200;

interface PanelProps {
  entries: MenuEntry[] | (() => MenuEntry[] | Promise<MenuEntry[]>);
  anchor: Anchor;
  placement: Placement;
  gap?: number;
  group: object;
  matchWidth?: boolean;
  label?: string;
  /** 键盘打开时预选第一项。 */
  selectFirst: boolean;
  autoFocus?: boolean;
  onCloseAll: () => void;
  /** 子菜单：← 或 Esc 只关闭自己。 */
  onCloseSelf?: () => void;
}

function useEntries(entries: PanelProps['entries'], version: number): MenuRow[] | null {
  const call = () => (typeof entries === 'function' ? entries() : entries);
  const [first] = useState(call);
  const [rows, setRows] = useState<MenuRow[] | null>(() => (Array.isArray(first) ? buildMenu(first) : null));
  useEffect(() => {
    if (version === 0 && Array.isArray(first)) return;
    let alive = true;
    void Promise.resolve(version === 0 ? first : call())
      .then((e) => alive && setRows(buildMenu(e)))
      .catch(() => alive && setRows([]));
    return () => {
      alive = false;
    };
    // entries 在菜单打开期间视为固定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);
  return rows;
}

function MenuPanel(p: PanelProps) {
  const [version, setVersion] = useState(0);
  const rows = useEntries(p.entries, version);
  const [active, setActive] = useState(-1);
  const [sub, setSub] = useState<{ index: number; keyboard: boolean } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const typed = useRef({ text: '', at: 0 });
  const mouse = useRef({ x: -1, y: -1 });
  const id = useId();

  useEffect(() => () => clearTimeout(timer.current), []);
  const ready = rows !== null;
  useLayoutEffect(() => {
    if (ready && p.selectFirst) setActive(nextRow(rows, -1, 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  useLayoutEffect(() => {
    if (active >= 0) list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const openSub = (index: number, keyboard: boolean) => {
    clearTimeout(timer.current);
    setSub({ index, keyboard });
  };

  const execute = (r: MenuRowItem, index: number) => {
    if (r.disabled) return;
    if (r.submenu) return openSub(index, true);
    if (r.keepOpen) {
      void r.run?.();
      setVersion((v) => v + 1);
      return;
    }
    // 先真正卸载菜单并归还焦点，动作才能拿到正确的上下文。
    flushSync(p.onCloseAll);
    void r.run?.();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!rows || isIme(e.nativeEvent)) return;
    const cur = rows[active];
    const move = (i: number) => {
      setSub(null);
      if (i >= 0) setActive(i);
    };
    switch (e.key) {
      case 'ArrowDown': move(nextRow(rows, active, 1)); break;
      case 'ArrowUp': move(nextRow(rows, active, -1)); break;
      case 'Home': case 'PageUp': move(nextRow(rows, -1, 1)); break;
      case 'End': case 'PageDown': move(nextRow(rows, 0, -1)); break;
      case 'ArrowRight': if (isSelectable(cur) && cur.submenu) openSub(active, true); break;
      case 'ArrowLeft': p.onCloseSelf?.(); break;
      case 'Enter': case ' ': if (isSelectable(cur)) execute(cur, active); break;
      case 'Tab': break;
      default: {
        if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return;
        const t = typed.current;
        t.text = e.timeStamp - t.at > 800 ? e.key : t.text + e.key;
        t.at = e.timeStamp;
        move(typeSelect(rows, active, t.text));
      }
    }
    e.preventDefault();
    // 菜单打开时按键不应再触发全局快捷键。
    e.nativeEvent.stopPropagation();
  };

  const onHover = (e: ReactMouseEvent, i: number, r: MenuRowItem) => {
    // 键盘滚动会在静止的鼠标下触发 mousemove，忽略它。
    if (mouse.current.x === e.clientX && mouse.current.y === e.clientY) return;
    mouse.current = { x: e.clientX, y: e.clientY };
    if (r.disabled) {
      if (active !== -1 && !sub) setActive(-1);
      return;
    }
    if (active !== i) setActive(i);
    if (sub?.index === i) return clearTimeout(timer.current);
    if (active === i && !sub && !r.submenu) return;
    clearTimeout(timer.current);
    // 延迟切换，给鼠标斜向移入子菜单留出时间。
    timer.current = setTimeout(() => {
      setSub(r.submenu ? { index: i, keyboard: false } : null);
      if (!r.submenu) list.current?.focus({ preventScroll: true });
    }, SUBMENU_DELAY);
  };

  const gutter = !!rows?.some((r) => r.kind === 'item' && (r.icon || r.checked !== undefined));
  const subRow = sub && (rows?.[sub.index] as MenuRowItem | undefined);
  return (
    <Popup
      anchor={p.anchor}
      placement={p.placement}
      gap={p.gap}
      group={p.group}
      matchWidth={p.matchWidth}
      autoFocus={p.autoFocus}
      className="menu"
      role="presentation"
      onClose={(r) => (r === 'escape' && p.onCloseSelf ? p.onCloseSelf() : p.onCloseAll())}
    >
      <div
        ref={list}
        className="menu-list"
        role="menu"
        aria-label={p.label}
        tabIndex={-1}
        data-autofocus
        aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        onMouseLeave={() => {
          mouse.current = { x: -1, y: -1 };
          if (!sub) {
            clearTimeout(timer.current);
            setActive(-1);
          }
        }}
      >
        {!rows && (
          <div className="menu-loading">
            <Spinner /> {tr('Loading…', '正在加载…')}
          </div>
        )}
        {rows?.length === 0 && <div className="menu-loading">{tr('Nothing here', '无可用操作')}</div>}
        {rows?.map((r, i) =>
          r.kind === 'separator' ? (
            <div key={i} role="separator" className="menu-sep" />
          ) : r.kind === 'header' ? (
            <div key={i} role="presentation" className={cx('menu-header', i > 0 && 'menu-header-line')}>
              {r.text}
            </div>
          ) : (
            <div
              key={i}
              id={`${id}-${i}`}
              data-index={i}
              role={r.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
              aria-checked={r.checked}
              aria-disabled={r.disabled || undefined}
              aria-haspopup={r.submenu ? 'menu' : undefined}
              aria-expanded={r.submenu ? sub?.index === i : undefined}
              className={cx('menu-item', (sub ? sub.index : active) === i && 'menu-item-active', r.disabled && 'menu-item-disabled')}
              {...tip(r.hint, { placement: 'right-start' })}
              onMouseMove={(e) => onHover(e, i, r)}
              onClick={() => execute(r, i)}
            >
              {gutter && (
                <span className={cx('menu-icon', r.icon && r.checked && 'menu-icon-checked')}>
                  {r.icon ? <Icon name={r.icon} disabled={r.disabled} /> : r.checked ? <Icon name="checked" disabled={r.disabled} /> : null}
                </span>
              )}
              <span className="menu-text">{r.text}</span>
              {r.trailing && <span className="menu-trailing">{r.trailing}</span>}
              {r.shortcut && <span className="menu-shortcut">{r.shortcut}</span>}
              {r.submenu && <Icon name="chevronRight" className="menu-chevron" disabled={r.disabled} />}
            </div>
          ),
        )}
      </div>
      {sub && subRow?.submenu && (
        <MenuPanel
          key={sub.index}
          entries={subRow.submenu}
          anchor={list.current?.querySelector(`[data-index="${sub.index}"]`) ?? null}
          placement="right-start"
          gap={2}
          group={p.group}
          label={subRow.text}
          selectFirst={sub.keyboard}
          onCloseAll={p.onCloseAll}
          onCloseSelf={() => {
            setSub(null);
            setActive(sub.index);
          }}
        />
      )}
    </Popup>
  );
}

export interface MenuOptions {
  placement?: Placement;
  gap?: number;
  matchWidth?: boolean;
  label?: string;
  /** 打开后预选第一项（键盘触发时用）。 */
  selectFirst?: boolean;
  onClose?: () => void;
}

interface NestedOptions {
  /** 所在弹窗的分组：点击菜单不会关闭弹窗。 */
  group?: object;
  /** 按 ← 或 Esc 时只关闭菜单本身。 */
  onBack?: () => void;
  /** 为 false 时焦点留在原处（悬停打开的菜单）。 */
  autoFocus?: boolean;
}

/** 声明式菜单：由打开状态的组件直接渲染。 */
export function MenuButtonPopup({ anchor, items, onClose, placement = 'bottom-start', gap = 2, ...o }: MenuOptions & NestedOptions & { anchor: Anchor; items: PanelProps['entries']; onClose: () => void }) {
  const [own] = useState(() => ({}));
  const group = o.group ?? own;
  useEffect(hideTooltip, []);
  return <MenuPanel entries={items} anchor={anchor} placement={placement} gap={gap} group={group} matchWidth={o.matchWidth} label={o.label} selectFirst={o.selectFirst ?? false} autoFocus={o.autoFocus} onCloseAll={onClose} onCloseSelf={o.onBack} />;
}

let current: { anchor: Element | null; close: () => void } | null = null;

/** 在锚点处打开菜单；同一锚点再次调用则关闭。返回关闭函数。 */
export function openMenuAt(anchor: Anchor, items: PanelProps['entries'], opts: MenuOptions = {}): () => void {
  const el = anchorElement(anchor);
  const again = !!current && !!el && current.anchor === el;
  current?.close();
  if (again) return () => {};
  const closeOverlay = openOverlay(() => <MenuButtonPopup {...opts} anchor={anchor} items={items} onClose={close} />);
  const self = { anchor: el, close };
  function close() {
    if (current !== self) return;
    current = null;
    closeOverlay();
    opts.onClose?.();
  }
  current = self;
  return close;
}

export function closeMenu() {
  current?.close();
}

/** 右键菜单。鼠标触发以指针定位；键盘触发（Shift+F10、菜单键）以元素定位。 */
export function openContextMenu(e: ReactMouseEvent | MouseEvent, items: PanelProps['entries'], opts: MenuOptions = {}): () => void {
  e.preventDefault();
  e.stopPropagation();
  const byKeyboard = e.clientX === 0 && e.clientY === 0;
  if (byKeyboard) {
    const r = (e.target as Element).getBoundingClientRect();
    return openMenuAt({ left: r.left + 16, top: r.top, right: r.left + 16, bottom: Math.min(r.bottom, r.top + 24) }, items, { selectFirst: true, gap: 0, ...opts });
  }
  // 偏移 1px，避免松开右键时立即落在第一项上。
  return openMenuAt(pointRect(e.clientX + (isMac ? 0 : 1), e.clientY + 1), items, { gap: 0, ...opts });
}
