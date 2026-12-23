import { describe, expect, it } from 'vitest';
import type { CommitFiles, FileChange } from '@/api/contract';
import { affects, byVersions, diffFileOf, movedOnly, ownChanges, parentChanges, zipChanges } from './changes';

const commit = (hash: string, parent: string | null, ...changes: FileChange[]): CommitFiles => ({ root: '/r', hash, groups: [{ parent, changes }] });
const brief = (l: ReturnType<typeof zipChanges>) => l.map((c) => [c.status, c.oldPath ?? null, c.path, c.data.left, c.data.right]);

describe('zipChanges', () => {
  it('同一文件的连续修改合为一处', () => {
    const z = zipChanges([commit('1', '0', { path: 'a', status: 'modified' }), commit('2', '1', { path: 'a', status: 'modified' })]);
    expect(brief(z)).toEqual([['modified', null, 'a', '0', '2']]);
  });
  it('先增后删抵消，先增后改仍为新增', () => {
    expect(zipChanges([commit('1', '0', { path: 'a', status: 'added' }), commit('2', '1', { path: 'a', status: 'deleted' })])).toEqual([]);
    expect(brief(zipChanges([commit('1', '0', { path: 'a', status: 'added' }), commit('2', '1', { path: 'b', oldPath: 'a', status: 'renamed' })]))).toEqual([['added', null, 'b', '0', '2']]);
  });
  it('重命名后改回原名为修改，重命名后删除为删除原文件', () => {
    const r = commit('1', '0', { path: 'b', oldPath: 'a', status: 'renamed' });
    expect(brief(zipChanges([r, commit('2', '1', { path: 'a', oldPath: 'b', status: 'renamed' })]))).toEqual([['modified', null, 'a', '0', '2']]);
    expect(brief(zipChanges([r, commit('2', '1', { path: 'b', status: 'deleted' })]))).toEqual([['deleted', null, 'a', '0', '2']]);
  });
  it('同一提交中互换两个文件名不会串联', () => {
    const base = commit('1', '0', { path: 'a', status: 'modified' }, { path: 'b', status: 'modified' });
    const swap = commit('2', '1', { path: 'b', oldPath: 'a', status: 'renamed' }, { path: 'a', oldPath: 'b', status: 'renamed' });
    expect(brief(zipChanges([base, swap]))).toEqual([['renamed', 'a', 'b', '0', '2'], ['renamed', 'b', 'a', '0', '2']]);
  });
  it('不同仓库的同名文件互不影响', () => {
    const other = { ...commit('9', '8', { path: 'a', status: 'modified' as const }), root: '/s' };
    expect(zipChanges([commit('1', '0', { path: 'a', status: 'modified' }), other])).toHaveLength(2);
  });
});

describe('合并提交', () => {
  const f: CommitFiles = { root: '/r', hash: 'm', groups: [{ parent: null, changes: [{ path: 'x', status: 'modified' }] }, { parent: 'p1', changes: [{ path: 'x', status: 'modified' }] }, { parent: 'p2', changes: [{ path: 'x', status: 'modified' }, { path: 'y', status: 'added' }] }] };
  it('自身改动相对第一父提交，逐父分组键不同', () => {
    expect(ownChanges(f)[0].data).toMatchObject({ left: 'p1', right: 'm' });
    const p = parentChanges(f);
    expect(p.map((g) => [g.parent, g.items.length])).toEqual([['p1', 1], ['p2', 2]]);
    expect(new Set([ownChanges(f)[0].key, p[0].items[0].key, p[1].items[0].key]).size).toBe(3);
  });
  it('两边都改过的文件三栏比较，新增、删除与重命名的一侧各取所需', () => {
    const d = diffFileOf(ownChanges(f)[0]);
    expect([d.left, d.middle!, d.right].map((s) => s.ref)).toEqual(['p1', 'm', 'p2'].map((rev) => ({ kind: 'revision', root: '/r', rev, path: 'x' })));
    const g: CommitFiles = { root: '/r', hash: 'm', groups: [{ parent: null, changes: [{ path: 'x', status: 'modified' }] }, { parent: 'p1', changes: [{ path: 'x', status: 'added' }] }, { parent: 'p2', changes: [{ path: 'x', oldPath: 'w', status: 'renamed' }] }] };
    const e = diffFileOf(ownChanges(g)[0]);
    expect([e.left.ref.kind, e.right.ref]).toEqual(['empty', { kind: 'revision', root: '/r', rev: 'p2', path: 'w' }]);
    expect(diffFileOf(parentChanges(f)[0].items[0]).middle).toBeUndefined();
  });
  it('仅移动的文件', () => {
    expect(movedOnly({ path: 'b', oldPath: 'a', status: 'renamed', similarity: 100 })).toBe(true);
    expect(movedOnly({ path: 'b', oldPath: 'a', status: 'renamed', similarity: 97 })).toBe(false);
  });
  it('按版本分组', () => expect(byVersions(parentChanges(f).flatMap((g) => g.items)).map((g) => [g.left, g.files.length])).toEqual([['p1', 1], ['p2', 2]]));
});

it('路径过滤看重命名两侧', () => {
  const [c] = ownChanges(commit('1', '0', { path: 'n/b', oldPath: 'src/a', status: 'renamed' }));
  expect(affects(c, [{ root: '/r', path: 'src', isDirectory: true }])).toBe(true);
  expect(affects(c, [{ root: '/r', path: 'sr', isDirectory: true }])).toBe(false);
  expect(affects(c, [{ root: '/r', path: '', isDirectory: true }])).toBe(true);
});
