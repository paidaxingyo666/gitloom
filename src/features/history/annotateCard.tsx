/** 悬停注解时的提交信息浮窗；可移入点击链接。 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BlameCommit, CommitDetails, RepoPath, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { ActionLink, openOverlay } from '@/ui';
import { prettyDateTime } from './format';

interface Card {
  root: Root;
  commit: BlameCommit;
  /** 当前文件路径，与提交中的路径不同时才显示后者。 */
  path: RepoPath;
  anchor: Element;
  time: number;
  details: () => Promise<CommitDetails>;
}

const SHOW_DELAY = 500;
const HIDE_DELAY = 300;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let close: (() => void) | null = null;
let inside = false;

/** delayed：留出时间让鼠标移入浮窗。 */
export function hideAnnotationCard(delayed = false) {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  const run = () => {
    if (delayed && inside) return;
    inside = false;
    close?.();
    close = null;
  };
  if (delayed) hideTimer = setTimeout(run, HIDE_DELAY);
  else run();
}

export function showAnnotationCard(c: Card) {
  const wasOpen = !!close;
  hideAnnotationCard();
  showTimer = setTimeout(() => {
    if (c.anchor.isConnected) close = openOverlay(() => <CardView {...c} />);
  }, wasOpen ? 100 : SHOW_DELAY);
}

function CardView({ root, commit, path, anchor, time, details }: Card) {
  const ref = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    details().then((d) => live && setMessage(d.message), () => {});
    const dismiss = (e: Event) => !(e.target instanceof Node && ref.current?.contains(e.target)) && hideAnnotationCard();
    const events = ['mousedown', 'keydown', 'wheel'] as const;
    events.forEach((n) => window.addEventListener(n, dismiss, { capture: true, passive: true }));
    window.addEventListener('blur', dismiss);
    return () => {
      live = false;
      events.forEach((n) => window.removeEventListener(n, dismiss, { capture: true }));
      window.removeEventListener('blur', dismiss);
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current!;
    const a = anchor.getBoundingClientRect();
    const below = a.bottom + 4;
    const top = below + el.offsetHeight > window.innerHeight - 8 ? a.top - el.offsetHeight - 4 : below;
    el.style.left = `${Math.max(8, Math.min(a.left + 8, window.innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, top)}px`;
  });
  return createPortal(
    <div
      ref={ref}
      className="ann-card selectable"
      role="tooltip"
      onMouseEnter={() => (inside = true)}
      onMouseLeave={() => {
        inside = false;
        hideAnnotationCard(true);
      }}
    >
      <div>
        commit{' '}
        <ActionLink
          onClick={() => {
            hideAnnotationCard();
            services.showInLog(root, commit.hash);
          }}
        >
          {commit.hash}
        </ActionLink>
      </div>
      <div>{tr('Author:', '作者：')} {commit.author.name} &lt;{commit.author.email}&gt;</div>
      <div>{tr('Date:', '日期：')} {prettyDateTime(time)}</div>
      {commit.path !== path && <div>{tr('Path:', '路径：')} {commit.path}</div>}
      <div className="ann-card-message">{message ?? `${commit.subject}\n…`}</div>
    </div>,
    document.body,
  );
}
