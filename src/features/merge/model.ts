/**
 * 三方合并的状态模型（MergeModelBase / MergeConflictModel / TextMergeChange 的对应实现）。
 * 结果区初值为 base；每处变更记录已解决的侧与它在结果区中的行区间。
 * 状态放在编辑器的 StateField 中，随撤销历史一起回退。
 */
import type { LineRange, MergeChunk } from '@/api/contract';
import { invertedEffects, isolateHistory } from '@codemirror/commands';
import { type ChangeSet, ChangeSet as Changes, type EditorState, type Extension, StateEffect, StateField, type Text, type Transaction, type TransactionSpec } from '@codemirror/state';
import { type DiffColor, lineEdits, lineEnd, lineStart, replaceLinesChange, updateRangeOnModification } from '@/ui/editor';

export type Side = 'left' | 'right';
export type ApplySide = Side | 'base';
export const other = (s: Side): Side => (s === 'left' ? 'right' : 'left');

/** 一处变更中不随操作改变的部分。 */
export interface MergeDef {
  index: number;
  type: DiffColor;
  conflict: boolean;
  resolvable: boolean;
  left: LineRange;
  base: LineRange;
  right: LineRange;
  leftChanged: boolean;
  rightChanged: boolean;
  inner: MergeChunk['inner'];
}

export interface MergeState {
  start: number;
  end: number;
  left: boolean;
  right: boolean;
  /** 冲突已应用过一侧：另一侧改为追加。 */
  oneside: boolean;
}

export interface MergeTextSet {
  left: readonly string[];
  base: readonly string[];
  right: readonly string[];
}

export const toLines = (text: string): string[] => text.split('\n');

export const toDefs = (chunks: readonly MergeChunk[]): MergeDef[] =>
  chunks.map((c, index) => ({
    index,
    type: c.type === 'inserted' ? 'added' : c.type,
    conflict: c.type === 'conflict',
    resolvable: c.resolvable,
    left: c.left,
    base: c.base,
    right: c.right,
    leftChanged: c.leftChanged,
    rightChanged: c.rightChanged,
    inner: c.inner,
  }));

export const initialStates = (defs: readonly MergeDef[]): MergeState[] => defs.map((d) => ({ start: d.base[0], end: d.base[1], left: false, right: false, oneside: false }));

export const isResolved = (s: MergeState) => s.left && s.right;
export const isChanged = (d: MergeDef, side: ApplySide) => (side === 'base' ? true : side === 'left' ? d.leftChanged : d.rightChanged);
const isEmpty = (r: LineRange) => r[0] === r[1];

export function linesOf(doc: Text, start: number, end: number): string[] {
  return start >= end || start >= doc.lines ? [] : doc.sliceString(lineStart(doc, start), lineEnd(doc, end - 1)).split('\n');
}

/** 结果区中该处的内容仍与 base 一致，自动应用不会覆盖手工修改。 */
export function isUntouched(doc: Text, d: MergeDef, s: MergeState, base: readonly string[]): boolean {
  const n = s.end - s.start;
  if (n !== d.base[1] - d.base[0] || s.end > doc.lines) return false;
  for (let i = 0; i < n; i++) if (doc.line(s.start + i + 1).text !== base[d.base[0] + i]) return false;
  return true;
}

export function canAuto(doc: Text, d: MergeDef, s: MergeState, side: ApplySide, base: readonly string[]): boolean {
  if (d.conflict) return side === 'base' && d.resolvable && !s.left && !s.right && isUntouched(doc, d, s, base);
  return !isResolved(s) && isChanged(d, side) && isUntouched(doc, d, s, base);
}

/** 在同一事务内依次执行多步操作；最后得到合并后的文本变更与新状态。 */
export class MergeEdit {
  doc: Text;
  states: MergeState[];
  changes: ChangeSet;

  constructor(
    doc: Text,
    states: readonly MergeState[],
    readonly defs: readonly MergeDef[],
    readonly texts: MergeTextSet,
  ) {
    this.doc = doc;
    this.states = [...states];
    this.changes = Changes.empty(doc.length);
  }

  private patch(i: number, p: Partial<MergeState>) {
    this.states[i] = { ...this.states[i], ...p };
  }

  resolve(i: number, side?: Side) {
    this.patch(i, side ? { [side]: true } : { left: true, right: true });
  }

  /** 冲突只忽略一侧；whole 或普通变更则整体标记为已解决。结果内容不变。 */
  ignore(i: number, side: Side, whole: boolean) {
    this.resolve(i, !this.defs[i].conflict || whole ? undefined : side);
  }

  accept(i: number, side: Side, whole: boolean) {
    const d = this.defs[i];
    const s = this.states[i];
    if (s[side]) return;
    if (!isChanged(d, side)) return this.resolve(i);
    const lines = this.texts[side].slice(...d[side]);
    if (!d.conflict) {
      this.replace(i, lines);
      return this.resolve(i);
    }
    if (s.oneside) this.append(i, lines);
    else this.replace(i, lines);
    if (whole || isEmpty(d[other(side)])) this.resolve(i);
    else this.patch(i, { oneside: true, [side]: true });
  }

  /** 用自动解决得到的文本替换并整体标记为已解决。 */
  applyResolved(i: number, lines: readonly string[]) {
    this.replace(i, lines);
    this.resolve(i);
  }

  reset(i: number) {
    this.replace(i, this.texts.base.slice(...this.defs[i].base));
    this.patch(i, { left: false, right: false, oneside: false });
  }

  private replace(i: number, lines: readonly string[]) {
    const { start, end } = this.states[i];
    this.edit(i, [start, end], lines, start);
  }

  private append(i: number, lines: readonly string[]) {
    const { start, end } = this.states[i];
    this.edit(i, [end, end], lines, start);
  }

  private edit(i: number, range: LineRange, lines: readonly string[], ownStart: number) {
    const spec = replaceLinesChange(this.doc, range, lines);
    if (spec) {
      const cs = Changes.of(spec, this.doc.length);
      this.doc = cs.apply(this.doc);
      this.changes = this.changes.compose(cs);
    }
    const end = range[0] + lines.length;
    const shift = end - range[1];
    this.patch(i, { start: ownStart, end });
    // 相接的变更必须落在新内容之外，否则随后应用它们会覆盖这里的结果。
    for (let j = i - 1; j >= 0 && this.states[j].end > ownStart; j--) this.patch(j, { start: Math.min(this.states[j].start, ownStart), end: ownStart });
    for (let j = i + 1; j < this.states.length; j++) {
      const s = this.states[j];
      const start = Math.max(s.start + shift, end);
      const to = Math.max(s.end + shift, start);
      if (start !== s.start || to !== s.end) this.patch(j, { start, end: to });
    }
  }
}

// ── 编辑器状态 ──

interface MergeModel {
  defs: readonly MergeDef[];
  states: readonly MergeState[];
}

const setStates = StateEffect.define<readonly MergeState[]>();
/** 重新开始合并（载入新的比较结果）。 */
export const setModel = StateEffect.define<MergeModel>();

export const mergeField = StateField.define<MergeModel>({
  create: () => ({ defs: [], states: [] }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setModel)) return e.value;
    if (tr.docChanged && v.states.length) {
      const states = followEdit(v.defs, v.states, tr);
      if (states !== v.states) v = { ...v, states };
    }
    // 合并撤销步骤时效果按从新到旧排列，最后一个即最早的快照。
    for (const e of tr.effects) if (e.is(setStates)) v = { ...v, states: e.value };
    return v;
  },
});

/** 手工编辑后各处区间的新位置；内容未受影响时返回原数组。 */
function followEdit(defs: readonly MergeDef[], states: readonly MergeState[], tr: Transaction): readonly MergeState[] {
  let next = states;
  for (const edit of lineEdits(tr.changes, tr.startState.doc, tr.newDoc)) {
    const from = next;
    next = from.map((s, i) => {
      const { range } = updateRangeOnModification([s.start, s.end], edit);
      if (range[0] === s.start && range[1] === s.end) return s;
      const gone = s.end > s.start && range[0] === range[1];
      // 待删除的内容被用户亲手删掉，等同于已应用。
      const done = gone && defs[i].type === 'deleted' && !isResolved(s);
      return { ...s, start: range[0], end: range[1], ...(done && { left: true, right: true }) };
    });
    if (next.every((s, i) => s === from[i])) next = from;
  }
  return next;
}

export const mergeExtension: Extension = [
  mergeField,
  invertedEffects.of((tr) => {
    const before = tr.startState.field(mergeField, false);
    const after = tr.state.field(mergeField, false);
    if (!before || !after || before.states === after.states || before.defs !== after.defs) return [];
    return [setStates.of(before.states)];
  }),
];

/** 对当前文档执行一组合并操作，作为单独一步可撤销的编辑；没有变化时返回 null。 */
export function mergeCommand(state: EditorState, texts: MergeTextSet, run: (e: MergeEdit) => void): TransactionSpec | null {
  const { defs, states } = state.field(mergeField);
  const edit = new MergeEdit(state.doc, states, defs, texts);
  run(edit);
  if (edit.changes.empty && edit.states.every((s, i) => s === states[i])) return null;
  return { changes: edit.changes, effects: setStates.of(edit.states), userEvent: 'merge', annotations: isolateHistory.of('full') };
}

export function countUnresolved(defs: readonly MergeDef[], states: readonly MergeState[]): { changes: number; conflicts: number } {
  let changes = 0;
  let conflicts = 0;
  defs.forEach((d, i) => {
    if (isResolved(states[i])) return;
    if (d.conflict) conflicts++;
    else changes++;
  });
  return { changes, conflicts };
}
