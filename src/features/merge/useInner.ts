/** 行内高亮：初值由三方比较给出；结果区或某侧状态变化后，对该处文本重新比较。 */
import { rpc } from '@/api/client';
import type { HighlightPolicy, IgnorePolicy, MergeChunk } from '@/api/contract';
import type { EditorState } from '@codemirror/state';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type MergeDef, type MergeState, type MergeTextSet, isResolved, isUntouched, linesOf } from './model';
import { type Inner, participates } from './view';

interface Cached {
  key: string;
  inner: Inner;
}

/** 把块内的比较结果拼成相对该处起点的片段。 */
export function flattenInner(chunks: readonly MergeChunk[], left: readonly string[], mid: readonly string[], right: readonly string[], use: { left: boolean; right: boolean }): Inner {
  const starts = (lines: readonly string[]) => {
    const out = [0];
    for (const l of lines) out.push(out[out.length - 1] + l.length + 1);
    return out;
  };
  const at = { left: starts(left), base: starts(mid), right: starts(right) };
  const out: NonNullable<Inner> = { left: [], base: [], right: [] };
  for (const c of chunks)
    for (const side of ['left', 'base', 'right'] as const) {
      if (side !== 'base' && !use[side]) continue;
      const [a, b] = c[side];
      if (a >= b) continue;
      const from = at[side][a];
      if (c.inner) for (const [x, y] of c.inner[side]) out[side].push([from + x, from + y]);
      else out[side].push([from, at[side][b] - 1]);
    }
  return out;
}

export function useInner(
  state: EditorState | null,
  defs: readonly MergeDef[],
  states: readonly MergeState[],
  texts: MergeTextSet,
  options: { ignorePolicy: IgnorePolicy; highlightPolicy: HighlightPolicy },
): readonly Inner[] {
  const cache = useRef<{ defs: readonly MergeDef[]; entries: Map<number, Cached> }>({ defs, entries: new Map() });
  if (cache.current.defs !== defs) cache.current = { defs, entries: new Map() };
  const [rev, setRev] = useState(0);
  const words = options.highlightPolicy !== 'lines';

  const want = useCallback(
    (d: MergeDef, s: MergeState) => {
      const use = { left: participates(d, s, 'left'), right: participates(d, s, 'right') };
      if (!state || isResolved(s) || (!use.left && !use.right)) return null;
      const mid = linesOf(state.doc, s.start, s.end);
      const untouched = !s.left && !s.right && isUntouched(state.doc, d, s, texts.base);
      return { use, mid, untouched, key: `${+use.left}${+use.right}${mid.length}\n${mid.join('\n')}` };
    },
    [state, texts],
  );

  useEffect(() => {
    if (!state || !words) return;
    const mine = cache.current;
    let alive = true;
    const todo = defs.flatMap((d, i) => {
      const w = want(d, states[i]);
      return !w || w.untouched || mine.entries.get(i)?.key === w.key ? [] : [{ i, d, ...w }];
    });
    if (!todo.length) return;
    // 键入期间只算最后一次。
    const timer = setTimeout(async () => {
      for (const t of todo) {
        const left = t.use.left ? texts.left.slice(...t.d.left) : t.mid;
        const right = t.use.right ? texts.right.slice(...t.d.right) : t.mid;
        // 只是着色，失败时保持整块底色即可。
        const chunks = await rpc('diff.compare3', { left: left.join('\n'), base: t.mid.join('\n'), right: right.join('\n'), options }).catch(() => null);
        if (!alive || cache.current !== mine) return;
        mine.entries.set(t.i, { key: t.key, inner: chunks && (t.mid.length || (t.use.left && t.use.right)) ? flattenInner(chunks, left, t.mid, right, t.use) : null });
      }
      setRev((r) => r + 1);
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, defs, states, texts, words, options.ignorePolicy, options.highlightPolicy]);

  return useMemo(
    () =>
      defs.map((d, i) => {
        if (!words) return null;
        const w = want(d, states[i]);
        if (!w) return null;
        if (w.untouched) return d.inner;
        const hit = cache.current.entries.get(i);
        return hit?.key === w.key ? hit.inner : null;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [defs, states, want, words, rev],
  );
}
