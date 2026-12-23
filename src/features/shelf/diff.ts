/** 搁置与贮藏的差异请求。 */
import type { FileChange, FileId, Root, ShelvedChange, ShelvedList, StashEntry } from '@/api/contract';
import { EMPTY_SIDE, changeToDiffFile, diffSide, type VersionSpec } from '@/features/diff/request';
import { tr } from '@/i18n';
import type { DiffFile, DiffRequest } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import type { ChangeItem } from '@/ui/changes';
import { projectId, type StashFiles } from './store';

/** parent：与原来的基准比较；local：与本地文件比较；beforeLocal：基准与本地文件比较。 */
export type CompareMode = 'parent' | 'local' | 'beforeLocal';
export type OpenMode = 'preview' | 'tab';

const local = (): VersionSpec => ({ kind: 'worktree', title: tr('Local', '本地') });

/** 重命名过的文件：本地还没有应用该重命名时，本地内容仍在旧路径。 */
function localPath(root: Root, c: FileChange): string {
  if (!c.oldPath) return c.path;
  const renamed = useChanges.getState().snapshot?.changelists.some((l) => l.changes.some((x) => fileKey(x) === fileKey({ root, path: c.path })));
  return renamed ? c.path : c.oldPath;
}

function withLocal(root: Root, c: FileChange, left: VersionSpec | null, leftPath: string): DiffFile {
  const path = localPath(root, c);
  return { root, path, ...(path !== leftPath ? { oldPath: leftPath } : null), status: 'modified', left: left ? diffSide(root, leftPath, left) : EMPTY_SIDE, right: diffSide(root, path, local()) };
}

function compare(root: Root, c: FileChange, before: VersionSpec, after: VersionSpec, mode: CompareMode): DiffFile {
  if (mode === 'parent') return changeToDiffFile(root, c, before, after);
  if (mode === 'local') return withLocal(root, c, c.status === 'deleted' ? null : after, c.path);
  return withLocal(root, c, c.status === 'added' || before.kind === 'empty' ? null : before, c.oldPath ?? c.path);
}

export function shelfDiffFile(list: ShelvedList, c: ShelvedChange, mode: CompareMode): DiffFile {
  const side = (s: 'base' | 'patched'): VersionSpec => ({ kind: 'shelf', project: projectId(), shelfId: list.id, side: s });
  return compare(c.root, c, side('base'), side('patched'), mode);
}

export function shelfRequest(list: ShelvedList, files: readonly ShelvedChange[], index: number, mode: CompareMode, open: OpenMode): DiffRequest | null {
  if (!files.length) return null;
  const name = list.description.split('\n')[0].trim();
  return {
    key: open === 'preview' ? 'shelf.preview' : `shelf.diff:${list.id}:${mode}`,
    title: tr(`Shelved: ${name}`, `已搁置：${name}`),
    files: files.map((c) => shelfDiffFile(list, c, mode)),
    index: Math.max(0, index),
    place: open === 'preview' ? 'shelf' : 'default',
    ...(open === 'preview' ? { preview: true } : null),
  };
}

/** 贮藏由至多三个提交组成，文件来自哪一个决定比较的两侧。 */
export type StashPart = 'changes' | 'index' | 'untracked';
export interface StashItemData {
  part: StashPart;
}
export const partOf = (i: ChangeItem) => (i.data as StashItemData).part;

export function revisionsOf(e: StashEntry, f: StashFiles, part: StashPart): { hash: string; parent: string | null } {
  if (part === 'untracked') return { hash: f.untrackedCommit!, parent: null };
  return { hash: part === 'index' ? f.indexCommit! : e.hash, parent: f.parent };
}

export function stashDiffFile(e: StashEntry, f: StashFiles, i: ChangeItem, mode: CompareMode): DiffFile {
  const { hash, parent } = revisionsOf(e, f, partOf(i));
  const change: FileChange = { path: i.path, status: i.status, ...(i.oldPath ? { oldPath: i.oldPath } : null) };
  return compare(e.root, change, parent ? { kind: 'revision', rev: parent } : { kind: 'empty' }, { kind: 'revision', rev: hash }, mode);
}

export function stashRequest(e: StashEntry, f: StashFiles, items: readonly ChangeItem[], index: number, mode: CompareMode, open: OpenMode): DiffRequest | null {
  if (!items.length) return null;
  return {
    key: open === 'preview' ? 'stash.preview' : `stash.diff:${e.hash}:${mode}`,
    title: tr(`Stash: ${e.message}`, `贮藏：${e.message}`),
    files: items.map((i) => stashDiffFile(e, f, i, mode)),
    index: Math.max(0, index),
    place: open === 'preview' ? 'shelf' : 'default',
    ...(open === 'preview' ? { preview: true } : null),
  };
}

export const sameFile = (a: FileId, b: FileId) => a.root === b.root && a.path === b.path;
