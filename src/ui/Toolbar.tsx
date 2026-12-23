/** 工具栏：由动作 id 或自定义项驱动；放不下的项收进溢出菜单。 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { runAction } from '@/actions/registry';
import { tr } from '@/i18n';
import { refreshActions, useActionViews } from './actionView';
import type { ActionView } from './actionView';
import { IconButton } from './Button';
import { MenuButtonPopup } from './Menu';
import type { MenuEntry } from './menuModel';
import './Toolbar.css';
import { cx } from './util';

export interface ToolbarActionItem {
  action: string;
  /** 覆盖图标 / 文案。 */
  icon?: string;
  text?: string;
  showText?: boolean;
  /** 禁用时隐藏。 */
  hideWhenDisabled?: boolean;
}

export interface ToolbarButtonItem {
  key?: string;
  icon: string;
  text: string;
  shortcut?: string;
  description?: ReactNode;
  disabled?: boolean;
  checked?: boolean;
  visible?: boolean;
  showText?: boolean;
  run: () => void;
}

/** 弹出菜单组。 */
export interface ToolbarGroupItem {
  key?: string;
  icon: string;
  text: string;
  menu: MenuEntry[] | (() => MenuEntry[]);
  disabled?: boolean;
  visible?: boolean;
  showText?: boolean;
}

export interface ToolbarCustomItem {
  key: string;
  render: ReactNode;
  /** 收进溢出菜单时的替代条目；省略则在溢出时不可达，因此应把这类控件放在前面。 */
  overflow?: MenuEntry;
}

/** 动作 id、'-' 分隔符、动作覆盖、自定义按钮、菜单组或任意节点；假值忽略。 */
export type ToolbarItem = string | ToolbarActionItem | ToolbarButtonItem | ToolbarGroupItem | ToolbarCustomItem | false | null | undefined;

export interface ToolbarProps {
  items: ToolbarItem[];
  vertical?: boolean;
  /** large 为主工具栏 30px 按钮。 */
  size?: 'small' | 'large';
  label?: string;
  className?: string;
  style?: CSSProperties;
  /** 关闭溢出收纳。 */
  noOverflow?: boolean;
}

const idOf = (i: ToolbarItem) => (typeof i === 'string' ? (i === '-' ? null : i) : i && 'action' in i ? i.action : null);

type Shown = { item: Exclude<ToolbarItem, false | null | undefined>; view: ActionView | null; key: string };

/** 过滤不可见项并合并分隔符。 */
export function visibleItems(items: ToolbarItem[], views: Map<string, ActionView | null>): Shown[] {
  const out: Shown[] = [];
  let seps = 0;
  for (const item of items) {
    if (!item) continue;
    if (item === '-') {
      if (out.length && out[out.length - 1].item !== '-') out.push({ item, view: null, key: `sep-${++seps}` });
      continue;
    }
    const id = idOf(item);
    if (id !== null) {
      const view = views.get(id);
      if (!view?.visible) continue;
      if (typeof item === 'object' && 'action' in item && item.hideWhenDisabled && !view.enabled) continue;
      out.push({ item, view, key: id });
    } else if (typeof item === 'object') {
      if ('visible' in item && item.visible === false) continue;
      const it = item as ToolbarButtonItem | ToolbarGroupItem | ToolbarCustomItem;
      out.push({ item, view: null, key: it.key ?? ('text' in it ? it.text : '') });
    }
  }
  while (out.length && out[out.length - 1].item === '-') out.pop();
  return out;
}

function toMenuEntry({ item, view }: Shown): MenuEntry {
  if (item === '-') return '-';
  if (typeof item === 'string') return item;
  if ('action' in item) return { action: item.action, text: item.text, icon: item.icon ?? view?.icon };
  if ('menu' in item) return { text: item.text, icon: item.icon, submenu: item.menu, disabled: item.disabled };
  if ('render' in item) return item.overflow;
  return { text: item.text, icon: item.icon, shortcut: item.shortcut, checked: item.checked, disabled: item.disabled, run: item.run };
}

export function Toolbar({ items, vertical, size = 'small', label, className, style, noOverflow }: ToolbarProps) {
  const ids = useMemo(() => items.map(idOf).filter((x): x is string => x !== null), [items]);
  const views = useActionViews(ids);
  const shown = visibleItems(items, new Map(ids.map((id, i) => [id, views[i]])));
  const root = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState<{ count: number; at: number } | null>(null);
  const [openGroup, setOpenGroup] = useState<{ key: string; el: HTMLElement } | null>(null);
  const [tabStop, setTabStop] = useState(0);
  const signature = shown.map((s) => `${s.key}${typeof s.item === 'object' && 'showText' in s.item && s.item.showText ? (s.view?.text ?? '') : ''}`).join('|');

  useLayoutEffect(() => {
    const el = root.current!;
    if (noOverflow || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const kids = [...el.querySelectorAll<HTMLElement>(':scope > .tb-item')];
      const box = vertical ? el.clientHeight : el.clientWidth;
      const pad = parseFloat(getComputedStyle(el)[vertical ? 'paddingBottom' : 'paddingRight']) || 0;
      const end = (k: HTMLElement) => (vertical ? k.offsetTop + k.offsetHeight : k.offsetLeft + k.offsetWidth);
      const last = kids[kids.length - 1];
      if (!last || end(last) <= box - pad + 0.5) return setCut(null);
      const more = size === 'large' ? 30 : 22;
      let n = kids.length;
      while (n > 0 && end(kids[n - 1]) + more > box - pad) n--;
      const at = n > 0 ? end(kids[n - 1]) : 0;
      setCut((c) => (c && c.count === n && c.at === at ? c : { count: n, at }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [signature, vertical, size, noOverflow]);

  // 整个工具栏只占一个 Tab 停靠点，内部用方向键移动。
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.target as Element).closest('input, textarea, [role=combobox]')) return;
    const [prev, next] = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
    const dir = e.key === next ? 1 : e.key === prev ? -1 : 0;
    if (!dir && e.key !== 'Home' && e.key !== 'End') return;
    const btns = [...root.current!.querySelectorAll<HTMLElement>('button')].filter((b) => getComputedStyle(b).visibility !== 'hidden');
    const i = btns.indexOf(document.activeElement as HTMLElement);
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : (i + dir + btns.length) % btns.length;
    btns[to]?.focus();
    e.preventDefault();
    e.stopPropagation();
  };

  const toggleGroup = (key: string, el: HTMLElement) => setOpenGroup(openGroup?.key === key ? null : { key, el });
  const groupMenu = (): MenuEntry[] => {
    if (openGroup!.key === '\0more') return shown.slice(cut?.count ?? 0).map(toMenuEntry);
    const g = shown.find((s) => s.key === openGroup!.key)?.item as ToolbarGroupItem | undefined;
    return g ? (typeof g.menu === 'function' ? g.menu() : g.menu) : [];
  };

  const firstButton = shown.findIndex((s) => s.item !== '-' && !(typeof s.item === 'object' && 'render' in s.item));
  const stop = tabStop < shown.length && shown[tabStop].item !== '-' ? tabStop : firstButton;

  return (
    <div
      ref={root}
      role="toolbar"
      aria-label={label}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      className={cx('toolbar', vertical && 'toolbar-vertical', size === 'large' && 'toolbar-large', className)}
      style={style}
      onKeyDown={onKeyDown}
    >
      {shown.map((s, i) => {
        const { item, view, key } = s;
        const hidden = !!cut && i >= cut.count;
        const common = { size, tabIndex: i === stop ? 0 : -1, onFocus: () => setTabStop(i) };
        let node: ReactNode;
        if (item === '-') node = <span className="tb-sep" role="separator" />;
        else if (typeof item === 'object' && 'render' in item) node = item.render;
        else if (typeof item === 'object' && 'menu' in item)
          node = (
            <IconButton size={size} tabIndex={common.tabIndex} icon={item.icon} text={item.text} showText={item.showText} disabled={item.disabled} dropdown active={openGroup?.key === key} onClick={(e) => toggleGroup(key, e.currentTarget)} />
          );
        else if (view) {
          const over = typeof item === 'object' ? (item as ToolbarActionItem) : undefined;
          node = (
            <IconButton
              size={size}
              tabIndex={common.tabIndex}
              icon={over?.icon ?? view.icon ?? ''}
              text={over?.text ?? view.text}
              description={view.description}
              shortcut={view.shortcut}
              disabled={!view.enabled}
              checked={view.checked}
              showText={over?.showText ?? !(over?.icon ?? view.icon)}
              onClick={() => {
                runAction(view.id);
                refreshActions();
              }}
            />
          );
        } else {
          const b = item as ToolbarButtonItem;
          node = <IconButton size={size} tabIndex={common.tabIndex} icon={b.icon} text={b.text} description={b.description} shortcut={b.shortcut} disabled={b.disabled} checked={b.checked} showText={b.showText} onClick={b.run} />;
        }
        return (
          <span key={key} className={cx('tb-item', item === '-' && 'tb-item-sep')} style={hidden ? { visibility: 'hidden' } : undefined} aria-hidden={hidden || undefined} onFocus={common.onFocus}>
            {node}
          </span>
        );
      })}
      {cut && (
          <span className="tb-more" style={vertical ? { top: cut.at } : { left: cut.at }}>
            <IconButton
              size={size}
              icon={vertical ? 'moreVertical' : 'moreHorizontal'}
              text={tr('More', '更多')}
              active={openGroup?.key === '\0more'}
              onClick={(e) => toggleGroup('\0more', e.currentTarget)}
            />
          </span>
      )}
      {openGroup && <MenuButtonPopup key={openGroup.key} anchor={openGroup.el} items={groupMenu} onClose={() => setOpenGroup(null)} />}
    </div>
  );
}
