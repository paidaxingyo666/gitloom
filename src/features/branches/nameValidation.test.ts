import { beforeAll, describe, expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { validateBranchName } from './nameValidation';
import type { NameInput } from './nameValidation';

const repo = (root: string, locals: string[], remotes: string[] = []) => ({
  root,
  localBranches: locals.map((name) => ({ name, hash: '', favorite: false, time: 0 })),
  remoteBranches: remotes.map((name) => ({ name, remote: 'origin', shortName: name.slice(7), hash: '', favorite: false, time: 0 })),
});
const check = (text: string, o: Partial<NameInput> = {}) =>
  validateBranchName({ text, repos: [repo('/a', ['main', 'feature/x'], ['origin/main'])], operation: 'create', overwrite: false, canOverwrite: true, allowPartial: true, onApply: false, ignoreCase: false, ...o });

beforeAll(() => setLanguage('en'));

describe('分支名校验', () => {
  it('空名与 HEAD 只在点确定时报错', () => {
    expect(check('')).toBeNull();
    expect(check('', { onApply: true })?.lines[0]).toBe('Specify name for the new branch');
    expect(check('HEAD', { onApply: true })?.lines[0]).toBe('HEAD is a reserved keyword');
  });
  it('与远程分支全名冲突', () => expect(check('origin/main')?.lines[0]).toContain('conflicts with remote branch'));
  it('与本地目录冲突', () => expect(check('feature')?.lines[0]).toContain('conflicts with local branch directory'));
  it('现有分支不能再作目录', () => expect(check('main/a')?.lines[0]).toContain('conflicts with existing branch main'));
  it('已存在：可覆盖时提示覆盖，勾选后通过', () => {
    expect(check('main')?.lines).toEqual(['Branch name main already exists.', 'Change the name or overwrite existing branch']);
    expect(check('main', { overwrite: true })).toBeNull();
    expect(check('main', { canOverwrite: false })?.lines).toEqual(['Branch name main already exists']);
  });
  it('仅部分仓库存在时为警告', () => {
    const repos = [repo('/a', ['main', 'x']), repo('/b', ['main'])];
    expect(check('x', { repos })).toMatchObject({ level: 'warning', lines: ['Branch name x already exists.', 'Create new branches in other repositories'] });
    expect(check('x', { repos, operation: 'checkout' })?.lines[1]).toContain('Checkout existing branches');
    expect(check('main', { repos })?.level).toBe('error');
  });
  it('不区分大小写的文件系统', () => {
    expect(check('Main')).toBeNull();
    expect(check('Main', { ignoreCase: true })?.level).toBe('error');
    expect(check('Main', { ignoreCase: true, oldName: 'main', operation: 'rename' })).toBeNull();
  });
});
