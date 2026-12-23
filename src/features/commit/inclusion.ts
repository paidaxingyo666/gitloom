/**
 * 提交勾选的共享状态。提交窗口的树、差异查看器的块/行复选框都读写这里，写入后另一方立即更新。
 *
 * 勾选以“changelist × 文件”为单位：同一文件的块分属多个 changelist 时，每个 changelist 各有一份。
 * 差异查看器的用法（listId 取 DiffFile.local.changelistId，未版本文件用空串）：
 *
 *   const sel = useFileSelection(listId, file);          // 'all' | 'none' | PartialSelection
 *   const { hunks, workHash } = await rpc('changes.hunks', …);
 *   const own = hunks.filter((h) => h.changelistId === listId);
 *   linesState(sel, hunk)                                // 某块复选框的状态：on / off / mixed
 *   const next = toggleLines(sel, own, { base: [hunk.base], work: [hunk.work] }, true);   // 块或任意若干行
 *   setFileSelection(listId, file, next, { hunks, workHash, workText });
 *
 * linesState / toggleLines 从 './lines' 引入。只有修改、重命名的文本文件能部分勾选，其余只能用 'all' / 'none'。
 * 文件在外部被编辑后，勾选的行由这里自动重新映射，查看器重新读取即可。
 */
import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { ChangeHunk, ChangesSnapshot, CommitItem, FileId, LineSelection, LocalChange } from '@/api/contract';
import { fileKey, useChanges } from '@/state/changes';
import { coalesced, useProject } from '@/state/project';
import { collapse, expand, includedBlocks, linesOf, remapLines, toSelection, union, type Lines } from './lines';

export interface PartialSelection extends LineSelection {
  /** 勾选了至少一行的块数与文件的总块数（跨全部 changelist），树上显示 “x of y changes”。 */
  included: number;
  total: number;
  /** 计算这份选择时的工作区文本，外部编辑后据此重新映射。 */
  workText: string;
}
export type FileSelection = 'all' | 'none' | PartialSelection;

/** 写入部分选择时的依据：changes.hunks 的完整返回（全部 changelist 的块）与对应的工作区文本。 */
export interface HunkInfo {
  hunks: readonly ChangeHunk[];
  workHash: string;
  workText: string;
}

interface State {
  /** 完全勾选的键，见 changeKey。 */
  included: ReadonlySet<string>;
  /** 只勾选了部分行的键。与 included 不相交。 */
  partial: ReadonlyMap<string, PartialSelection>;
  /** 曾经勾选过的活动列表改动（fileKey）；Mod+K 不会把用户取消过的文件再勾回来。 */
  known: ReadonlySet<string>;
}

export const useInclusion = create<State>(() => ({ included: new Set(), partial: new Map(), known: new Set() }));

/** 勾选键。未版本文件的 listId 为空串。 */
export const changeKey = (listId: string, f: FileId) => `${listId}\u0000${fileKey(f)}`;
const fileOfKey = (key: string) => key.slice(key.indexOf('\u0000') + 1);
const listOfKey = (key: string) => key.slice(0, key.indexOf('\u0000'));

const select = (s: State, key: string): FileSelection => s.partial.get(key) ?? (s.included.has(key) ? 'all' : 'none');
export const fileSelection = (listId: string, f: FileId): FileSelection => select(useInclusion.getState(), changeKey(listId, f));
export const useFileSelection = (listId: string, f: FileId): FileSelection => useInclusion((s) => select(s, changeKey(listId, f)));

export function setFileSelection(listId: string, f: FileId, sel: 'all' | 'none' | Lines, info?: HunkInfo) {
  const key = changeKey(listId, f);
  const s = useInclusion.getState();
  const included = new Set(s.included);
  const partial = new Map(s.partial);
  included.delete(key);
  partial.delete(key);
  if (sel === 'all') included.add(key);
  else if (sel !== 'none') {
    if (!info) throw new Error('partial selection requires hunks');
    const own = info.hunks.filter((h) => h.changelistId === listId);
    partial.set(key, { ...toSelection(sel, info.workHash), workText: info.workText, included: includedBlocks(sel, own), total: info.hunks.length });
  }
  update(included, partial);
}

/** 整体替换勾选集；仍在 keepPartial 中的部分选择保留。 */
export function setIncluded(included: ReadonlySet<string>, keepPartial: (key: string) => boolean = () => false) {
  const partial = new Map([...useInclusion.getState().partial].filter(([k]) => !included.has(k) && keepPartial(k)));
  update(new Set(included), partial);
}

function update(included: ReadonlySet<string>, partial: ReadonlyMap<string, PartialSelection>) {
  const active = useChanges.getState().snapshot?.changelists.find((l) => l.active)?.id;
  const known = new Set(useInclusion.getState().known);
  for (const k of [...included, ...partial.keys()]) if (listOfKey(k) === active) known.add(fileOfKey(k));
  useInclusion.setState({ included, partial, known });
}

export const isIncluded = (key: string, s: Pick<State, 'included' | 'partial'> = useInclusion.getState()) => s.included.has(key) || s.partial.has(key);

// ── 刷新与 Commit 动作 ──

const keysOf = (s: ChangesSnapshot | null) => {
  const all = new Map<string, string[]>();
  const add = (list: string, f: FileId) => {
    const fk = fileKey(f);
    const v = all.get(fk);
    if (v) v.push(changeKey(list, f));
    else all.set(fk, [changeKey(list, f)]);
  };
  for (const l of s?.changelists ?? []) for (const c of l.changes) add(l.id, c);
  for (const f of s?.unversioned ?? []) add('', f);
  return all;
};

/**
 * 快照更新后修剪勾选：消失的移除；移到另一 changelist、刚加入版本控制的文件沿用原来的勾选；已解决的冲突总是计入。
 */
export function reconcileInclusion(state: State, next: ChangesSnapshot, prev: ChangesSnapshot | null): State {
  const now = keysOf(next);
  const before = keysOf(prev);
  const included = new Set<string>();
  const partial = new Map<string, PartialSelection>();
  const carry = <T>(entries: Iterable<[string, T]>, put: (key: string, v: T) => void) => {
    for (const [k, v] of entries) {
      const fk = fileOfKey(k);
      const keys = now.get(fk) ?? [];
      if (keys.includes(k)) put(k, v);
      else for (const n of keys) if (!before.get(fk)?.includes(n)) put(n, v);
    }
  };
  carry([...state.included].map((k): [string, true] => [k, true]), (k) => included.add(k));
  carry(state.partial, (k, v) => !included.has(k) && partial.set(k, v));
  const resolved = new Set((next.resolved ?? []).map(fileKey));
  const active = next.changelists.find((l) => l.active);
  const activeFiles = new Set(active?.changes.map(fileKey));
  if (resolved.size) for (const l of next.changelists) for (const c of l.changes) if (resolved.has(fileKey(c))) included.add(changeKey(l.id, c));
  const known = new Set([...state.known].filter((k) => activeFiles.has(k)));
  for (const k of included) if (listOfKey(k) === active?.id) known.add(fileOfKey(k));
  return { included, partial, known };
}

/** Commit 动作（Mod+K）的自动勾选。 */
export function includeForCommit(state: Pick<State, 'included' | 'partial' | 'known'>, snap: ChangesSnapshot): Set<string> {
  const included = new Set(state.included);
  const active = snap.changelists.find((l) => l.active);
  if (!active) return included;
  const has = (k: string) => included.has(k) || state.partial.has(k);
  if (snap.changelists.some((l) => !l.active && l.changes.some((c) => has(changeKey(l.id, c))))) return included;
  for (const c of active.changes) {
    const k = changeKey(active.id, c);
    if (!state.known.has(fileKey(c)) && !state.partial.has(k)) included.add(k);
  }
  if (!included.size && !state.partial.size) for (const c of active.changes) included.add(changeKey(active.id, c));
  return included;
}

export function initInclusion() {
  useChanges.subscribe((s, prev) => {
    if (s.snapshot === prev.snapshot) return;
    if (!s.snapshot) return useInclusion.setState({ included: new Set(), partial: new Map(), known: new Set() });
    useInclusion.setState(reconcileInclusion(useInclusion.getState(), s.snapshot, prev.snapshot));
    void revalidate().catch(() => {});
  });
  // 勾选了分属多个列表的文件：读取块归属，否则“x of y changes”与提交内容无从得知。
  useInclusion.subscribe((s, prev) => {
    if (s.included === prev.included) return;
    const missing = useChanges.getState().snapshot?.changelists.some((l) => l.changes.some((c) => c.partial && s.included.has(changeKey(l.id, c)) && !hunkCache.has(fileKey(c))));
    if (missing) void revalidate().catch(() => {});
  });
  // 改动集合不变、只有文件内容变化时快照不会更新，但行选择仍需重新映射。
  on('repo.changed', (e) => {
    const s = useInclusion.getState();
    if (e.kinds.includes('worktree') && (s.partial.size || hunkCache.size) && useProject.getState().project?.id === e.project) void revalidate().catch(() => {});
  });
}

// ── 行选择的重新映射 ──

/** 含多个 changelist 块的文件：整文件勾选时需要知道各块归属。 */
const hunkCache = new Map<string, { hunks: ChangeHunk[]; workHash: string }>();
/** 块归属更新时加一，供树重算 “x of y changes”。 */
export const useHunksVersion = create<{ version: number }>(() => ({ version: 0 }));

/** 文件属于某列表的改动中勾选了几块、文件共几块；全部勾选或信息未就绪时为 undefined。 */
export function partialInfo(listId: string, f: FileId): { included: number; total: number } | undefined {
  const key = changeKey(listId, f);
  const s = useInclusion.getState();
  const sel = s.partial.get(key);
  const hunks = hunkCache.get(fileKey(f))?.hunks;
  const total = hunks?.length ?? sel?.total ?? 0;
  const included = sel ? sel.included : s.included.has(key) && hunks ? hunks.filter((h) => h.changelistId === listId).length : 0;
  return included && included < total ? { included, total } : undefined;
}

/** 核对所有部分选择是否仍与磁盘一致，必要时重新映射。 */
export const revalidate = coalesced(revalidateOnce);

async function revalidateOnce(project: string) {
  const snap = useChanges.getState().snapshot;
  if (!snap) return;
  const files = new Map<string, FileId>();
  const s = useInclusion.getState();
  for (const l of snap.changelists)
    for (const c of l.changes) {
      const k = changeKey(l.id, c);
      if (s.partial.has(k) || (c.partial && s.included.has(k))) files.set(fileKey(c), { root: c.root, path: c.path });
    }
  for (const k of hunkCache.keys()) if (!files.has(k)) hunkCache.delete(k);
  for (const [fk, file] of files) {
    const info = await rpc('changes.hunks', { project, file });
    if (useProject.getState().project?.id !== project) return;
    hunkCache.set(fk, info);
    useHunksVersion.setState((v) => ({ version: v.version + 1 }));
    const entries = [...useInclusion.getState().partial].filter(([k]) => fileOfKey(k) === fk);
    if (!entries.length) continue;
    let text: string | null = null;
    for (const [k, sel] of entries) {
      const own = info.hunks.filter((h) => h.changelistId === listOfKey(k));
      let next: 'all' | 'none' | Lines;
      if (sel.workHash === info.workHash) next = collapse(sel, own);
      else {
        if (text === null) {
          const c = await rpc('content.load', { ref: { kind: 'worktree', ...file } });
          // 读取期间又被编辑：等下一轮，免得把行号对错。
          if (c.hash !== info.workHash) {
            void revalidate();
            break;
          }
          text = c.text;
        }
        const edits = await rpc('diff.compare', { left: sel.workText, right: text, options: { ignorePolicy: 'default', highlightPolicy: 'lines' } });
        next = remapLines(sel, edits, own);
      }
      // 期间用户改过勾选则以用户的为准。
      if (useInclusion.getState().partial.get(k) !== sel) continue;
      if (typeof next !== 'string' && sel.workHash === info.workHash && next.base.length === sel.base.length && next.work.length === sel.work.length && sel.total === info.hunks.length) continue;
      setFileSelection(listOfKey(k), file, next, { ...info, workText: text ?? sel.workText });
    }
  }
}

// ── 提交项 ──

/** 把勾选转换成后端的提交项。文件跨多个 changelist 且没有全部勾选时，只带上所选 changelist 的行。 */
export function toCommitItems(snap: ChangesSnapshot, s: Pick<State, 'included' | 'partial'>, hunksOf: (f: FileId) => { hunks: ChangeHunk[]; workHash: string } | undefined): CommitItem[] {
  const files = new Map<string, { change: LocalChange; lists: string[]; picked: string[] }>();
  for (const l of snap.changelists)
    for (const c of l.changes) {
      const fk = fileKey(c);
      const e = files.get(fk) ?? { change: c, lists: [], picked: [] };
      e.lists.push(l.id);
      if (isIncluded(changeKey(l.id, c), s)) e.picked.push(l.id);
      files.set(fk, e);
    }
  const out: CommitItem[] = [];
  for (const { change: c, lists, picked } of files.values()) {
    if (!picked.length) continue;
    const item: CommitItem = { root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) };
    const whole = picked.length === lists.length && picked.every((l) => s.included.has(changeKey(l, c)));
    if (!whole) {
      const info = hunksOf(c);
      let lines: Lines = { base: [], work: [] };
      let hash = info?.workHash ?? '';
      for (const l of picked) {
        const sel = select(s as State, changeKey(l, c));
        if (sel !== 'all' && sel !== 'none') hash = sel.workHash;
        const own = info ? info.hunks.filter((h) => h.changelistId === l) : [];
        const add = sel === 'all' ? linesOf(own) : expand(sel, own);
        lines = { base: union(lines.base, add.base), work: union(lines.work, add.work) };
      }
      item.selection = toSelection(lines, hash);
    }
    out.push(item);
  }
  for (const f of snap.unversioned) if (s.included.has(changeKey('', f))) out.push({ root: f.root, path: f.path });
  return out;
}

const cachedHunks = (f: FileId) => hunkCache.get(fileKey(f));

/** 当前勾选的提交项（同步，依赖后台已读好的块归属）。 */
export function includedItems(): CommitItem[] {
  const snap = useChanges.getState().snapshot;
  return snap ? toCommitItems(snap, useInclusion.getState(), cachedHunks) : [];
}

/** 先与磁盘核对再取提交项，提交前使用。 */
export async function freshItems(): Promise<CommitItem[]> {
  await revalidate();
  return includedItems();
}
