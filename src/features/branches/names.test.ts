import { describe, expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { cleanBranchName, cleanOnTyping, directoriesOf, joinLimited, quoted, splitRemote, truncateName, windowsNameWarning } from './names';

describe('分支名清洗', () => {
  it('空格即时变为连字符，非法字符去掉', () => {
    expect(cleanOnTyping('my new  branch')).toBe('my-new-branch');
    expect(cleanOnTyping('a~b:c^d?e*f"g[h\\i')).toBe('abcdefghi');
    expect(cleanOnTyping('a@{b')).toBe('ab');
  });
  it('开头的点、横线、斜杠去掉一个', () => {
    expect(cleanOnTyping('.a')).toBe('a');
    expect(cleanOnTyping('-a')).toBe('a');
    expect(cleanOnTyping('/a')).toBe('a');
  });
  it('重复的斜杠与点合并，斜杠旁的点去掉', () => {
    expect(cleanOnTyping('a//b..c')).toBe('a/b.c');
    expect(cleanOnTyping('a./b/.c')).toBe('a/b/c');
  });
  it('末尾的斜杠与 .lock 只在提交时去掉', () => {
    expect(cleanOnTyping('feature/')).toBe('feature/');
    expect(cleanBranchName('feature/')).toBe('feature');
    expect(cleanOnTyping('x.lock')).toBe('x.lock');
    expect(cleanBranchName('x.lock')).toBe('x');
  });
});

describe('截断', () => {
  it('84 个字符以内不截断', () => {
    expect(truncateName('x'.repeat(84))).toHaveLength(84);
    const t = truncateName('x'.repeat(80) + 'abcde');
    expect(t).toHaveLength(79);
    expect(t.endsWith('…abcde')).toBe(true);
  });
  it('保留 issue 编号', () => {
    const t = truncateName(`${'a'.repeat(60)}/ABC-12345-${'b'.repeat(60)}`, 40);
    expect(t).toContain('ABC-12345');
    expect(t.endsWith('…bbbbb')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(42);
  });
  it('菜单引号随语言变化', () => {
    setLanguage('en');
    expect(quoted('main')).toBe("'main'");
    setLanguage('zh');
    expect(quoted('main')).toBe('“main”');
  });
});

it('按最长远程名拆分', () => {
  expect(splitRemote('origin/a/b', ['origin'])).toEqual({ remote: 'origin', branch: 'a/b' });
  expect(splitRemote('team/x/main', ['team', 'team/x'])).toEqual({ remote: 'team/x', branch: 'main' });
  expect(splitRemote('main', ['origin'])).toBeNull();
});

it('目录前缀', () => {
  expect([...directoriesOf(['a/b/c', 'a/d', 'e'])]).toEqual(['a', 'a/b']);
});

it('Windows 不可用的名称', () => {
  expect(windowsNameWarning('feature/aux')).toBeTruthy();
  expect(windowsNameWarning('a<b')).toBeTruthy();
  expect(windowsNameWarning('auxiliary')).toBeNull();
});

it('最多列出四个', () => {
  setLanguage('en');
  expect(joinLimited(['a', 'b'])).toBe('a, b');
  expect(joinLimited(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('a, b, c, d and 2 more');
});
