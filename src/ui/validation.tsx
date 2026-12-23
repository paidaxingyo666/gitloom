/** 字段校验气泡：显示在控件上方，控件聚焦或悬停时出现。 */
import { useLayoutEffect, useRef, useState } from 'react';
import type { FocusEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import './Field.css';
import { nextZ } from './layers';
import { computePosition } from './position';
import { cx } from './util';

export interface ValidationProps {
  /** 错误信息；true 只标红不显示气泡。 */
  error?: ReactNode;
  warning?: ReactNode;
}

function Bubble({ anchor, kind, children }: { anchor: RefObject<HTMLElement | null>; kind: 'error' | 'warning'; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [z] = useState(nextZ);
  useLayoutEffect(() => {
    const el = ref.current!;
    const place = () => {
      if (!anchor.current) return;
      const pos = computePosition(anchor.current.getBoundingClientRect(), { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, 'top-start', 6);
      el.style.left = `${pos.left}px`;
      el.style.top = `${pos.top}px`;
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor, children]);
  return createPortal(
    <div ref={ref} role="alert" className={cx('vtip', `vtip-${kind}`)} style={{ zIndex: z }}>
      {children}
    </div>,
    document.body,
  );
}

/** 返回需要挂到控件外层的 class、事件与气泡节点。 */
export function useValidation({ error, warning }: ValidationProps, ref: RefObject<HTMLElement | null>) {
  const [focused, setFocused] = useState(false);
  const [hover, setHover] = useState(false);
  const kind = error ? 'error' : warning ? 'warning' : null;
  const message = error || warning;
  return {
    invalid: !!error,
    className: cx(kind && `field-${kind}`, focused && 'field-focused'),
    handlers: {
      onFocus: () => setFocused(true),
      onBlur: (e: FocusEvent) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setFocused(false),
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
    },
    bubble:
      kind && message !== true && (focused || hover) ? (
        <Bubble anchor={ref} kind={kind}>
          {message}
        </Bubble>
      ) : null,
  };
}
