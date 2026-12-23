import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { registerActions } from '@/actions/registry';
import { tr } from '@/i18n';
import { IconButton, cx, openMenuAt } from '@/ui';
import { Logo } from '../Logo';
import { mainMenu, useMenuMode } from '../menu';

/**
 * Windows 主菜单：点汉堡按钮后菜单栏横向展开，临时盖住工具栏左侧；
 * 悬停或左右键切换菜单，Esc 或点别处收起。单按 Alt 或 Alt+\ 也能打开。
 * 另外两种显示方式（并入工具栏、独立一行）下菜单栏常驻，不再需要汉堡按钮。
 */
export function MainMenuButton() {
  const fixed = useMenuMode() !== 'hamburger';
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const closing = useRef<(() => void) | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [menus, setMenus] = useState<ReturnType<typeof mainMenu>>([]);

  const collapse = useCallback(() => {
    const close = closing.current;
    closing.current = null;
    close?.();
    setOpen(false);
    returnTo.current?.focus();
    returnTo.current = null;
  }, []);

  const expand = useCallback((first = 0) => {
    const el = document.activeElement as HTMLElement | null;
    // 菜单动作的上下文（焦点所在面板）在展开前求值。
    returnTo.current = el && el !== document.body ? el : null;
    setMenus(mainMenu());
    setActive(first);
    setOpen(true);
  }, []);

  const drop = useCallback(
    (i: number, keyboard: boolean) => {
      setActive(i);
      const old = closing.current;
      closing.current = null;
      old?.();
      const anchor = bar.current?.querySelectorAll('button')[i];
      if (!anchor) return;
      const close = openMenuAt(anchor, menus[i].items, {
        selectFirst: keyboard,
        label: menus[i].text,
        onClose: () => {
          if (closing.current !== close) return;
          closing.current = null;
          // 选中命令时焦点必须先回到原处，动作随后执行。
          collapse();
        },
      });
      closing.current = close;
    },
    [menus, collapse],
  );

  useEffect(() => {
    if (open) drop(active, false);
    // 仅在展开时打开，之后由 drop 切换
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 下拉菜单通过 portal 渲染，左右键在捕获阶段处理；子菜单内的按键仍归菜单自己。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const panels = document.querySelectorAll('.menu');
      const activeItem = panels[panels.length - 1]?.querySelector('.menu-item-active');
      if (panels.length > 1 && e.key === 'ArrowLeft') return;
      if (e.key === 'ArrowRight' && activeItem?.getAttribute('aria-haspopup')) return;
      e.preventDefault();
      e.stopPropagation();
      drop((active + (e.key === 'ArrowRight' ? 1 : -1) + menus.length) % menus.length, true);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!bar.current?.contains(t) && !t.closest('.menu')) collapse();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [open, active, menus, drop, collapse]);

  useEffect(
    () => registerActions({ id: 'app.mainMenu', text: () => tr('Main Menu', '主菜单'), shortcut: { win: 'Alt+Backslash' }, hidden: true, run: () => expand() }),
    [expand],
  );

  // 单独按下并松开 Alt 打开菜单，是 Windows 惯例。
  useEffect(() => {
    let armed = false;
    const down = (e: globalThis.KeyboardEvent) => (armed = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey && (armed || !e.repeat));
    const up = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Alt' && armed && document.hasFocus()) {
        e.preventDefault();
        if (open) collapse();
        else if ((button.current ?? bar.current)?.offsetParent) expand();
      }
      armed = false;
    };
    const cancel = () => (armed = false);
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('blur', cancel);
    };
  }, [open, expand, collapse]);

  return (
    <>
      <span className="titlebar-logo"><Logo size={20} /></span>
      {!fixed && <IconButton ref={button} size="large" icon="windowsMenu_20" text={tr('Main Menu', '主菜单')} shortcut="Alt+\" active={open} onClick={() => expand()} />}
      {(open || fixed) && (
        <div ref={bar} className={cx('menubar', fixed && 'menubar-fixed')} role="menubar" aria-label={tr('Main Menu', '主菜单')} onKeyDown={(e: KeyboardEvent) => e.key === 'Escape' && collapse()}>
          {(open ? menus : mainMenu()).map((m, i) => (
            <button key={m.id} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open && i === active} tabIndex={-1} className={cx('menubar-item', open && i === active && 'active')} onMouseDown={(e) => e.preventDefault()} onPointerEnter={() => open && i !== active && drop(i, false)} onClick={() => (!open ? expand(i) : closing.current && i === active ? collapse() : drop(i, false))}>
              {m.text}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
