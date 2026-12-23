/** 编辑器底座演示页，仅开发时通过 vite 访问，不参与应用构建。参数：theme、scale、mode=diff|merge|lst、align、context。 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useThemeKind } from '@/ui/Icon';
import '@/theme/tokens.css';
import {
  CodeEditor, type CodeEditorHandle, CommitMessageEditor, DiffDivider, type DividerChunk, FoldModel, type GutterSlot, type InlineMark, type LineMark, type LineRange,
  type LineStatusRange, SyncScroller, alignmentSpacers, computeFoldGroups,
} from './index';
import './demo.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') !== 'light';
document.documentElement.dataset.theme = dark ? 'dark' : 'light';
useThemeKind.setState({ dark });

const sources = import.meta.glob(['./*.{ts,tsx}', '../../state/*.ts', '!./demo.tsx'], { query: '?raw', eager: true, import: 'default' }) as Record<string, string>;
const real = Object.values(sources).join('\n').split('\n');
const scale = Number(q.get('scale') ?? 1);
const base: string[] = [];
while (base.length < (scale > 1 ? scale * 1000 : 600)) base.push(...real.slice(0, scale > 1 ? undefined : 600));

interface Chunk {
  left: LineRange;
  right: LineRange;
  type: 'added' | 'deleted' | 'modified';
}

/** 在真实文本上按固定节奏删、增、改，得到第二份文本与差异。 */
function mutate(lines: string[], every: number, seed: number): { text: string[]; chunks: Chunk[] } {
  const text: string[] = [];
  const chunks: Chunk[] = [];
  let i = 0;
  for (let k = seed; i < lines.length; k++) {
    const next = Math.min(lines.length, i + every + ((k * 7) % 9));
    text.push(...lines.slice(i, next));
    i = next;
    if (i >= lines.length) break;
    const kind = k % 3;
    const n = 1 + ((k * 5) % 6);
    const l = i;
    const r = text.length;
    if (kind === 0) {
      for (let j = 0; j < n; j++) text.push(`  // 新增的说明 ${k}.${j}：inserted line`);
      chunks.push({ left: [l, l], right: [r, text.length], type: 'added' });
    } else if (kind === 1) {
      i = Math.min(lines.length, i + n);
      chunks.push({ left: [l, i], right: [r, r], type: 'deleted' });
    } else {
      i = Math.min(lines.length, i + n);
      for (let j = l; j < i; j++) text.push(j % 2 ? lines[j].replace(/(\w+)/, 'renamed_$1') : `${lines[j]} /* 改 */`);
      if (k % 2) text.push('  const extra = true;');
      chunks.push({ left: [l, i], right: [r, text.length], type: 'modified' });
    }
  }
  return { text, chunks };
}

function inline(a: string[], b: string[], chunks: Chunk[], side: 'left' | 'right'): InlineMark[] {
  const lines = side === 'left' ? a : b;
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1] + l.length + 1);
  const out: InlineMark[] = [];
  for (const c of chunks) {
    if (c.type !== 'modified') continue;
    const n = Math.min(c.left[1] - c.left[0], c.right[1] - c.right[0]);
    for (let i = 0; i < n; i++) {
      const [x, y] = [a[c.left[0] + i], b[c.right[0] + i]];
      let p = 0;
      while (p < x.length && x[p] === y[p]) p++;
      let s = 0;
      while (s < Math.min(x.length, y.length) - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
      const len = (side === 'left' ? x : y).length;
      const from = starts[c[side][0] + i];
      out.push({ from: from + p, to: from + len - s, type: 'modified' });
    }
  }
  return out;
}

const marks = (chunks: Chunk[], side: 'left' | 'right'): LineMark[] =>
  chunks.map((c) => ({ range: c[side], type: c.type, editor: c.type === 'modified' ? 'faded' : 'full' }));

function Diff({ every }: { every: number }) {
  const { text, chunks } = useMemo(() => mutate(base, every, 1), [every]);
  const [left, setLeft] = useState<CodeEditorHandle | null>(null);
  const [right, setRight] = useState<CodeEditorHandle | null>(null);
  const [scroller, setScroller] = useState<SyncScroller | null>(null);
  const align = q.has('align');
  const folds = useMemo(() => {
    const m = new FoldModel();
    m.setGroups(computeFoldGroups(chunks.map((c) => [c.left, c.right]), [base.length, text.length], Number(q.get('context') ?? -1)), false);
    return m;
  }, [chunks, text]);
  const spacers = useMemo(() => (align ? alignmentSpacers(chunks) : { left: [], right: [] }), [chunks, align]);
  useEffect(() => {
    if (!left || !right) return;
    const s = new SyncScroller([left.view, right.view], { pairs: () => chunks, aligned: () => align });
    setScroller(s);
    Object.assign(window, { demo: { left, right, scroller: s, chunks, folds } });
    return () => s.destroy();
  }, [left, right, chunks, align, folds]);
  const slots = useMemo<GutterSlot[]>(() => {
    const at = new Map(chunks.map((c) => [c.left[0], c]));
    return [{ id: 'arrows', width: 18, cell: (l) => (at.has(l) ? { key: 'arrow', icon: 'acceptFromLeft', title: 'Accept', role: 'button' } : null), onClick: ({ line }) => (document.title = `accept ${line}`) }];
  }, [chunks]);
  const checks = useMemo<GutterSlot[]>(() => {
    const at = new Map(chunks.map((c) => [c.right[0], c]));
    return [{ id: 'check', width: 18, usesHover: true, cell: (l, { hovered }) => (at.has(l) ? { key: 'on', icon: 'gutterCheckBoxSelected', role: 'checkbox', checked: true, title: 'Include into commit' } : hovered ? { key: 'off', icon: 'gutterCheckBox', role: 'checkbox', checked: false } : null) }];
  }, [chunks]);
  const lm = useMemo(() => ({ l: marks(chunks, 'left'), r: marks(chunks, 'right'), li: inline(base, text, chunks, 'left'), ri: inline(base, text, chunks, 'right') }), [chunks, text]);
  const [value, setValue] = useState(() => text.join('\n'));
  const opts = { showWhitespace: q.has('ws'), showIndentGuides: q.has('guides'), softWrap: q.has('wrap'), caretRow: false };
  return (
    <div className="demo-row">
      <CodeEditor {...opts} value={useMemo(() => base.join('\n'), [])} fileName="Demo.ts" readOnly mirrored readOnlyNotice={NOTICE} lineMarks={lm.l} inlineMarks={lm.li} stripes={lm.l} spacers={spacers.left} gutters={slots} folds={{ model: folds, side: 0 }} onReady={setLeft} />
      <DiffDivider left={left?.view ?? null} right={right?.view ?? null} chunks={chunks as DividerChunk[]} folds={{ model: folds, leftSide: 0, rightSide: 1 }} scroller={scroller} />
      <CodeEditor {...opts} value={value} onChange={setValue} fileName="Demo.ts" lineMarks={lm.r} inlineMarks={lm.ri} stripes={lm.r} spacers={spacers.right} gutters={checks} folds={{ model: folds, side: 1 }} onReady={setRight} />
    </div>
  );
}

const NOTICE = { text: 'This view is read-only.', action: 'Enable editing' };

function Status() {
  const { text, chunks } = useMemo(() => mutate(base, 12, 1), []);
  const [value, setValue] = useState(() => text.join('\n'));
  const options = useMemo(
    () => ({ ranges: chunks.map((c, i): LineStatusRange => ({ work: c.right, base: c.left, hollow: i % 5 === 4 })), baseText: base.join('\n'), onShowDiff: () => {}, wordDiff: async () => [{ left: [2, 8] as [number, number], right: [2, 12] as [number, number] }] }),
    [chunks],
  );
  return (
    <div className="demo-row">
      <CodeEditor value={value} onChange={setValue} fileName="Demo.ts" lineStatus={options} rightMargin={120} showIndentGuides onReady={(h) => Object.assign(window, { demo: { right: h } })} />
    </div>
  );
}

const MESSAGE = 'feat(editor): 修复同步滚动在单侧新增块处抖动的问题，并让分隔条的曲线与两侧代码行在同一帧内一起更新 so that nothing lags behind\nmissing blank line\n\nThis body line is intentionally longer than seventy-two characters to show the inspection.';

function Commit() {
  const [m, setM] = useState(MESSAGE);
  const [e, setE] = useState('');
  return (
    <div className="demo-row demo-commit">
      <CommitMessageEditor value={m} onChange={setM} ref={(h) => void Object.assign(window, { commit: h })} />
      <CommitMessageEditor value={e} onChange={setE} wrapOnTyping autoGrow={{ minRows: 3, maxRows: 6 }} onSubmit={() => (document.title = 'submitted')} ref={(h) => void Object.assign(window, { commit2: h })} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <div className="demo">
    {q.get('mode') === 'lst' ? <Status /> : <Diff every={Number(q.get('every') ?? 9)} />}
    {!q.has('nocommit') && <Commit />}
  </div>,
);
