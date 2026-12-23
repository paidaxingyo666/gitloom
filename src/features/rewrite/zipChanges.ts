/** 把多个提交对同一文件的改动折叠成一处，用于多选时的合并显示。 */
import type { CommitFiles, FileChange, Hash } from '@/api/contract';

export interface ZippedChange extends FileChange {
  /** 左右两侧取内容的版本；null 表示该侧为空。 */
  left: Hash | null;
  right: Hash;
}

/** files 由旧到新。合并提交取相对第一父提交的那一组。 */
export function zipChanges(files: readonly CommitFiles[]): ZippedChange[] {
  const out = new Map<string, ZippedChange>();
  for (const f of files) {
    const g = f.groups[f.groups.length > 1 ? 1 : 0];
    for (const c of g?.changes ?? []) {
      const key = c.oldPath && c.status === 'renamed' ? c.oldPath : c.path;
      const prev = out.get(key);
      if (!prev) {
        out.set(c.path, { ...c, additions: undefined, deletions: undefined, left: g.parent, right: f.hash });
        continue;
      }
      out.delete(key);
      const origin = prev.oldPath ?? (prev.status === 'added' ? undefined : key);
      if (prev.status === 'added') {
        // 新增后又删除：总体没有变化。
        if (c.status !== 'deleted') out.set(c.path, { ...prev, path: c.path, right: f.hash });
      } else if (c.status === 'deleted') out.set(origin!, { ...prev, path: origin!, oldPath: undefined, status: 'deleted', right: f.hash });
      else {
        const renamed = origin !== c.path;
        out.set(c.path, { ...prev, path: c.path, oldPath: renamed ? origin : undefined, status: renamed ? 'renamed' : 'modified', right: f.hash });
      }
    }
  }
  return [...out.values()];
}
