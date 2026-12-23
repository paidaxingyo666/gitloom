import { afterEach, describe, expect, it } from 'vitest';
import { getAction, registerActions, setShortcutOverrides, shortcutsOf } from '@/actions/registry';
import { gitProblem } from './gitCheck';
import { parseKeymap } from './shortcuts';

describe('parseKeymap', () => {
  it('无效内容回到默认方案', () => {
    for (const raw of ['', '{', 'null', undefined]) expect(parseKeymap(raw)).toEqual({ custom: false, map: {} });
    expect(parseKeymap('{"custom":true,"map":{"a":["Mod+K"],"b":"x","c":[1]}}')).toEqual({ custom: true, map: { a: ['Mod+K'] } });
  });
});

describe('快捷键覆盖', () => {
  afterEach(() => setShortcutOverrides({}));
  it('覆盖、移除与恢复', () => {
    registerActions({ id: 'test.a', text: () => 'A', shortcut: { mac: 'Mod+K', win: 'Ctrl+K' }, run: () => {} });
    const a = getAction('test.a')!;
    const original = shortcutsOf(a);
    setShortcutOverrides({ 'test.a': ['F9'] });
    expect(shortcutsOf(a)).toEqual(['F9']);
    setShortcutOverrides({ 'test.a': [] });
    expect(shortcutsOf(a)).toEqual([]);
    setShortcutOverrides({});
    expect(shortcutsOf(a)).toEqual(original);
  });
});

describe('gitProblem', () => {
  const git = { path: '/usr/bin/git', version: '', ok: false, tooOld: false };
  const title = (error: string) => gitProblem({ ...git, error } as never)?.title;
  it('区分缺失、许可与其他错误', () => {
    expect(gitProblem({ ...git, ok: true, version: '2.50.0' } as never)).toBeNull();
    expect(gitProblem({ ...git, tooOld: true, version: '2.10.0' } as never)?.title).toContain('2.10.0');
    expect(title('No such file or directory (os error 2)')).toMatch(/not installed|未安装/);
    expect(title('You have not agreed to the Xcode license agreements')).toMatch(/License|许可/);
    expect(title('Permission denied')).toMatch(/Cannot Run|无法运行/);
  });
});
