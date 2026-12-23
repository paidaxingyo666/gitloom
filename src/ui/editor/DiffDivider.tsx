/** 两个编辑器之间的分隔条：按差异块画曲线连接带，并把两侧的折叠波浪线接起来。 */
import type { EditorView } from '@codemirror/view';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useThemeKind } from '@/ui/Icon';
import { colorOf } from './colors';
import { type PathSink, connectorPath, edgePath, fillPath, visibleSlice } from './dividerGeometry';
import { onGeometry } from './events';
import type { FoldModel } from './foldModel';
import { collapsedFolds } from './folding';
import { lineAtY, lineTop, rangeY } from './lines';
import { lineHeightFacet } from './spacers';
import type { SyncScroller } from './syncScroll';
import type { DiffColor, LineRange } from './types';
import { DIVIDER_WIDTH } from './waveStep';

export interface DividerChunk {
  left: LineRange;
  right: LineRange;
  type: DiffColor;
  /** 合并视图中已解决：只画点线边框。 */
  resolved?: boolean;
  /** 排除出提交：淡化底加实线边框。 */
  excluded?: boolean;
  /** 被折叠完全覆盖时不画（属于其他 changelist 的块）。 */
  hideWhenFolded?: boolean;
}

export interface DiffDividerProps {
  left: EditorView | null;
  right: EditorView | null;
  /** 按位置有序。 */
  chunks: readonly DividerChunk[];
  folds?: { model: FoldModel; leftSide: number; rightSide: number };
  /** 提供后在分隔条上滚轮会滚动编辑器。 */
  scroller?: SyncScroller | null;
  /** 滚轮转发到 scroller 的第几个编辑器，默认 1。 */
  wheelTarget?: number;
  width?: number;
  className?: string;
}

interface Folded {
  start: number;
  end: number;
}

export function DiffDivider(props: DiffDividerProps) {
  const { left, right, chunks, folds, scroller, wheelTarget = 1, width = DIVIDER_WIDTH, className } = props;
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const redraw = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    if (!left || !right || !host.current || !canvas.current) return;
    const el = canvas.current;
    let offL = 0;
    let offR = 0;
    let height = 0;
    let w = width;
    let dirty = true;

    // 编辑器上方可能有查找栏，两侧起点不一定相同。
    const layout = () => {
      const box = host.current!.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      // 画布向外对齐到设备像素，非整数缩放时两侧再各多盖一个像素，否则 125% / 150% 缩放下与两侧装订线之间会露出细缝。
      const over = Number.isInteger(dpr) ? 0 : 1;
      const x0 = (Math.floor(box.left * dpr + 0.01) - over) / dpr;
      const x1 = (Math.ceil(box.right * dpr - 0.01) + over) / dpr;
      const y0 = Math.round(box.top * dpr) / dpr;
      height = box.height;
      w = x1 - x0;
      offL = left.scrollDOM.getBoundingClientRect().top - y0;
      offR = right.scrollDOM.getBoundingClientRect().top - y0;
      const pw = Math.round(w * dpr);
      const ph = Math.round(height * dpr);
      if (el.width !== pw || el.height !== ph) {
        el.width = pw;
        el.height = ph;
      }
      el.style.cssText = `left:${x0 - box.left}px;top:${y0 - box.top}px;width:${w}px;height:${ph / dpr}px`;
      dirty = false;
    };

    const draw = () => {
      if (dirty) layout();
      const g = el.getContext('2d');
      if (!g || !height) return;
      const { chunks: list, folds: f } = latest.current;
      const dpr = window.devicePixelRatio || 1;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, height);
      const sl = left.scrollDOM.scrollTop;
      const sr = right.scrollDOM.scrollTop;
      const visL: LineRange = [lineAtY(left, sl), lineAtY(left, sl + height)];
      const visR: LineRange = [lineAtY(right, sr), lineAtY(right, sr + height)];
      const foldL = f ? collapsedFolds(left) : [];
      const foldR = f ? collapsedFolds(right) : [];
      const inFold = (folded: Folded[], [s, e]: LineRange) => s < e && folded.some((x) => x.start <= s && e <= x.end);
      const [from, to] = visibleSlice(list, visL, visR);
      for (let i = from; i < to; i++) {
        const c = list[i];
        const folded = foldL.length > 0 && inFold(foldL, c.left) && inFold(foldR, c.right);
        if (folded && (c.resolved || c.hideWhenFolded)) continue;
        const type = folded && (c.type === 'added' || c.type === 'deleted') ? 'modified' : c.type;
        const a = rangeY(left, c.left);
        const b = rangeY(right, c.right);
        const t = { s1: a.top - sl + offL, e1: a.bottom - sl + offL, s2: b.top - sr + offR, e2: b.bottom - sr + offR };
        const stroke = (which: 'top' | 'bottom' | 'middle') => {
          g.beginPath();
          edgePath(g as PathSink, w, t, which);
          g.stroke();
        };
        const color = colorOf(el, `full-${type}`);
        g.strokeStyle = color;
        if (!c.resolved) {
          g.fillStyle = c.excluded ? colorOf(el, `faded-${type}`) : color;
          g.beginPath();
          fillPath(g as PathSink, w, t);
          g.fill();
          g.lineWidth = 1;
          g.strokeStyle = g.fillStyle;
          stroke('middle');
          g.strokeStyle = color;
        }
        if (c.resolved || c.excluded) {
          g.setLineDash(c.resolved ? [2, 2] : []);
          g.lineWidth = c.resolved ? 2.3 : 1;
          stroke('top');
          stroke('bottom');
          g.setLineDash([]);
        }
      }
      if (f && foldL.length) {
        const lh = left.state.facet(lineHeightFacet);
        g.strokeStyle = colorOf(el, 'wave');
        const byId = new Map(foldR.map((x) => [x.id, x]));
        for (const x of foldL) {
          const y = byId.get(x.id);
          if (!y || (visL[0] > x.end && visR[0] > y.end)) continue;
          if (visL[1] < x.start && visR[1] < y.start) break;
          g.lineWidth = f.model.hovered === x.id ? 2 : 1;
          g.beginPath();
          connectorPath(g as PathSink, w, lineTop(left, x.start) - sl + offL, lineTop(right, y.start) - sr + offR, lh);
          g.stroke();
        }
      }
    };
    const onLayout = () => {
      dirty = true;
      draw();
    };
    redraw.current = draw;
    const offs = [
      onGeometry(left, (e) => (e === 'scroll' ? draw() : onLayout())),
      onGeometry(right, (e) => (e === 'scroll' ? draw() : onLayout())),
      useThemeKind.subscribe(draw),
    ];
    const ro = new ResizeObserver(onLayout);
    ro.observe(host.current);
    ro.observe(left.scrollDOM);
    ro.observe(right.scrollDOM);
    onLayout();
    return () => {
      offs.forEach((f) => f());
      ro.disconnect();
      redraw.current = () => {};
    };
  }, [left, right, width]);

  useLayoutEffect(() => redraw.current(), [chunks, folds]);
  useEffect(() => folds?.model.subscribe(() => queueMicrotask(() => redraw.current())), [folds?.model]);
  useEffect(() => (scroller && host.current ? scroller.attachWheel(host.current, Math.min(wheelTarget, scroller.views.length - 1)) : undefined), [scroller, wheelTarget]);

  return (
    <div ref={host} className={className ? `ged-divider ${className}` : 'ged-divider'} style={{ width }} aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}
