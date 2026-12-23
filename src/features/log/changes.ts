/** 改动文件面板的数据：普通提交、合并提交与多选三种规则。 */
import type { CommitFiles, FileChange, Hash } from '@/api/contract';
import { commitDiffFile } from '@/features/diff/request';
import type { DiffFile } from '@/services';
import type { ChangeItem } from '@/ui/changes';
import type { PathValue } from './filters';

/** 该改动两侧取自哪个版本；多选合成后两侧可能属于不同提交。 */
export interface Versions {
  left: Hash | null;
  right: Hash;
  /** 相对父提交的分组中为该父提交的序号，从 1 起。 */
  parent?: number;
  /** 两个父提交的合并中自身有改动的文件：按父提交次序给出两侧各自的改动。 */
  merge?: { parent: Hash; change: FileChange }[];
}
export type LogChange = ChangeItem & { data: Versions };

const beforePath = (c: FileChange) => (c.status === 'added' || c.status === 'copied' ? null : (c.oldPath ?? c.path));
const afterPath = (c: FileChange) => (c.status === 'deleted' ? null : c.path);

const toItem = (root: string, c: FileChange, v: Versions): LogChange => ({ ...c, root, key: `${root}\u0000${v.parent ?? 0}\u0000${c.path}`, data: v });

/** 提交自身的改动；合并提交为相对每个父提交都有变化的文件，左侧取第一父提交。 */
export function ownChanges(f: CommitFiles): LogChange[] {
  const left = f.groups.length > 1 ? f.groups[1].parent : (f.groups[0]?.parent ?? null);
  if (f.groups.length !== 3) return (f.groups[0]?.changes ?? []).map((c) => toItem(f.root, c, { left, right: f.hash }));
  const sides = f.groups.slice(1).map((g) => ({ parent: g.parent!, byPath: new Map(g.changes.map((c) => [c.path, c])) }));
  return f.groups[0].changes.map((c) => {
    const merge = sides.flatMap((s) => (s.byPath.has(c.path) ? [{ parent: s.parent, change: s.byPath.get(c.path)! }] : []));
    return toItem(f.root, c, { left, right: f.hash, ...(merge.length === 2 ? { merge } : null) });
  });
}

export function parentChanges(f: CommitFiles): { parent: Hash; items: LogChange[] }[] {
  return f.groups.slice(1).map((g, i) => ({ parent: g.parent!, items: g.changes.map((c) => toItem(f.root, c, { left: g.parent, right: f.hash, parent: i + 1 })) }));
}

/** 合成多个提交的改动（CommittedChangesTreeBrowser.zipChanges），commits 由旧到新。 */
export function zipChanges(commits: readonly CommitFiles[]): LogChange[] {
  const map = new Map<string, LogChange[]>();
  const deleted: LogChange[] = [];
  const push = (root: string, path: string, c: LogChange) => {
    const key = `${root}\u0000${path}`;
    const list = map.get(key);
    if (list) list.push(c);
    else map.set(key, [c]);
  };
  for (const f of commits) {
    // 先取出本提交涉及的旧改动再放回，否则同一提交中互换两个文件名会串在一起。
    const add: (() => void)[] = [];
    for (const c of ownChanges(f)) {
      const before = beforePath(c);
      const after = afterPath(c);
      const key = `${f.root}\u0000${before}`;
      const old = before === null ? undefined : map.get(key)?.shift();
      if (before !== null && !map.get(key)?.length) map.delete(key);
      const merged = old ? join(old, c) : c;
      if (!merged) continue;
      if (after === null) deleted.push(merged);
      else add.push(() => push(f.root, after, merged));
    }
    add.forEach((fn) => fn());
  }
  return [...[...map.values()].flat(), ...deleted];
}

/** old 之后又发生 c；先增后删时互相抵消。 */
function join(old: LogChange, c: LogChange): LogChange | null {
  const from = beforePath(old);
  const to = afterPath(c);
  if (from === null && to === null) return null;
  const versions = { left: old.data.left, right: c.data.right };
  if (from === null) return toItem(c.root, { path: to!, status: 'added', submodule: c.submodule }, versions);
  if (to === null) return toItem(c.root, { path: from, status: 'deleted', submodule: c.submodule }, versions);
  return toItem(c.root, from === to ? { path: to, status: 'modified', submodule: c.submodule } : { path: to, oldPath: from, status: 'renamed', submodule: c.submodule }, versions);
}

/** 是否位于路径过滤之内；重命名看两侧。 */
export function affects(c: ChangeItem, paths: readonly PathValue[]): boolean {
  const under = (p: string, f: PathValue) => p === f.path || (f.isDirectory && (!f.path || p.startsWith(`${f.path}/`)));
  return paths.some((f) => f.root === c.root && (under(c.path, f) || (!!c.oldPath && under(c.oldPath, f))));
}

/** 两边都改过的合并文件三栏显示：父提交一 | 合并结果 | 父提交二。 */
export function diffFileOf(c: LogChange): DiffFile {
  const { merge, right, left } = c.data;
  if (!merge) return commitDiffFile(c.root, c, right, left);
  const [a, b] = merge.map((m) => commitDiffFile(c.root, m.change, right, m.parent));
  return { ...a, status: c.status, middle: a.right, right: b.left };
}

/** 内容没有变化、只是换了位置的文件。 */
export const movedOnly = (c: FileChange) => c.status === 'renamed' && c.similarity === 100;

/** 按提交与父提交分组，供逐组执行的操作使用。 */
export function byVersions(items: readonly LogChange[]): { root: string; left: Hash | null; right: Hash; files: FileChange[] }[] {
  const out = new Map<string, { root: string; left: Hash | null; right: Hash; files: FileChange[] }>();
  for (const { key: _key, data, root, ...change } of items) {
    const k = `${root}\u0000${data.left}\u0000${data.right}`;
    let g = out.get(k);
    if (!g) out.set(k, (g = { root, left: data.left, right: data.right, files: [] }));
    g.files.push(change);
  }
  return [...out.values()];
}
