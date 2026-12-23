import { expect, it } from 'vitest';
import type { CommitFiles, FileChange } from '@/api/contract';
import { zipChanges } from './zipChanges';

const c = (hash: string, parent: string | null, ...changes: FileChange[]): CommitFiles => ({ root: '/r', hash, groups: [{ parent, changes }] });
const show = (...f: CommitFiles[]) => zipChanges(f).map((x) => `${x.status}:${x.oldPath ? `${x.oldPath}>` : ''}${x.path}@${x.left}..${x.right}`);

it('同一文件多次修改合并为一处', () => {
  expect(show(c('1', '0', { path: 'a', status: 'modified' }), c('2', '1', { path: 'a', status: 'modified' }))).toEqual(['modified:a@0..2']);
});
it('新增后修改仍为新增，新增后删除则消失', () => {
  const add = c('1', '0', { path: 'a', status: 'added' });
  expect(show(add, c('2', '1', { path: 'a', status: 'modified' }))).toEqual(['added:a@0..2']);
  expect(show(add, c('2', '1', { path: 'a', status: 'deleted' }))).toEqual([]);
});
it('重命名链与改回原名', () => {
  const r1 = c('1', '0', { path: 'b', oldPath: 'a', status: 'renamed' });
  expect(show(r1, c('2', '1', { path: 'c', oldPath: 'b', status: 'renamed' }))).toEqual(['renamed:a>c@0..2']);
  expect(show(r1, c('2', '1', { path: 'a', oldPath: 'b', status: 'renamed' }))).toEqual(['modified:a@0..2']);
  expect(show(r1, c('2', '1', { path: 'b', status: 'deleted' }))).toEqual(['deleted:a@0..2']);
});
it('删除后重建为修改', () => {
  expect(show(c('1', '0', { path: 'a', status: 'deleted' }), c('2', '1', { path: 'a', status: 'added' }))).toEqual(['modified:a@0..2']);
});
