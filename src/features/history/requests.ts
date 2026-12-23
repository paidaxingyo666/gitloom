/** 组装本功能用到的差异请求。 */
import { rpc } from '@/api/client';
import type { ContentRef, FileChange, FileId, FileRevision, FileStatus, Hash, RepoPath, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffFile, DiffRequest, DiffSide } from '@/services';
import { fileName, shortHash } from './format';

export const localTitle = () => tr('Local', '本地');

const at = (root: Root, rev: string | null, path: RepoPath | null, title: string): DiffSide => ({
  ref: rev && path ? { kind: 'revision', root, rev, path } : { kind: 'empty' },
  title: rev && path ? title : '',
});
const local = (f: FileId): DiffSide => ({ ref: { kind: 'worktree', root: f.root, path: f.path }, title: localTitle(), editable: true });

/** 某提交中的一个文件，与指定父提交比较。 */
export function commitChange(root: Root, hash: Hash, parent: Hash | null, c: FileChange): DiffFile {
  return {
    root, path: c.path, oldPath: c.oldPath, status: c.status,
    left: at(root, c.status === 'added' ? null : parent, c.oldPath ?? c.path, parent ? shortHash(parent) : ''),
    right: at(root, c.status === 'deleted' ? null : hash, c.path, shortHash(hash)),
  };
}

/** 文件历史中的一行：与它的第一个父提交比较。 */
export function revisionChange(r: FileRevision): DiffFile {
  const renamed = r.previousPath !== null && r.previousPath !== r.path;
  return commitChange(r.root, r.hash, r.parents[0] ?? null, {
    path: r.path, oldPath: renamed ? r.previousPath! : undefined, status: r.previousPath === null || !r.parents.length ? 'added' : r.status,
  });
}

/** 两个修订之间；a 较旧。 */
export function betweenRevisions(a: FileRevision, b: FileRevision): DiffFile {
  const gone = (r: FileRevision) => r.status === 'deleted';
  const status: FileStatus = gone(b) ? 'deleted' : gone(a) ? 'added' : a.path !== b.path ? 'renamed' : 'modified';
  return {
    root: b.root, path: b.path, oldPath: a.path !== b.path ? a.path : undefined, status,
    left: at(a.root, gone(a) ? null : a.hash, a.path, shortHash(a.hash)),
    right: at(b.root, gone(b) ? null : b.hash, b.path, shortHash(b.hash)),
  };
}

/** 某版本与工作区。revPath 为该版本中的路径。 */
export function againstLocal(file: FileId, rev: string, revPath: RepoPath, title: string, gone = false): DiffFile {
  return {
    root: file.root, path: file.path, oldPath: revPath !== file.path ? revPath : undefined, status: gone ? 'added' : 'modified',
    left: { ...at(file.root, gone ? null : rev, revPath, title), ...(rev === 'HEAD' ? { followHead: true } : null) },
    right: local(file),
  };
}

export function requestOf(files: DiffFile[], index = 0, opts: { key?: string; line?: number; title?: string } = {}): DiffRequest {
  const f = files[index];
  const side = (r: ContentRef) => (r.kind === 'revision' ? r.rev : r.kind);
  return {
    key: opts.key ?? `history-diff:${f.root}:${f.path}:${side(f.left.ref)}:${side(f.right.ref)}`,
    title: opts.title ?? fileName(f.path),
    files, index, line: opts.line,
  };
}

/** 整个提交的差异，定位到其中某个文件的某一行。 */
export async function commitRequest(root: Root, hash: Hash, path: RepoPath, line?: number): Promise<DiffRequest> {
  const [r] = await rpc('log.files', { commits: [{ root, hash }] });
  const group = r.groups.find((g) => g.changes.some((c) => c.path === path)) ?? r.groups[0];
  // 合并提交第一组的 parent 为空，与第一个父提交比较。
  const parent = group.parent ?? r.groups.find((g) => g.parent)?.parent ?? null;
  const files = group.changes.map((c) => commitChange(root, hash, parent, c));
  const index = Math.max(0, files.findIndex((f) => f.path === path));
  return { key: `commit-diff:${root}:${hash}`, title: shortHash(hash), files, index, line };
}
