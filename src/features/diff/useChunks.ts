/** 比较两侧文本并跟随编辑：计算期间沿用平移后的旧结果，过期结果丢弃。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { HighlightPolicy, IgnorePolicy, LineFragment } from '@/api/contract';
import { type FileSelection, useFileSelection } from '@/features/commit/inclusion';
import type { LineEdit } from '@/ui/editor';
import type { DiffDoc, DocState, Hunks } from './doc';
import { type Chunk, type Side, assignFragments, localChunks, offsetFragment, shiftChunks, splitLines, toChunks } from './model';

export type CompareError = 'tooBig' | { message: string } | null;

interface Result {
  doc: DiffDoc;
  left: string;
  right: string;
  frags: LineFragment[];
  /** 与 hunks 对应的片段；没有改动块归属时为 null。 */
  local: { hunks: Hunks; byHunk: LineFragment[][] } | null;
  error: CompareError;
  options: string;
}

export interface Chunks {
  chunks: Chunk[];
  /** 标记需要重算时变化的标识。 */
  stamp: object;
  /** chunks 与当前文本完全对应；否则正在重新计算，操作应禁用。 */
  fresh: boolean;
  /** 还没有任何结果。 */
  pending: boolean;
  error: CompareError;
  local: Result['local'];
  selection: FileSelection;
  /** 编辑发生时由查看器调用，立即平移各处差异。drop 为刚应用、应马上消失的差异。 */
  shift(side: Side, edits: readonly LineEdit[], drop?: readonly Chunk[]): void;
}

async function compare(left: string, right: string, ignorePolicy: IgnorePolicy, highlightPolicy: HighlightPolicy, hunks: Hunks | undefined): Promise<Pick<Result, 'frags' | 'local'>> {
  const options = { ignorePolicy, highlightPolicy };
  const frags = highlightPolicy === 'none' ? [] : await rpc('diff.compare', { left, right, options });
  if (!hunks) return { frags, local: null };
  const { byHunk, pending } = assignFragments(frags, hunks.hunks);
  if (pending.length) {
    const L = splitLines(left);
    const R = splitLines(right);
    await Promise.all(
      pending.map(async (i) => {
        const h = hunks.hunks[i];
        const part = await rpc('diff.compare', { left: L.slice(...h.base).join('\n'), right: R.slice(...h.work).join('\n'), options });
        // 空文本仍算一行，把落在空侧的行归零。
        const fit = (f: LineFragment): LineFragment => ({
          left: h.base[0] === h.base[1] ? [0, 0] : f.left,
          right: h.work[0] === h.work[1] ? [0, 0] : f.right,
          inner: h.base[0] === h.base[1] || h.work[0] === h.work[1] ? null : f.inner,
        });
        byHunk[i] = part.map((f) => offsetFragment(fit(f), h.base[0], h.work[0]));
      }),
    );
  }
  return { frags, local: { hunks, byHunk } };
}

const NO_FILE = { root: '', path: '' };

export function useChunks(doc: DiffDoc, state: DocState, ignorePolicy: IgnorePolicy, highlightPolicy: HighlightPolicy, enabled: boolean): Chunks {
  const [stored, setResult] = useState<Result | null>(null);
  // 换了文件：旧文件的结果不能套在新内容上。
  const result = stored?.doc === doc ? stored : null;
  const [shifted, setShifted] = useState<Chunk[] | null>(null);
  const left = state.left?.text ?? '';
  const right = state.right?.text ?? '';
  const saved = state.right?.text === state.right?.saved;
  // 改动块以磁盘内容为准；有未保存的编辑时先按普通差异显示。
  const hunks = state.hunks && saved && state.hunks.workHash === state.right?.payload.hash ? state.hunks : undefined;
  const waiting = !!state.hunks && !hunks;
  const options = `${ignorePolicy}/${highlightPolicy}`;
  const settled = !!result && result.left === left && result.right === right && result.options === options && (result.local?.hunks === hunks || (waiting && !!result.local));
  const seq = useRef(0);

  useEffect(() => {
    if (!enabled || settled) return;
    const id = ++seq.current;
    const first = !result;
    const run = async () => {
      let r: Pick<Result, 'frags' | 'local' | 'error'>;
      try {
        r = { ...(await compare(left, right, ignorePolicy, highlightPolicy, hunks)), error: null };
      } catch (e) {
        const err = toRpcError(e);
        r = { frags: [], local: null, error: err.code === 'tooBig' ? 'tooBig' : { message: err.message } };
      }
      if (id !== seq.current) return;
      setResult({ ...r, doc, left, right, options });
      setShifted(null);
    };
    // 连续键入时合并计算；归属尚未取到时稍等，避免复选框闪烁。
    const timer = setTimeout(() => void run(), first ? 0 : waiting ? 700 : 80);
    return () => clearTimeout(timer);
  }, [doc, enabled, settled, left, right, options, hunks, waiting]);
  useEffect(() => () => void seq.current++, []);

  const file = doc.file.local ? doc.file : null;
  const selection = useFileSelection(file?.local!.changelistId ?? '', file ?? NO_FILE);
  const listId = file?.local!.changelistId ?? '';
  const base = useMemo<Chunk[]>(() => {
    if (!result) return [];
    if (!result.local) return toChunks(result.frags);
    return localChunks(result.local.byHunk, result.local.hunks.hunks, listId, selection);
  }, [result, listId, selection]);

  const live = useRef(base);
  const chunks = settled || !result ? base : (shifted ?? base);
  live.current = chunks;
  /** 每次重新计算、勾选变化或应用差异后变化；普通键入不变，此时标记由编辑器自行平移。 */
  const [drops, setDrops] = useState(0);
  // 只在结果落定时更新：文本刚变时差异还是旧行号，此刻重算标记会错位甚至越界。
  const epoch = useRef({ n: 0, settled });
  if (settled && !epoch.current.settled) epoch.current.n++;
  epoch.current.settled = settled;
  const stamp = useMemo(() => ({}), [base, drops, epoch.current.n]);
  useEffect(() => {
    if (settled) setShifted(null);
  }, [settled, doc]);
  const shift = useCallback((side: Side, edits: readonly LineEdit[], drop?: readonly Chunk[]) => {
    const kept = drop?.length ? live.current.filter((c) => !drop.includes(c)) : live.current;
    live.current = shiftChunks(kept, side, edits);
    setShifted(live.current);
    if (drop?.length) setDrops((n) => n + 1);
  }, []);

  return {
    chunks,
    stamp,
    fresh: settled,
    pending: enabled && !result,
    error: result?.error ?? null,
    local: result?.local ?? null,
    selection,
    shift,
  };
}
