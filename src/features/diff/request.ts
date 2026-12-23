/**
 * 构造差异请求的辅助函数，供日志、历史、搁置、分支比较等功能使用：
 *
 *   changeToDiffFile(root, change, { kind: 'revision', rev: parent }, { kind: 'revision', rev: hash })
 *   localDiffFile(change, changelistId)            // HEAD ↔ 工作区，带提交复选框
 *   stagedDiffFile(root, change) / unstagedDiffFile(root, change)
 *
 * 左侧自动使用重命名前的路径；新增文件左侧、删除文件右侧为空。
 */
import type { ContentRef, FileChange, FileId, LocalChange, ProjectId, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffFile, DiffSide } from '@/services';
import { getRepo } from '@/state/project';

/** 一侧取哪个版本。title 缺省：修订为短哈希，工作区为 “Current version”，暂存区为 “Staged”。 */
export type VersionSpec =
  | { kind: 'revision'; rev: string; title?: string }
  | { kind: 'worktree'; title?: string; editable?: boolean }
  | { kind: 'index'; title?: string; editable?: boolean }
  | { kind: 'shelf'; project: ProjectId; shelfId: string; side: 'base' | 'patched'; title?: string }
  | { kind: 'empty' };

export const EMPTY_SIDE: DiffSide = { ref: { kind: 'empty' }, title: '' };

/** 修订的显示名：HEAD 换成当前提交，完整哈希截短，分支名等原样显示。 */
export function revisionTitle(root: Root, rev: string): string {
  const r = rev === 'HEAD' ? (getRepo(root)?.head ?? rev) : rev;
  return /^[0-9a-f]{40,64}$/.test(r) ? r.slice(0, 8) : r;
}

/** 单个文件在某版本中的内容。 */
export function diffSide(root: Root, path: string, v: VersionSpec): DiffSide {
  switch (v.kind) {
    case 'empty':
      return EMPTY_SIDE;
    case 'revision':
      return { ref: { kind: 'revision', root, rev: v.rev, path }, title: v.title ?? revisionTitle(root, v.rev), ...(v.rev === 'HEAD' && !v.title ? { followHead: true } : null) };
    case 'worktree':
      return { ref: { kind: 'worktree', root, path }, title: v.title ?? tr('Current version', '当前版本'), editable: v.editable ?? true };
    case 'index':
      return { ref: { kind: 'index', root, path }, title: v.title ?? tr('Staged', '已暂存'), editable: v.editable ?? true };
    case 'shelf': {
      const ref: ContentRef = { kind: 'shelf', project: v.project, shelfId: v.shelfId, root, path, side: v.side };
      return { ref, title: v.title ?? (v.side === 'base' ? tr('Base version', '基础版本') : tr('Shelved version', '搁置的版本')) };
    }
  }
}

/** 把一处文件变更转换为差异文件。 */
export function changeToDiffFile(root: Root, change: FileChange, left: VersionSpec, right: VersionSpec): DiffFile {
  const { path, oldPath, status, submodule } = change;
  const noLeft = status === 'added' || status === 'unversioned' || status === 'ignored';
  return {
    root,
    path,
    ...(oldPath ? { oldPath } : null),
    status,
    ...(submodule ? { submodule } : null),
    left: noLeft ? EMPTY_SIDE : diffSide(root, oldPath ?? path, left),
    right: status === 'deleted' ? EMPTY_SIDE : diffSide(root, path, right),
  };
}

/** 提交相对其父提交的改动；根提交的 parent 为 null。 */
export const commitDiffFile = (root: Root, change: FileChange, hash: string, parent: string | null): DiffFile =>
  changeToDiffFile(root, change, parent ? { kind: 'revision', rev: parent } : { kind: 'empty' }, { kind: 'revision', rev: hash });

/** 某 changelist 中的本地改动（HEAD ↔ 工作区）。冲突文件会以三栏只读方式显示。 */
export const localDiffFile = (change: LocalChange, changelistId: string): DiffFile => ({
  ...changeToDiffFile(change.root, change, { kind: 'revision', rev: 'HEAD' }, { kind: 'worktree' }),
  local: { changelistId },
});

export const unversionedDiffFile = (f: FileId): DiffFile => changeToDiffFile(f.root, { path: f.path, status: 'unversioned' }, { kind: 'empty' }, { kind: 'worktree' });

/** 暂存模式：HEAD ↔ 暂存区。 */
export const stagedDiffFile = (root: Root, change: FileChange): DiffFile =>
  changeToDiffFile(root, change, { kind: 'revision', rev: 'HEAD', title: 'HEAD' }, { kind: 'index' });

/** 暂存模式：暂存区 ↔ 工作区。未版本文件左侧为空。 */
export const unstagedDiffFile = (root: Root, change: FileChange): DiffFile =>
  // 工作区内重命名（git add -N）时暂存区仍是旧路径，由 changeToDiffFile 处理。
  changeToDiffFile(root, change, { kind: 'index' }, { kind: 'worktree', title: tr('Local', '本地') });
