/** 模态对话框外框：标题栏、内容、按钮区、拖动、缩放、焦点圈定与默认按钮。 */
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { useDialogs } from '@/state/dialogs';
import { Button, IconButton, SplitButton } from './Button';
import './Dialog.css';
import { useFocusScope, useLayer } from './layers';
import type { MenuEntry } from './menuModel';
import { OverlayHost } from './overlays';
import { focusFirst } from './Popup';
import { TooltipHost } from './Tooltip';
import { cx, focusables, isIme, isolateEvents, usePersisted } from './util';

const CloseContext = createContext<(result?: unknown) => void>(() => {});

export interface DialogButton {
  text: string;
  run: () => void;
  disabled?: boolean;
  tooltip?: ReactNode;
  variant?: 'default' | 'danger';
}

export interface DialogFrameProps {
  title: string;
  children: ReactNode;
  /** 点取消、关闭按钮或 Esc；默认以 undefined 关闭当前 openDialog 对话框。 */
  onCancel?: () => void;
  /** 默认按钮。省略 onOk 则不显示。 */
  onOk?: () => void;
  okText?: string;
  okDisabled?: boolean;
  /** 禁用原因等提示。 */
  okTooltip?: ReactNode;
  okDanger?: boolean;
  /** 主按钮的下拉选项（分裂按钮）。 */
  okMenu?: MenuEntry[] | (() => MenuEntry[]);
  /** null 隐藏取消按钮（只读对话框）。 */
  cancelText?: string | null;
  /** 主按钮与取消之间的其他按钮。 */
  extraButtons?: DialogButton[];
  /** 底部左侧的按钮。 */
  leftButtons?: DialogButton[];
  /** 底部左侧的自定义内容，例如“不再询问”复选框。 */
  footerLeft?: ReactNode;
  /** 给出后在左下角显示圆形帮助按钮。 */
  onHelp?: () => void;
  /** 自定义整个底部；null 不显示。 */
  footer?: ReactNode | null;
  width?: number | string;
  height?: number | string;
  minWidth?: number;
  minHeight?: number;
  /** 默认：给出 sizeKey 时可调整。 */
  resizable?: boolean;
  /** 记忆尺寸的键。 */
  sizeKey?: string;
  /** 内容区不留内边距（内部自带分栏、列表时）。 */
  noPadding?: boolean;
  /** 不显示标题栏（消息框）。 */
  noTitleBar?: boolean;
  /** 执行中：显示遮罩并阻止操作，取消仍可用。 */
  busy?: boolean;
  /** data-context，供对话框内的动作快捷键使用。 */
  context?: string;
  className?: string;
  role?: 'dialog' | 'alertdialog';
}

/** 在自定义对话框内部取得关闭函数。 */
export const useCloseDialog = () => useContext(CloseContext);

export function Dialog(p: DialogFrameProps) {
  const ctxClose = useContext(CloseContext);
  const cancel = p.onCancel ?? (() => ctxClose(undefined));
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = usePersisted<{ w: number; h: number } | null>(p.sizeKey && `dialog.${p.sizeKey}`, null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const resizable = p.resizable ?? !!p.sizeKey;
  const titleId = useId();
  const zIndex = useLayer(ref, { modal: true, dismiss: (r) => r === 'escape' && cancel() });
  useFocusScope(ref, (root) => {
    if (root.contains(document.activeElement) && document.activeElement !== root) return;
    const field = root.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(root.querySelector<HTMLElement>('.dlg-content') ?? root)[0] ?? root.querySelector<HTMLElement>('[data-default]');
    if (field) field.focus();
    else focusFirst(root);
  });

  // 窗口缩小后把对话框拉回可见范围。
  useLayoutEffect(() => {
    const fit = () => {
      const el = ref.current!;
      const r = el.getBoundingClientRect();
      const dx = r.left < 0 ? -r.left : Math.min(0, window.innerWidth - r.right);
      const dy = r.top < 0 ? -r.top : Math.min(0, window.innerHeight - r.bottom);
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) setOffset((o) => ({ x: Math.round(o.x + dx), y: Math.round(o.y + dy) }));
    };
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  const okEnabled = !!p.onOk && !p.okDisabled && !p.busy;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isIme(e.nativeEvent)) return;
    const t = e.target as HTMLElement;
    if (e.key === 'Tab' && !e.defaultPrevented) {
      const f = focusables(ref.current!);
      if (!f.length) return e.preventDefault();
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (t === first || t === ref.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && t === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key !== 'Enter') return;
    const forced = isMac ? e.metaKey : e.ctrlKey;
    if (!forced) {
      const passThrough = !!t.closest('[data-dialog-enter]');
      if (e.defaultPrevented && !passThrough) return;
      if (e.shiftKey || e.altKey) return;
      // 多行输入与编辑器里 Enter 是换行；按钮、链接上 Enter 是按下自身。
      if (!passThrough && t.closest('textarea, [contenteditable=true], button, a')) return;
    }
    e.preventDefault();
    if (okEnabled) p.onOk!();
  };

  const track = (e: ReactPointerEvent<HTMLElement>, move: (dx: number, dy: number) => void, done?: () => void) => {
    const el = e.currentTarget;
    const { clientX, clientY } = e;
    el.setPointerCapture(e.pointerId);
    const onMove = (m: PointerEvent) => move(m.clientX - clientX, m.clientY - clientY);
    el.addEventListener('pointermove', onMove);
    el.addEventListener(
      'lostpointercapture',
      () => {
        el.removeEventListener('pointermove', onMove);
        done?.();
      },
      { once: true },
    );
  };

  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('button, input, a, .selectable')) return;
    const r = ref.current!.getBoundingClientRect();
    const from = offset;
    track(e, (dx, dy) => {
      // 标题栏必须留在窗口内，否则拖不回来。
      const x = Math.max(80 - r.right, Math.min(window.innerWidth - 80 - r.left, dx));
      const y = Math.max(-r.top, Math.min(window.innerHeight - 32 - r.top, dy));
      setOffset({ x: from.x + x, y: from.y + y });
    });
  };

  const startResize = (e: ReactPointerEvent<HTMLElement>, h: number, v: number) => {
    e.preventDefault();
    const el = ref.current!;
    const r = el.getBoundingClientRect();
    const from = offset;
    let next = { w: r.width, h: r.height };
    track(
      e,
      (dx, dy) => {
        const w = Math.max(p.minWidth ?? 320, Math.min(window.innerWidth, r.width + dx * h));
        const hh = Math.max(p.minHeight ?? 160, Math.min(window.innerHeight, r.height + dy * v));
        next = { w: Math.round(w), h: Math.round(hh) };
        el.style.width = `${next.w}px`;
        el.style.height = `${next.h}px`;
        // 对话框以中心定位，改变尺寸时补偿一半位移，使对边保持不动。
        setOffset({ x: from.x + ((next.w - r.width) / 2) * h, y: from.y + ((next.h - r.height) / 2) * v });
      },
      () => setSize(next),
    );
  };

  const renderButton = (b: DialogButton) => (
    <Button key={b.text} variant={b.variant} disabled={b.disabled || p.busy} tooltip={b.tooltip} onClick={b.run}>
      {b.text}
    </Button>
  );
  const okText = p.okText ?? tr('OK', '确定');
  const ok = p.onOk ? (
    p.okMenu ? (
      <SplitButton key="ok" data-default variant="primary" menu={p.okMenu} disabled={!okEnabled} tooltip={p.okTooltip} onClick={p.onOk}>
        {okText}
      </SplitButton>
    ) : (
      <Button key="ok" data-default variant={p.okDanger ? 'danger' : 'primary'} disabled={!okEnabled} tooltip={p.okTooltip} onClick={p.onOk}>
        {okText}
      </Button>
    )
  ) : null;
  const cancelButton =
    p.cancelText === null ? null : (
      <Button key="cancel" onClick={cancel}>
        {p.cancelText ?? (p.onOk ? tr('Cancel', '取消') : tr('Close', '关闭'))}
      </Button>
    );
  const extra = p.extraButtons?.map(renderButton) ?? [];
  const style: CSSProperties = {
    width: size?.w ?? p.width,
    height: size?.h ?? p.height,
    minWidth: p.minWidth,
    minHeight: p.minHeight,
    // 不用 transform：居中产生的半像素会让非整数缩放的 Windows 上文字发虚。
    left: offset.x,
    top: offset.y,
  };

  return createPortal(
    <div className="dlg-layer" style={{ zIndex }} {...isolateEvents}>
      <div
        ref={ref}
        className={cx('dlg', p.className)}
        role={p.role ?? 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={p.busy || undefined}
        tabIndex={-1}
        data-context={p.context}
        style={style}
        onKeyDown={onKeyDown}
      >
        {p.noTitleBar ? (
          <div className="dlg-dragstrip" onPointerDown={startDrag} />
        ) : (
          <div className={cx('dlg-title', isMac ? 'dlg-title-mac' : 'dlg-title-win')} onPointerDown={startDrag}>
            <span id={titleId} className="ellipsis">
              {p.title}
            </span>
            <IconButton icon={isMac ? 'closeSmall' : 'winClose'} text={tr('Close', '关闭')} noTooltip tabIndex={-1} className="dlg-close" onClick={cancel} />
          </div>
        )}
        {p.noTitleBar && (
          <span id={titleId} className="visually-hidden">
            {p.title}
          </span>
        )}
        <div className={cx('dlg-content', p.noPadding && 'dlg-content-flush')}>{p.children}</div>
        {p.footer !== undefined
          ? p.footer
          : (
              <div className="dlg-footer">
                {p.onHelp && (
                  <button type="button" className="dlg-help" aria-label={tr('Help', '帮助')} onClick={p.onHelp}>
                    ?
                  </button>
                )}
                {p.leftButtons?.map(renderButton)}
                {p.footerLeft}
                <span className="dlg-footer-gap" />
                {isMac ? [cancelButton, ...extra, ok] : [ok, ...extra, cancelButton]}
              </div>
            )}
        {resizable && (
          <>
            <div className="dlg-grip dlg-grip-e" onPointerDown={(e) => startResize(e, 1, 0)} />
            <div className="dlg-grip dlg-grip-w" onPointerDown={(e) => startResize(e, -1, 0)} />
            <div className="dlg-grip dlg-grip-s" onPointerDown={(e) => startResize(e, 0, 1)} />
            <div className="dlg-grip dlg-grip-se" onPointerDown={(e) => startResize(e, 1, 1)} />
            <div className="dlg-grip dlg-grip-sw" onPointerDown={(e) => startResize(e, -1, 1)} />
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** 应用根部渲染一次：对话框栈、命令式菜单与列表弹窗、工具提示都由它承载。 */
export function DialogHost() {
  const stack = useDialogs((s) => s.stack);
  return (
    <>
      {stack.map((d) => {
        const C = d.component;
        return (
          <CloseContext.Provider key={d.id} value={d.close}>
            <C {...d.props} close={d.close} />
          </CloseContext.Provider>
        );
      })}
      <OverlayHost />
      <TooltipHost />
    </>
  );
}

/** 供 installKeymap 使用。 */
export const isModalOpen = () => useDialogs.getState().stack.length > 0;
