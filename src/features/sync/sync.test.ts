import { beforeAll, describe, expect, it } from 'vitest';
import type { UpdateResult } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { isExcluded, restoreOptions } from '../rewrite/options';
import { PULL_OPTIONS, supportsNoVerify } from './pullOptions';
import type { PullOption } from './pullOptions';
import { remoteNameError } from './push/DefineRemoteDialog';
import { rejectedText } from './push/RejectedDialog';
import { emptyResult, matchingText, statusOf, updateInfoFilter } from './updateTexts';

beforeAll(() => setLanguage('en'));

describe('拉取选项', () => {
  const excluded = (id: PullOption) => PULL_OPTIONS.filter((o) => isExcluded(o, new Set([id]))).map((o) => o.id);
  it('互斥关系与 IDEA 一致且双向成立', () => {
    expect(excluded('--rebase')).toEqual(['--ff-only', '--no-ff', '--squash', '--no-commit']);
    expect(excluded('--ff-only')).toEqual(['--rebase', '--no-ff', '--squash']);
    expect(excluded('--no-ff')).toEqual(['--rebase', '--ff-only', '--squash']);
    expect(excluded('--squash')).toEqual(['--rebase', '--ff-only', '--no-ff']);
    expect(excluded('--no-commit')).toEqual(['--rebase']);
    expect(excluded('--no-verify')).toEqual([]);
  });
  it('恢复时丢弃冲突与未知的项；--no-verify 需要 git 2.24', () => {
    expect([...restoreOptions(PULL_OPTIONS, ['--squash', '--rebase', '--bogus', '--no-verify'])]).toEqual(['--rebase', '--no-verify']);
    expect(['2.19.0', '2.24.1', '2.50.1', '3.0'].map(supportsNoVerify)).toEqual([false, true, true, true]);
  });
});

describe('远程名称', () => {
  it('拒绝空、重复与不能作为引用的名称', () => {
    expect(remoteNameError('up/stream', ['origin'])).toBeNull();
    expect(remoteNameError('上游', [])).toBeNull();
    for (const bad of ['', ' ', 'origin', 'a b', '-x', 'a..b', 'x.lock', 'a/', '.a', 'a//b']) expect(remoteNameError(bad, ['origin']), bad).not.toBeNull();
  });
});

describe('文案', () => {
  const name = (r: string) => r;
  it('推送被拒的说明随仓库数变化', () => {
    expect(rejectedText([{ root: 'a', source: 'main' }], false, name)).toBe('Push of the current branch "main" was rejected.');
    expect(rejectedText([{ root: 'a', source: 'main' }], true, name)).toContain('in repository "a"');
    expect(rejectedText([{ root: 'a', source: 'x' }, { root: 'b', source: 'y' }], true, name)).toBe('Push of the current branch was rejected:\nx in a\ny in b');
  });
  it('更新结果的归类', () => {
    const r = (o: Partial<UpdateResult>): UpdateResult => ({ ...emptyResult(), ...o });
    const updated = [{ root: 'a', from: '1', to: '2', files: 1, commits: 1 }] as unknown as UpdateResult['updated'];
    expect(statusOf(r({}))).toBe('nothing');
    expect(statusOf(r({ updated }))).toBe('success');
    expect(statusOf(r({ updated }), true)).toBe('resolved');
    expect(statusOf(r({ updated, conflicts: ['b'] }))).toBe('incomplete');
    expect(statusOf(r({ errors: [{ root: 'a', message: 'x' }] }))).toBe('error');
  });
});

describe('更新信息的路径过滤', () => {
  const u = { root: '/r', from: 'a', to: 'b', commits: 2, files: 1 } as UpdateResult['updated'][number];
  it('只含收到的区间；没有路径时不带路径条件', () => {
    expect(updateInfoFilter([u])).toEqual({ branches: ['a..b'], roots: ['/r'] });
    expect(updateInfoFilter([u], [{ root: '/r', path: 'src', isDirectory: true }]).paths).toEqual([{ root: '/r', path: 'src', isDirectory: true }]);
  });
  it('数量文案', () => expect([null, 0, 1, 3].map(matchingText)).toEqual(['', 'No commits matching filters', '1 commit matching filters', '3 commits matching filters']));
});
