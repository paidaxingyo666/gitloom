/** 提交图的一行。每行一个 SVG，斜线超出部分由 SVG 自身裁剪，相邻两行自然拼合。 */
import { memo, useMemo, useSyncExternalStore } from 'react';
import type { GraphElement } from '@/api/contract';
import { useThemeKind } from '@/ui';
import { graphColor } from './colors';
import { metrics, shapes, type Metrics, type Shape } from './graph';
import type { LogModel } from './model';

/** 非整数缩放时行边界落在半个像素上，上下各多画半像素以免出现断缝。 */
const BLEED = 0.5;

interface Props {
  graph: readonly GraphElement[];
  row: number;
  width: number;
  height: number;
  scale: number;
  model: LogModel;
}

export const GraphCell = memo(function GraphCell({ graph, row, width, height, scale, model }: Props) {
  const dark = useThemeKind((s) => s.dark);
  const ids = useSyncExternalStore(model.subscribeHover, () => model.hoverIds(row));
  const m = metrics(height, scale);
  const list = useMemo(() => shapes(graph, m), [graph, m]);
  const color = (s: Shape) => graphColor(s.color, dark);
  const selected = ids ? list.filter((s) => ids.has(s.id)) : [];
  return (
    <svg className="log-graph" width={width} height={height + 2 * BLEED} style={{ top: -BLEED }} aria-hidden>
      <g transform={`translate(0 ${BLEED})`} fill="none" strokeLinecap="round" strokeLinejoin="round">
        {list.map((s) => !ids?.has(s.id) && <Draw key={s.id} s={s} m={m} color={color(s)} />)}
        {selected.map((s) => <Draw key={`m${s.id}`} s={s} m={m} color="var(--fg)" mark />)}
        {selected.map((s) => <Draw key={`s${s.id}`} s={s} m={m} color={color(s)} />)}
      </g>
    </svg>
  );
});

function Draw({ s, m, color, mark }: { s: Shape; m: Metrics; color: string; mark?: boolean }) {
  const extra = mark ? m.selLine - m.line : 0;
  if (s.t === 'circle') {
    if (!s.head || mark) return <circle cx={s.cx} cy={s.cy} r={s.r + extra / 2} style={{ fill: color }} />;
    return (
      <>
        <circle cx={s.cx} cy={s.cy} r={s.r} style={{ fill: color }} data-head="" />
        <circle cx={s.cx} cy={s.cy} r={s.head.mid} style={{ fill: 'var(--row-bg)' }} />
        <circle cx={s.cx} cy={s.cy} r={s.head.inner} style={{ fill: color }} />
      </>
    );
  }
  const a = s.arrow;
  return (
    <g style={{ stroke: color }} strokeWidth={m.line + extra}>
      <line x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} strokeDasharray={s.dash} strokeDashoffset={s.offset} />
      {a && <polyline points={`${a[0]},${a[1]} ${a[2]},${a[3]} ${a[4]},${a[5]}`} />}
    </g>
  );
}
