import { Fragment, type ReactNode } from 'react';
import type { TextRange } from './matcher';
import './list.css';

/** 把命中片段加上搜索高亮底色。 */
export function Highlight({ text, ranges }: { text: string; ranges?: readonly TextRange[] | null }) {
  if (!ranges?.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a > at) out.push(<Fragment key={at}>{text.slice(at, a)}</Fragment>);
    out.push(
      <mark key={`m${a}`} className="vl-match">
        {text.slice(a, b)}
      </mark>,
    );
    at = b;
  }
  if (at < text.length) out.push(<Fragment key={at}>{text.slice(at)}</Fragment>);
  return <>{out}</>;
}
