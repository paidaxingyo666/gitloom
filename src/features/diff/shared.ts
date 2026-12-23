/** 并排、统一、单侧查看器共用的部分。 */
import { EditorView, keymap } from '@codemirror/view';
import { type Extension, Prec } from '@codemirror/state';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LineFragment, LineRange } from '@/api/contract';
import { createAnnotateGutter, type AnnotateGutter } from '@/features/history/annotateGutter';
import { linesState } from '@/features/commit/lines';
import { tr } from '@/i18n';
import type { DiffFile, DiffSide } from '@/services';
import { FoldModel, type GutterSlot, type LineEdit, computeFoldGroups, lineEdits } from '@/ui/editor';
import { type LocalContext, toggleHunk, toggleLine } from './lst';
import { type Chunk, type Side, hiddenLines, lineIncluded } from './model';
import type { ViewSettings } from './settings';

// ── 折叠 ──

const foldCache = new Map<string, FoldModel>();
/** 各模型最近一次采用的“默认展开”。 */
const expandedBy = new WeakMap<FoldModel, boolean>();

/** 折叠状态按文件缓存，切换文件再回来仍保留；期间改了“折叠未变更片段”则按新设置重来。 */
export function useFolds(key: string, ranges: readonly (readonly LineRange[])[], counts: readonly number[], view: ViewSettings, ready: boolean): FoldModel {
  const model = useMemo(() => {
    const m = foldCache.get(key) ?? new FoldModel();
    foldCache.delete(key);
    foldCache.set(key, m);
    if (foldCache.size > 50) foldCache.delete(foldCache.keys().next().value!);
    return m;
  }, [key]);
  const countKey = counts.join();
  const expand = !view.collapseUnchanged;
  const seen = useRef<{ model: FoldModel; expand: boolean } | null>(null);
  useEffect(() => {
    if (!ready) return;
    model.setGroups(computeFoldGroups(ranges, counts, ranges.length ? view.contextLines : -1), expand);
    // 同一模型可能同时显示在设置不同的两处，因此只在本处的文件或设置变化时比对。
    if (seen.current?.model !== model || seen.current.expand !== expand) {
      if ((expandedBy.get(model) ?? expand) !== expand) model.setAll(expand);
      expandedBy.set(model, expand);
      seen.current = { model, expand };
    }
  }, [model, ranges, countKey, view.contextLines, expand, ready]);
  return model;
}

// ── 编辑器扩展 ──

/** 文档变化时交出行级编辑。 */
export const onEdits = (cb: (edits: LineEdit[]) => void): Extension =>
  EditorView.updateListener.of((u) => {
    if (u.docChanged) cb(lineEdits(u.changes, u.startState.doc, u.state.doc));
  });

export const onCaret = (cb: (line: number, column: number) => void): Extension =>
  EditorView.updateListener.of((u) => {
    if (u.selectionSet || u.docChanged) cb(u.state.doc.lineAt(u.state.selection.main.head).number - 1, columnOf(u.view));
  });

/** 光标在文首继续上移、在文末继续下移时离开本文件。 */
export const leaveKeys = (leave: (dir: 1 | -1) => boolean): Extension => {
  const at = (dir: 1 | -1) => (v: EditorView) => {
    const sel = v.state.selection.main;
    const line = v.state.doc.lineAt(sel.head).number;
    return (dir < 0 ? line === 1 : line === v.state.doc.lines) && leave(dir);
  };
  return Prec.high(
    keymap.of([
      { key: 'ArrowUp', run: at(-1) },
      { key: 'ArrowDown', run: at(1) },
      { key: 'PageUp', run: at(-1) },
      { key: 'PageDown', run: at(1) },
    ]),
  );
};

/** 右键点在选区之外时先把光标移过去，菜单动作随之作用于所点的行。 */
export function caretToPointer(v: EditorView, e: { clientX: number; clientY: number }) {
  if (!e.clientX && !e.clientY) return;
  const gutter = e.clientX < v.contentDOM.getBoundingClientRect().left;
  const pos = gutter ? v.lineBlockAtHeight(e.clientY - v.documentTop).from : v.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos === null || v.state.selection.ranges.some((r) => !r.empty && (gutter ? v.state.doc.lineAt(r.from).from : r.from) <= pos && pos <= r.to)) return;
  v.dispatch({ selection: { anchor: pos } });
}

export const columnOf = (v: EditorView) => {
  const head = v.state.selection.main.head;
  return head - v.state.doc.lineAt(head).from;
};

// ── 注解列 ──

/** 该侧内容能否注解：修订或工作区中的已跟踪文件。 */
export const canAnnotate = (file: DiffFile, side: DiffSide): boolean =>
  side.ref.kind === 'revision' || (side.ref.kind === 'worktree' && file.status !== 'unversioned' && file.status !== 'added' && file.status !== 'ignored');

export function useAnnotateGutter(side: DiffSide, on: boolean, close: () => void): GutterSlot | null {
  const [gutter, setGutter] = useState<GutterSlot | null>(null);
  const ref = on ? side.ref : null;
  const key = JSON.stringify(ref);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!ref || (ref.kind !== 'revision' && ref.kind !== 'worktree')) return;
    let a: AnnotateGutter | null = null;
    a = createAnnotateGutter({
      root: ref.root,
      path: ref.path,
      rev: ref.kind === 'revision' ? ref.rev : undefined,
      onChange: () => a && setGutter(a.gutter),
      onClose: () => closeRef.current(),
    });
    setGutter(a.gutter);
    return () => {
      a?.dispose();
      setGutter(null);
    };
  }, [key]);
  return gutter;
}

/**
 * 重算期间（slots 为 null）沿用上次的列：列宽不变，正文不会左右跳动；行数没变时图标位置仍然正确，继续显示。
 * 此时行号可能已与内容脱节，点击先记下，结果就绪且行数没变时再执行，不让用户觉得点了没反应。
 */
export function useSteadySlots(slots: GutterSlot[] | null, lines: number, key: string): GutterSlot[] {
  const last = useRef<{ slots: GutterSlot[]; lines: number; key: string } | null>(null);
  if (slots) last.current = { slots, lines, key };
  const queued = useRef<{ id: string; lines: number; key: string; click: Parameters<NonNullable<GutterSlot['onClick']>>[0] } | null>(null);
  useEffect(() => {
    const q = queued.current;
    if (!slots) return;
    queued.current = null;
    if (q?.key === key && q.lines === lines) slots.find((s) => s.id === q.id)?.onClick?.(q.click);
  }, [slots]);
  return useMemo(() => {
    const old = last.current;
    if (slots) return slots;
    if (old?.key !== key) return [];
    return old.slots.map((s) => ({ ...s, onClick: (click) => void (queued.current = { id: s.id, lines, key, click }), cell: old.lines === lines ? s.cell : () => null }));
  }, [slots, lines, key]);
}

// ── 提交复选框 ──

const includeText = () => tr('Include into commit', '包含到提交');

/** 某一行上应显示的复选框；统一视图与并排视图共用。 */
export interface CheckModel {
  /** 块复选框所在的右侧行 → 改动块下标。 */
  lead: Map<number, number>;
  /** 每侧行号 → 可逐行勾选的改动块下标；悬停时才显示的除外。 */
  partial: Record<Side, Map<number, number>>;
  /** 每侧行号 → 属于当前 changelist 的改动块下标（用于悬停）。 */
  own: Record<Side, Map<number, number>>;
  /** 忽略策略隐藏了部分行的块：每侧行号 → 下标。 */
  bar: Record<Side, Map<number, number>>;
}

export function checkModel(c: LocalContext, byHunk: readonly LineFragment[][], chunks: readonly Chunk[]): CheckModel {
  const m: CheckModel = { lead: new Map(), partial: { left: new Map(), right: new Map() }, own: { left: new Map(), right: new Map() }, bar: { left: new Map(), right: new Map() } };
  const list = c.doc.file.local!.changelistId;
  const lead = new Map(chunks.filter((x) => x.lead && !x.partial).map((x) => [x.hunk!, x]));
  c.info.hunks.forEach((h, i) => {
    if (h.changelistId !== list) return;
    const mixed = linesState(c.selection, h) === 'mixed';
    if (!mixed) m.lead.set((lead.get(i)?.right ?? h.work)[0], i);
    for (const side of ['left', 'right'] as const) {
      const [s, e] = side === 'left' ? h.base : h.work;
      const bar = !mixed && (hiddenLines(h, byHunk[i], 'left') || hiddenLines(h, byHunk[i], 'right'));
      for (let l = s; l < e; l++) {
        m.own[side].set(l, i);
        if (mixed) m.partial[side].set(l, i);
        if (bar) m.bar[side].set(l, i);
      }
    }
  });
  return m;
}

/**
 * 复选框列。locate 把编辑器行换算为某侧的行，lead 把编辑器行换算为块复选框的右侧行号。
 */
export function checkSlots(
  ctx: LocalContext,
  model: CheckModel,
  locate: (line: number) => { side: Side; line: number } | null,
  leadLine: (line: number) => number | null,
  id: string,
): GutterSlot[] {
  const { hunks } = ctx.info;
  const at = (line: number) => {
    const lead = leadLine(line);
    const block = lead === null ? undefined : model.lead.get(lead);
    if (block !== undefined) return { kind: 'block' as const, hunk: hunks[block] };
    const p = locate(line);
    if (!p) return null;
    if (model.partial[p.side].has(p.line)) return { kind: 'line' as const, ...p, on: lineIncluded(ctx.selection, p.side, p.line) };
    const own = model.own[p.side].get(p.line);
    return own === undefined ? null : { kind: 'hover' as const, ...p, on: linesState(ctx.selection, hunks[own]) === 'on' };
  };
  const cell = (on: boolean) => ({ icon: on ? 'gutterCheckBoxSelected' : 'gutterCheckBox', role: 'checkbox' as const, checked: on, title: includeText() });
  const slots: GutterSlot[] = [
    {
      id: `${id}-check`,
      className: 'diff-g-check',
      width: 18,
      usesHover: true,
      cell(line, { hovered }) {
        const x = at(line);
        if (!x || (x.kind === 'hover' && !hovered)) return null;
        const on = x.kind === 'block' ? linesState(ctx.selection, x.hunk) === 'on' : x.on;
        return { key: `${x.kind}-${on}`, ...cell(on), className: x.kind === 'hover' ? 'diff-g-ghost' : undefined };
      },
      onClick({ line }) {
        const x = at(line);
        if (!x) return;
        if (x.kind === 'block') toggleHunk(ctx, x.hunk);
        else toggleLine(ctx, x.side, x.line, !x.on);
      },
    },
  ];
  if (model.bar.left.size || model.bar.right.size) {
    const bar = (line: number) => {
      const p = locate(line);
      return p ? model.bar[p.side].get(p.line) : undefined;
    };
    slots.push({
      id: `${id}-bar`,
      className: 'diff-g-bar',
      width: 5,
      cell: (line) =>
        bar(line) === undefined
          ? null
          : {
              key: 'bar',
              className: 'diff-g-barcell',
              role: 'button',
              title: tr(
                'Some changes in this chunk are now ignored in the diff view.\nBy selecting the checkbox, you will include all the lines indicated by this bar to commit.',
                '此块中的部分更改在差异视图中被忽略。\n勾选复选框会将此竖条标出的所有行包含到提交。',
              ),
            },
      onClick({ line }) {
        const i = bar(line);
        if (i !== undefined) toggleHunk(ctx, hunks[i]);
      },
    });
  }
  return slots;
}

