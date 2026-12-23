/** 对齐模式的占位块：在较矮的一侧补足高度，使对应的行与差异两侧等高（规则同 AlignedDiffModel）。 */
import type { EditorView } from '@codemirror/view';
import { useEffect, useMemo, useState } from 'react';
import { type CodeEditorHandle, type Spacer, lineTop, onGeometry } from '@/ui/editor';
import type { Chunk, Side } from './model';

export type Spacers = Record<Side, Spacer[]>;
const NONE: Spacers = { left: [], right: [] };

/** 新增、删除块的占位用类型色填充，修改块不填。 */
const fill = (c: Chunk) => (c.type === 'modified' || c.skipped ? undefined : c.type);

/** 每行等高时按行数补足。 */
function byLines(chunks: readonly Chunk[]): Spacers {
  const out: Spacers = { left: [], right: [] };
  for (const c of chunks) {
    const d = c.left[1] - c.left[0] - (c.right[1] - c.right[0]);
    if (!d) continue;
    const side: Side = d > 0 ? 'right' : 'left';
    out[side].push({ beforeLine: c[side][1], lines: Math.abs(d), type: fill(c) });
  }
  return out;
}

/** 各行不计占位块时的顶部；已有的占位块按 current 扣除。 */
function naturalTops(view: EditorView, current: readonly Spacer[]): (line: number) => number {
  const lh = view.defaultLineHeight;
  const n = view.state.doc.lines;
  let i = 0;
  let sum = 0;
  // 只按行号递增调用。
  return (line) => {
    for (; i < current.length && current[i].beforeLine <= line && current[i].beforeLine < n; i++) sum += current[i].px ?? current[i].lines! * lh;
    return lineTop(view, line) - sum;
  };
}

/** 折行后按实际高度逐行（差异之内按整块）补足。 */
function byHeight(L: EditorView, R: EditorView, chunks: readonly Chunk[], current: Spacers): Spacers {
  const out: Spacers = { left: [], right: [] };
  const top = { left: naturalTops(L, current.left), right: naturalTops(R, current.right) };
  let [l, r] = [0, 0];
  let [yl, yr] = [top.left(0), top.right(0)];
  const step = (nl: number, nr: number, type?: Spacer['type']) => {
    const [tl, tr] = [top.left(nl), top.right(nr)];
    const d = tl - yl - (tr - yr);
    if (Math.abs(d) > 0.5) out[d > 0 ? 'right' : 'left'].push({ beforeLine: d > 0 ? nr : nl, px: Math.abs(d), type });
    [l, r, yl, yr] = [nl, nr, tl, tr];
  };
  for (const c of chunks) {
    while (l < c.left[0]) step(l + 1, r + 1);
    step(c.left[1], c.right[1], fill(c));
  }
  while (l < L.state.doc.lines && r < R.state.doc.lines) step(l + 1, r + 1);
  return out;
}

const same = (a: readonly Spacer[], b: readonly Spacer[]) =>
  a.length === b.length && a.every((x, i) => x.beforeLine === b[i].beforeLine && x.type === b[i].type && Math.abs(x.px! - (b[i].px ?? -1)) <= 0.5);

const RELAYOUT_DELAY = 300;

/** measured：开启了软换行，行高不再一致，须随折叠、宽度与内容变化重新测量。 */
export function useSpacers(on: boolean, measured: boolean, chunks: readonly Chunk[], L: CodeEditorHandle | null, R: CodeEditorHandle | null): Spacers {
  const lines = useMemo(() => (on ? byLines(chunks) : NONE), [on, chunks]);
  const [heights, setHeights] = useState<{ base: Spacers; spacers: Spacers } | null>(null);
  const current = on && measured && heights?.base === lines ? heights.spacers : lines;
  useEffect(() => {
    if (!on || !measured || !L || !R) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      // 差异结果与文本差一拍时行号对不上，等下一次。
      const last = chunks[chunks.length - 1];
      const tail = last ? last.left[1] - last.right[1] : 0;
      if (L.view.state.doc.lines - R.view.state.doc.lines !== tail) return;
      const next = byHeight(L.view, R.view, chunks, current);
      if (!same(next.left, current.left) || !same(next.right, current.right)) setHeights({ base: lines, spacers: next });
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(run, RELAYOUT_DELAY);
    };
    schedule();
    const offs = [L, R].map((h) => onGeometry(h.view, (e) => e === 'layout' && schedule()));
    return () => {
      clearTimeout(timer);
      offs.forEach((f) => f());
    };
  }, [on, measured, chunks, L, R, current]);
  return current;
}
