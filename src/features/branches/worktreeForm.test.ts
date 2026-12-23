import { beforeAll, describe, expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { defaultProjectName, validateWorktree } from './worktreeForm';
import type { WorktreeForm } from './worktreeForm';

const repo = {
  localBranches: ['main', 'dev'].map((name) => ({ name, hash: '', favorite: false, time: 0 })),
  remoteBranches: ['dev', 'topic'].map((s) => ({ name: `origin/${s}`, remote: 'origin', shortName: s, hash: '', favorite: false, time: 0 })),
  worktrees: [{ path: '/p/app', hash: '', branch: 'main', isMain: true, isCurrent: true, locked: false, prunable: false }],
};
const form = (o: Partial<WorktreeForm>): WorktreeForm => ({ kind: 'local', branch: 'dev', withNewBranch: false, newBranch: '', project: 'app-dev', location: '/p', ...o });
beforeAll(() => setLanguage('en'));

it('默认项目名取分支最后一段', () => {
  expect(defaultProjectName('app', 'feature/x')).toBe('app-x');
  expect(defaultProjectName('app', '')).toBe('app');
});

describe('校验', () => {
  it('正常', () => expect(validateWorktree(form({}), repo)).toEqual({}));
  it('已签出的分支只是警告', () => expect(validateWorktree(form({ branch: 'main' }), repo).branch?.level).toBe('warning'));
  it('远程分支的同名本地分支已存在', () => {
    expect(validateWorktree(form({ kind: 'remote', branch: 'origin/dev' }), repo).branch?.text).toContain('Local branch dev already exists');
    expect(validateWorktree(form({ kind: 'remote', branch: 'origin/topic' }), repo)).toEqual({});
  });
  it('新分支名', () => {
    expect(validateWorktree(form({ withNewBranch: true }), repo).newBranch?.text).toBe('Provide a name for the new branch');
    expect(validateWorktree(form({ withNewBranch: true, newBranch: 'main' }), repo).newBranch?.text).toBe('Local branch main already exists');
  });
  it('名称与位置必填', () => {
    const r = validateWorktree(form({ project: '', location: '' }), repo);
    expect(r.project?.text).toBe('Provide a name for the worktree');
    expect(r.location?.text).toBe('Provide a location for the worktree');
    expect(validateWorktree(form({ project: '../x' }), repo).project).toBeTruthy();
  });
});
