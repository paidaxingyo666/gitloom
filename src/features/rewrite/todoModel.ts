/**
 * 交互式变基条目的编辑规则，移植自 IDEA 的 GitRebaseTodoModel。
 * 行按执行顺序（旧 → 新）排列；squash/fixup 子项用 root 指向组根，且总是紧跟在组根之后。
 */
import type { Hash, RebaseEntry } from '@/api/contract';
import { joinMessages, trimAutosquash } from './squashMessage';

export type TodoAction = 'pick' | 'edit' | 'reword' | 'drop';

export interface TodoRow {
  readonly hash: Hash;
  /** 子项（root 存在）时无意义，统一为 pick。 */
  readonly action: TodoAction;
  /** action 为 reword 时的新消息。 */
  readonly message?: string;
  readonly root?: Hash;
}

export type Todo = readonly TodoRow[];

/** 查询提交的原始消息。 */
export type MessageOf = (hash: Hash) => string;

const at = (t: Todo, hash: Hash) => t.findIndex((r) => r.hash === hash);
export const isRoot = (t: Todo, i: number) => t[i + 1]?.root !== undefined && t[i + 1].root === t[i].hash;
const lastOfGroup = (t: Todo, root: Hash) => {
  let last = at(t, root);
  while (t[last + 1]?.root === root) last++;
  return last;
};
const asc = (rows: readonly number[]) => [...rows].sort((a, b) => a - b);

function place(t: Todo, group: readonly TodoRow[], position: number): TodoRow[] {
  const set = new Set(group.map((r) => r.hash));
  const rest = t.filter((r) => !set.has(r.hash));
  const p = Math.max(0, Math.min(position, rest.length));
  return [...rest.slice(0, p), ...group, ...rest.slice(p)];
}

/** 子项离组后落在组的最后一项之后，不打断仍在组内的提交。 */
function leave(t: Todo, row: TodoRow, as: Omit<TodoRow, 'hash' | 'root'>): TodoRow[] {
  return place(t, [{ hash: row.hash, ...as }], lastOfGroup(t, row.root!));
}

function setAction(t: Todo, rows: readonly number[], as: Omit<TodoRow, 'hash' | 'root'>): Todo {
  let out = [...t];
  for (const hash of asc(rows).reverse().map((i) => t[i].hash)) {
    const i = at(out, hash);
    if (out[i].root) out = leave(out, out[i], as);
    else out[i] = { hash, ...as };
  }
  return out;
}

const some = (t: Todo, rows: readonly number[], action: TodoAction) => rows.some((i) => !!t[i].root || t[i].action !== action);
export const canPick = (t: Todo, rows: readonly number[]) => some(t, rows, 'pick');
export const canEdit = (t: Todo, rows: readonly number[]) => some(t, rows, 'edit');
export const canDrop = (t: Todo, rows: readonly number[]) => some(t, rows, 'drop');
export const canReword = (t: Todo, rows: readonly number[]) => rows.length === 1 && !t[rows[0]].root;

export const pick = (t: Todo, rows: readonly number[]) => setAction(t, rows, { action: 'pick' });
export const edit = (t: Todo, rows: readonly number[]) => setAction(t, rows, { action: 'edit' });

/** 改回原文时自动恢复为 pick。 */
export function reword(t: Todo, row: number, message: string, original: string): Todo {
  return setAction(t, [row], message === original ? { action: 'pick' } : { action: 'reword', message });
}

export function drop(t: Todo, rows: readonly number[]): Todo {
  const picked = asc(rows).map((i) => t[i]);
  // 丢弃组根等于丢弃整组。
  const roots = new Set(picked.filter((r) => !r.root).map((r) => r.hash));
  const flat = t.map((r) => (roots.has(r.hash) || (r.root && roots.has(r.root)) ? { hash: r.hash, action: 'drop' as const } : r));
  return setAction(flat, picked.filter((r) => r.root && !roots.has(r.root)).map((r) => at(flat, r.hash)), { action: 'drop' });
}

/** squash/fixup 实际作用的行：单选时并入上方最近一个保留的提交。 */
export function uniteTargets(t: Todo, rows: readonly number[]): number[] {
  const s = asc(rows);
  if (s.length !== 1) return s;
  for (let i = s[0] - 1; i >= 0; i--) if (!t[i].root && t[i].action !== 'drop') return [i, s[0]];
  return s;
}

export function canUnite(t: Todo, rows: readonly number[]): boolean {
  const s = uniteTargets(t, rows);
  if (s.length < 2) return false;
  const first = t[s[0]];
  const root = first.root ?? (isRoot(t, s[0]) ? first.hash : null);
  return !root || s.slice(1).some((i) => t[i].root !== root);
}

export interface United {
  todo: Todo;
  /** 组根所在行。 */
  root: number;
  /** 本次新并入的提交。 */
  added: Hash[];
}

export function unite(t: Todo, rows: readonly number[]): United {
  const s = uniteTargets(t, rows);
  const root = t[s[0]].root ?? t[s[0]].hash;
  const added = new Set<Hash>();
  for (const i of s.slice(1)) {
    if (t[i].root === root) continue;
    added.add(t[i].hash);
    if (!t[i].root) for (const r of t) if (r.root === t[i].hash) added.add(r.hash);
  }
  const base = t.map((r) => (r.hash === root && r.action === 'drop' ? { hash: r.hash, action: 'pick' as const } : r));
  const children = [...added].map((hash) => ({ hash, action: 'pick' as const, root }));
  const rest = base.filter((r) => !added.has(r.hash));
  const todo = place(rest, children, lastOfGroup(rest, root) + 1);
  return { todo, root: at(todo, root), added: [...added] };
}

/** 把一行移到 to；组根带着整组走，拖进组内自动成为子项，拖出组恢复为 pick。 */
export function moveRow(t: Todo, from: number, to: number): Todo {
  const row = t[from];
  let list: Todo = t;
  let group: TodoRow[];
  if (row.root) {
    const last = lastOfGroup(t, row.root);
    list = leave(t, row, { action: 'pick' });
    if (last === to) return list.map((r) => (r.hash === row.hash ? { ...r, root: row.root } : r));
    group = [{ hash: row.hash, action: 'pick' }];
  } else group = t.filter((r) => r === row || r.root === row.hash);
  const out = place(list, group, to);
  const next = out[at(out, group[group.length - 1].hash) + 1];
  if (!next?.root) return out;
  const ids = new Set(group.map((r) => r.hash));
  return out.map((r) => (ids.has(r.hash) ? { hash: r.hash, action: 'pick' as const, root: next.root } : r));
}

/** 组根与它的子项同时选中时只需移动组根。 */
const movable = (t: Todo, rows: readonly number[]) => {
  const roots = new Set(rows.map((i) => t[i].hash));
  return asc(rows).filter((i) => !t[i].root || !roots.has(t[i].root!));
};
const sizeOf = (t: Todo, i: number) => (t[i].root ? 1 : lastOfGroup(t, t[i].hash) - i + 1);

/** 整体上移或下移一行；到头时返回 null。 */
export function moveRows(t: Todo, rows: readonly number[], dir: 1 | -1): Todo | null {
  const s = movable(t, rows);
  if (!s.length) return null;
  if (dir < 0 ? s[0] === 0 : s[s.length - 1] + sizeOf(t, s[s.length - 1]) >= t.length) return null;
  let out = t;
  for (const hash of (dir < 0 ? s : [...s].reverse()).map((i) => t[i].hash)) {
    const i = at(out, hash);
    out = moveRow(out, i, i + dir);
  }
  return out;
}

/** 拖动：把选中的行放到 gap 处（0..n，表示插在第 gap 行之前）。 */
export function dropRows(t: Todo, rows: readonly number[], gap: number): Todo {
  const moved = movable(t, rows);
  const group = new Set(moved.map((i) => t[i].hash));
  const inside = (r: TodoRow) => group.has(r.hash) || (!!r.root && group.has(r.root));
  // 以落点前最后一个不动的行为基准，逐个接在其后，结果与选中顺序一致。
  let anchor: Hash | undefined;
  for (let i = gap - 1; i >= 0 && !anchor; i--) if (!inside(t[i])) anchor = t[i].hash;
  let out = t;
  for (const hash of moved.map((i) => t[i].hash)) {
    const from = at(out, hash);
    const size = sizeOf(out, from);
    const a = anchor ? at(out, anchor) + 1 : 0;
    const to = a > from ? a - size : a;
    if (to !== from) out = moveRow(out, from, to);
    const end = at(out, hash);
    anchor = out[end + size - 1].hash;
  }
  return out;
}

/** 组根或普通行当前会产生的提交消息。 */
export const messageOf = (r: TodoRow, original: MessageOf) => r.message ?? original(r.hash);

/** 由后端给出的条目建立初始状态：drop 挪到末尾，autosquash 排好的组预先合并消息。 */
export function fromEntries(entries: readonly RebaseEntry[], original: MessageOf): Todo {
  const out: TodoRow[] = [];
  for (const e of entries) {
    if (e.action === 'drop') continue;
    const prev = out[out.length - 1];
    if (!prev || (e.action !== 'fixup' && e.action !== 'squash')) {
      out.push(e.message !== undefined && e.message !== original(e.hash) ? { hash: e.hash, action: 'reword', message: e.message } : { hash: e.hash, action: e.action === 'edit' ? 'edit' : 'pick' });
      continue;
    }
    const root = prev.root ?? prev.hash;
    out.push({ hash: e.hash, action: 'pick', root });
    const i = at(out, root);
    const own = original(e.hash);
    const extra = trimAutosquash(own);
    let message: string | undefined;
    if (e.message !== undefined) message = e.message;
    else if (extra.trim() && e.action === 'squash') message = joinMessages(messageOf(out[i], original), extra);
    else if (extra.trim() && own.startsWith('amend! ')) message = extra;
    if (message !== undefined) out[i] = { hash: root, action: 'reword', message };
  }
  for (const e of entries) if (e.action === 'drop') out.push({ hash: e.hash, action: 'drop' });
  return out;
}

/** squash 一律导出为“根 reword + 子项 fixup”，git 只在根处需要一次消息。 */
export const toEntries = (t: Todo): RebaseEntry[] =>
  t.map((r) => (r.root ? { action: 'fixup', hash: r.hash } : { action: r.action, hash: r.hash, ...(r.message !== undefined ? { message: r.message } : null) }));

export const sameTodo = (a: Todo, b: Todo) =>
  a === b || (a.length === b.length && a.every((r, i) => r.hash === b[i].hash && r.action === b[i].action && r.root === b[i].root && r.message === b[i].message));

/** 撤销栈，最多保留 10 个状态（含当前）。 */
export interface TodoHistory {
  readonly states: readonly Todo[];
  readonly index: number;
}
const MAX_STATES = 10;
export const startHistory = (t: Todo): TodoHistory => ({ states: [t], index: 0 });
export const current = (h: TodoHistory) => h.states[h.index];
export function push(h: TodoHistory, t: Todo): TodoHistory {
  if (sameTodo(current(h), t)) return h;
  const states = [...h.states.slice(0, h.index + 1), t].slice(-MAX_STATES);
  return { states, index: states.length - 1 };
}
export const undo = (h: TodoHistory): TodoHistory => (h.index > 0 ? { ...h, index: h.index - 1 } : h);
export const redo = (h: TodoHistory): TodoHistory => (h.index < h.states.length - 1 ? { ...h, index: h.index + 1 } : h);
