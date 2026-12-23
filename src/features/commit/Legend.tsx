/** 勾选文件的数量图例；宽度不够时换成紧凑写法。 */
import { useLayoutEffect, useRef, useState } from 'react';
import { tr } from '@/i18n';
import type { countLegend } from './groups';

type Counts = ReturnType<typeof countLegend>;
const fmt = (n: number) => n.toLocaleString('en-US');

export function Legend({ counts }: { counts: Counts }) {
  const box = useRef<HTMLDivElement>(null);
  const full = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const { added, unversioned, modified, deleted } = counts;
  const plus = added && unversioned ? `${fmt(added)}+${fmt(unversioned)}` : added || unversioned ? fmt(added || unversioned) : '';
  useLayoutEffect(() => {
    const check = () => setCompact(full.current!.offsetWidth > box.current!.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, [plus, modified, deleted]);
  const parts = (short: boolean) => (
    <>
      {plus && <span className="cmt-added">{short ? `+${plus}` : tr(`${plus} added`, `${plus} 新增`)}</span>}
      {modified > 0 && <span className="cmt-modified">{short ? `*${fmt(modified)}` : tr(`${fmt(modified)} modified`, `${fmt(modified)} 修改`)}</span>}
      {deleted > 0 && <span className="cmt-deleted">{short ? `-${fmt(deleted)}` : tr(`${fmt(deleted)} deleted`, `${fmt(deleted)} 删除`)}</span>}
    </>
  );
  return (
    <div className="cmt-legend" ref={box} aria-live="polite">
      <span className="cmt-legend-full" ref={full} style={compact ? { visibility: 'hidden' } : undefined} aria-hidden={compact}>
        {parts(false)}
      </span>
      {compact && <span className="cmt-legend-compact">{parts(true)}</span>}
    </div>
  );
}
