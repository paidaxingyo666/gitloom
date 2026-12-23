import { describe, expect, it } from 'vitest';
import type { CommitFiles, MultiRootResult } from '@/api/contract';
import { useSettingsStore } from '@/state/settings';
import { cleanable } from './CleanupDialog';
import { combineChanges } from './CompareBranches';
import { mergeResults } from './execute';
import type { ChangeItem } from '@/ui/changes';
import { reverseChange } from './FilesDiff';
import { remoteNameError, sortRemotes } from './RemotesDialog';
import { repo } from './testRepo';

const change = (path: string, status: ChangeItem['status'], oldPath?: string) => ({ path, status, oldPath }) as ChangeItem;
const commit = (hash: string, ...changes: ChangeItem[]) => ({ root: '/r', hash, groups: [{ parent: `${hash}^`, changes }] }) as unknown as CommitFiles;

describe('combineChanges（提交由新到旧）', () => {
  const statuses = (...c: CommitFiles[]) => combineChanges(c).map((x) => [x.path, x.status]);
  it('旧提交新增、新提交修改合并为新增', () => {
    expect(statuses(commit('b', change('a', 'modified')), commit('a', change('a', 'added')))).toEqual([['a', 'added']]);
  });
  it('新增后又删除没有净变化', () => {
    expect(statuses(commit('b', change('a', 'deleted')), commit('a', change('a', 'added')))).toEqual([]);
  });
  it('比较范围取最新提交与最旧提交的父提交', () => {
    const [c] = combineChanges([commit('b', change('a', 'modified')), commit('a', change('a', 'modified'))]);
    expect([c.hash, c.parent]).toEqual(['b', 'a^']);
  });
});

it('reverseChange 交换新增与删除、重命名两侧', () => {
  expect(reverseChange(change('a', 'added')).status).toBe('deleted');
  expect(reverseChange(change('new', 'renamed', 'old'))).toMatchObject({ path: 'old', oldPath: 'new', status: 'renamed' });
  expect(reverseChange(reverseChange(change('a', 'deleted'))).status).toBe('deleted');
});

it('远程名称校验与排序', () => {
  expect(remoteNameError('', [])).toBeTruthy();
  expect(remoteNameError('origin', ['origin'])).toBeTruthy();
  expect(remoteNameError('a b', [])).toBeTruthy();
  expect(remoteNameError('up-stream', ['origin'])).toBeNull();
  expect(sortRemotes(['z', 'origin', 'a'].map((name) => ({ name, url: '' }))).map((r) => r.name)).toEqual(['origin', 'a', 'z']);
});

it('清理列表排除当前分支、目标分支，并按前缀筛选', () => {
  useSettingsStore.setState({ settings: { git: { protectedBranches: ['release'] } } as never });
  const r = repo('app', { branch: 'dev', local: ['dev', 'main', 'fix/10', 'fix/2', 'feat/a', 'release'] });
  expect(cleanable(r, 'main', '').map((b) => b.name)).toEqual(['feat/a', 'fix/2', 'fix/10']);
  expect(cleanable(r, 'main', 'fix/').map((b) => b.name)).toEqual(['fix/2', 'fix/10']);
});

it('mergeResults 保留首次执行前的位置，供回滚使用', () => {
  const base = { succeeded: [], skipped: [], conflicts: [], restoreConflicts: [], previous: [] };
  const a = { ...base, succeeded: ['/a'], previous: [{ root: '/a', branch: 'main' }] } as unknown as MultiRootResult;
  const b = { ...base, succeeded: ['/a', '/b'], previous: [{ root: '/a', branch: 'x' }, { root: '/b', branch: 'main' }] } as unknown as MultiRootResult;
  const r = mergeResults(a, b);
  expect(r.succeeded).toEqual(['/a', '/b']);
  expect(r.previous).toEqual([{ root: '/a', branch: 'main' }, { root: '/b', branch: 'main' }]);
});
