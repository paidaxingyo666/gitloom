/** 部分提交：块与行的包含、移动到其他 changelist。勾选状态存在提交功能的 inclusion 中。 */
import { rpc } from '@/api/client';
import type { ChangeHunk, LineRange } from '@/api/contract';
import { type FileSelection, setFileSelection } from '@/features/commit/inclusion';
import { type Lines, countLines as countRangeLines, intersect, linesState, normalizeRanges, toggleLines } from '@/features/commit/lines';
import { openHunkCommit } from '@/features/commit/inPlace';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useChanges } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import { currentProject } from '@/state/project';
import type { Anchor, MenuEntry } from '@/ui';
import { type DiffDoc, type Hunks, fileId } from './doc';
import { type Side, isEmpty, touchesLines } from './model';

/** 选中的行，按两侧分列；统一视图可能同时涉及两侧。counts 为两侧总行数。 */
export interface LineTarget {
  left: LineRange[];
  right: LineRange[];
  counts: Record<Side, number>;
}

export interface LocalContext {
  doc: DiffDoc;
  info: Hunks;
  selection: FileSelection;
}

const listOf = (c: LocalContext) => c.doc.file.local!.changelistId;
export const ownHunks = (c: LocalContext) => c.info.hunks.filter((h) => h.changelistId === listOf(c));

export const affectedHunks = (hunks: readonly ChangeHunk[], t: LineTarget) =>
  hunks.filter((h) => touchesLines(h.base, t.left, t.counts.left) || touchesLines(h.work, t.right, t.counts.right));

const covers = (sel: readonly LineRange[], r: LineRange) => countRangeLines(intersect(normalizeRanges(sel), [[...r]])) === r[1] - r[0];

/** 选区没有盖住整块，或该块已经拆开：动作按行执行，否则按块执行。 */
export function isPartly(h: ChangeHunk, t: LineTarget, sel: FileSelection): boolean {
  if (linesState(sel, h) === 'mixed') return true;
  return (t.right.length > 0 && !isEmpty(h.work) && !covers(t.right, h.work)) || (t.left.length > 0 && !isEmpty(h.base) && !covers(t.left, h.base));
}

export function setLines(c: LocalContext, lines: Lines, include: boolean) {
  const next = toggleLines(c.selection, ownHunks(c), lines, include);
  setFileSelection(listOf(c), fileId(c.doc.file), next, { hunks: c.info.hunks, workHash: c.info.workHash, workText: c.doc.state.right!.saved });
}

const wholeOf = (hunks: readonly ChangeHunk[]): Lines => ({ base: hunks.map((h) => h.base), work: hunks.map((h) => h.work) });

export const toggleHunk = (c: LocalContext, h: ChangeHunk) => setLines(c, wholeOf([h]), linesState(c.selection, h) !== 'on');

export const toggleLine = (c: LocalContext, side: Side, line: number, include: boolean) =>
  setLines(c, side === 'left' ? { base: [[line, line + 1]], work: [] } : { base: [], work: [[line, line + 1]] }, include);

/** 总复选框的状态；没有属于当前 changelist 的块时不显示。 */
export function totalState(c: LocalContext): 'on' | 'off' | 'mixed' | null {
  const states = ownHunks(c).map((h) => linesState(c.selection, h));
  if (!states.length) return null;
  return states.every((s) => s === 'on') ? 'on' : states.every((s) => s === 'off') ? 'off' : 'mixed';
}

export const setAll = (c: LocalContext, include: boolean) => setFileSelection(listOf(c), fileId(c.doc.file), include ? 'all' : 'none');

/** 快捷键动作 “Include Lines into Commit”：涉及的块中有任一未包含则整体包含，否则整体排除。 */
export function toggleSelected(c: LocalContext, t: LineTarget) {
  const hit = affectedHunks(ownHunks(c), t);
  if (hit.length) setLines(c, wholeOf(hit), hit.some((h) => linesState(c.selection, h) !== 'on'));
}

/** 选中的块都不属于当前 changelist 时直接移进来，否则让用户选择目标。只移动整块。 */
export async function moveSelected(c: LocalContext, t: LineTarget) {
  const hit = affectedHunks(c.info.hunks, t);
  if (!hit.length) return;
  const inactive = hit.every((h) => h.changelistId !== listOf(c));
  const project = currentProject().id;
  const to = inactive ? listOf(c) : await services.chooseChangelist(tr('Move to Another Changelist', '移动到其他变更列表'));
  if (!to) return;
  try {
    await c.doc.flush();
    await rpc('changes.moveHunks', { project, file: fileId(c.doc.file), hunks: hit.map(({ base, work }) => ({ base, work })), to });
  } catch (e) {
    notifyError(tr('Cannot Move Changes', '无法移动更改'), e);
  }
}

/** 光标或选区只落在当前 changelist 的一个块上时返回它，供就地提交。 */
export function singleHunk(c: LocalContext, t: LineTarget): ChangeHunk | null {
  const hit = affectedHunks(c.info.hunks, t);
  return hit.length === 1 && hit[0].changelistId === listOf(c) ? hit[0] : null;
}

export async function commitSelected(c: LocalContext, t: LineTarget, anchor: Anchor) {
  const hunk = singleHunk(c, t);
  if (!hunk) return;
  await c.doc.flush();
  openHunkCommit({ file: fileId(c.doc.file), listId: listOf(c), hunk, workHash: c.info.workHash }, anchor);
}

const hasLine = (r: Lines) => r.base.length + r.work.length > 0;

/** 右键菜单中的部分提交动作；文案与可用条件同 LocalTrackerDiffUtil。 */
export function partialMenu(c: LocalContext, t: LineTarget): MenuEntry[] {
  const all = affectedHunks(c.info.hunks, t);
  const inactive = all.length > 0 && all.every((h) => h.changelistId !== listOf(c));
  const name = useChanges.getState().snapshot?.changelists.find((l) => l.id === listOf(c))?.name ?? '';
  const out: MenuEntry[] = [
    inactive
      ? { action: 'diff.moveToChangelist', text: tr(`Move to '${short(name)}' Changelist`, `移动到变更列表“${short(name)}”`) }
      : 'diff.moveToChangelist',
  ];
  const own = affectedHunks(ownHunks(c), t);
  const partly = own.some((h) => isPartly(h, t, c.selection));
  if (!own.length || !partly) {
    const chunk = (include: boolean): MenuEntry => ({
      text: include ? tr('Include Selected Chunks into Commit', '将所选块包含到提交') : tr('Exclude Selected Chunks from Commit', '从提交中排除所选块'),
      disabled: !own.some((h) => linesState(c.selection, h) !== (include ? 'on' : 'off')),
      run: () => setLines(c, wholeOf(own), include),
    });
    return [...out, chunk(false), chunk(true)];
  }
  const rows = wholeOf(own);
  const lines: Lines = { base: intersect(normalizeRanges(t.left), normalizeRanges(rows.base)), work: intersect(normalizeRanges(t.right), normalizeRanges(rows.work)) };
  const splits = own.some((h) => linesState(c.selection, h) !== 'mixed') ? own.length : 0;
  const pre = splits === 0 ? '' : splits === 1 ? tr('Split Chunk and ', '拆分块并') : tr('Split Chunks and ', '拆分多个块并');
  const single = countRangeLines(normalizeRanges(t.left)) + countRangeLines(normalizeRanges(t.right)) === 1;
  const what = single ? tr('Current Line', '当前行') : tr('Selected Lines', '所选行');
  const state = rowsState(c.selection, lines);
  const act = (include: boolean): MenuEntry => ({
    text: include ? tr(`${pre}Include ${what} into Commit`, `${pre}将${what}包含到提交`) : tr(`${pre}Exclude ${what} from Commit`, `${pre}从提交中排除${what}`),
    disabled: !hasLine(lines) || state === (include ? 'on' : 'off'),
    run: () => setLines(c, lines, include),
  });
  return [...out, act(false), act(true)];
}

/** 若干行整体的包含状态。 */
function rowsState(sel: FileSelection, l: Lines): 'on' | 'off' | 'mixed' {
  const none: LineRange = [0, 0];
  const parts = [...l.base.map((r) => linesState(sel, { base: r, work: none })), ...l.work.map((r) => linesState(sel, { base: none, work: r }))];
  return parts.every((p) => p === 'on') ? 'on' : parts.every((p) => p === 'off') ? 'off' : 'mixed';
}

const short = (s: string) => (s.length > 40 ? `${s.slice(0, 20)}…${s.slice(-19)}` : s);
