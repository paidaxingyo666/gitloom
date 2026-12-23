/**
 * 页签条。Islands 主题下三种页签共用同一种胶囊外观（没有下划线）：
 * tool 工具窗口头、editor 编辑区、dialog 对话框。
 */
import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { tr } from '@/i18n';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { MenuButtonPopup, openContextMenu } from './Menu';
import type { MenuEntry } from './menuModel';
import './Tabs.css';
import { tip } from './Tooltip';
import { cx } from './util';

export interface TabItem {
  id: string;
  title: string;
  icon?: string;
  tooltip?: ReactNode;
  closable?: boolean;
  /** 预览标签。 */
  italic?: boolean;
  /** 文件状态色等，传 CSS 变量，例如 `var(--fs-modified)`。 */
  color?: string;
  /** 标题后的角标。 */
  badge?: ReactNode;
}

export interface TabsProps {
  tabs: TabItem[];
  active: string | null;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  /** 把 from 移到 to 的位置；给出后可拖动排序。 */
  onReorder?: (from: number, to: number) => void;
  contextMenu?: (tab: TabItem) => MenuEntry[];
  onDoubleClick?: (tab: TabItem) => void;
  variant?: 'tool' | 'editor' | 'dialog';
  /**
   * 所在面板是否持有焦点，决定选中色。省略时由 CSS 判断：最近的 `[data-tool-window]` 或
   * `[data-editor-area]` 内含焦点即为激活。
   */
  focused?: boolean;
  /** 页签之后的内容（例如新建按钮）。 */
  trailing?: ReactNode;
  label?: string;
  className?: string;
  style?: CSSProperties;
}

export function Tabs({ tabs, active, onSelect, onClose, onReorder, contextMenu, onDoubleClick, variant = 'tool', focused, trailing, label, className, style }: TabsProps) {
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const suppressClick = useRef(false);

  useLayoutEffect(() => {
    const el = strip.current!;
    const measure = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs]);

  useLayoutEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>('[aria-selected=true]');
    const box = strip.current!;
    if (!el) return;
    if (el.offsetLeft < box.scrollLeft) box.scrollLeft = el.offsetLeft;
    else if (el.offsetLeft + el.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = el.offsetLeft + el.offsetWidth - box.clientWidth;
  }, [active, tabs, overflow]);

  const onKeyDown = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === active);
    const to =
      e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
    if (to === null || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    onSelect(next.id);
    strip.current!.querySelector<HTMLElement>(`[data-tab="${CSS.escape(next.id)}"]`)?.focus();
  };

  const startDrag = (e: ReactPointerEvent<HTMLElement>, tab: TabItem) => {
    suppressClick.current = false;
    if (!onReorder || e.button !== 0 || (e.target as Element).closest('button')) return;
    const { clientX, pointerId } = e;
    const box = strip.current!;
    let index = tabs.findIndex((t) => t.id === tab.id);
    let active = false;
    // 监听整条页签而不是单个页签：重排后节点会移动，指针捕获挂在父元素上才稳定。
    const move = (m: PointerEvent) => {
      if (m.pointerId !== pointerId) return;
      if (!active) {
        if (Math.abs(m.clientX - clientX) < 6) return;
        active = true;
        box.setPointerCapture(pointerId);
        setDragging(tab.id);
      }
      const kids = [...box.querySelectorAll<HTMLElement>('[data-tab]')];
      const mine = kids[index].getBoundingClientRect();
      const next = kids[index + 1]?.getBoundingClientRect();
      const prev = kids[index - 1]?.getBoundingClientRect();
      // 越过相邻页签中线（按自身宽度修正）才交换，宽窄不一时不会来回抖动。
      if (next && m.clientX > Math.max(next.left + next.width / 2, mine.left + next.width)) {
        onReorder(index, index + 1);
        index++;
      } else if (prev && m.clientX < Math.min(prev.left + prev.width / 2, mine.right - prev.width)) {
        onReorder(index, index - 1);
        index--;
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      suppressClick.current = active;
      setDragging(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const stop = tabs.some((t) => t.id === active) ? active : tabs[0]?.id;
  return (
    <div className={cx('tabs', `tabs-${variant}`, focused === true && 'tabs-focused', focused === false && 'tabs-unfocused', className)} style={style}>
      <div
        ref={strip}
        role="tablist"
        aria-label={label}
        className="tabs-strip no-scrollbar"
        onKeyDown={onKeyDown}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            data-tab={t.id}
            aria-selected={t.id === active}
            tabIndex={t.id === stop ? 0 : -1}
            className={cx('tab', t.id === active && 'tab-selected', dragging === t.id && 'tab-dragging')}
            {...tip(t.tooltip)}
            onPointerDown={(e) => startDrag(e, t)}
            onMouseDown={(e) => {
              // 按下即切换，与 IDEA 一致；中键留给关闭并阻止自动滚动。
              if (e.button === 0 && !(e.target as Element).closest('button')) onSelect(t.id);
              else if (e.button === 1) e.preventDefault();
            }}
            onClick={() => (suppressClick.current = false)}
            onAuxClick={(e) => {
              if (e.button !== 1 || !t.closable) return;
              e.preventDefault();
              onClose?.(t.id);
            }}
            onDoubleClick={(e) => !(e.target as Element).closest('button') && !suppressClick.current && onDoubleClick?.(t)}
            onContextMenu={contextMenu && ((e) => openContextMenu(e, contextMenu(t)))}
          >
            {t.icon && <Icon name={t.icon} />}
            <span className={cx('tab-title', t.italic && 'tab-italic')} style={{ color: t.color }}>
              {t.title}
            </span>
            {t.badge}
            {t.closable && (
              <button
                type="button"
                className="tab-close"
                tabIndex={-1}
                aria-label={tr('Close', '关闭')}
                {...tip(tr('Close', '关闭'))}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose?.(t.id);
                }}
              >
                <Icon name="closeSmall" className="tab-close-normal" />
                <Icon name="closeSmallHovered" className="tab-close-hover" />
              </button>
            )}
          </div>
        ))}
      </div>
      {overflow && <IconButton icon="chevronDown" text={tr('Show Hidden Tabs', '显示隐藏的标签')} active={!!more} dropdown={false} className="tabs-more" onClick={(e) => setMore(more ? null : e.currentTarget)} />}
      {trailing}
      {more && (
        <MenuButtonPopup
          anchor={more}
          placement="bottom-end"
          items={tabs.map((t) => ({ text: t.title, icon: t.icon, checked: t.icon ? undefined : t.id === active, run: () => onSelect(t.id) }))}
          onClose={() => setMore(null)}
        />
      )}
    </div>
  );
}
