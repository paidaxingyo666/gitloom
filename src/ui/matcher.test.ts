import { describe, expect, it } from 'vitest';
import { match } from './matcher';

describe('match', () => {
  it('子串不区分大小写，优先词首位置', () => {
    expect(match('log', 'dialog/Login')!.ranges).toEqual([[7, 10]]);
    expect(match('LOG', 'dialog')!.ranges).toEqual([[3, 6]]);
  });
  it('驼峰与分隔符缩写', () => {
    expect(match('lf', 'LoginForm')!.ranges).toEqual([[0, 1], [5, 6]]);
    expect(match('fealog', 'feature/login')!.ranges).toEqual([[0, 3], [8, 11]]);
    expect(match('i499', 'bugfix/ISSUE-499')!.ranges).toEqual([[7, 8], [13, 16]]);
  });
  it('不从词中间开始匹配缩写', () => {
    expect(match('of', 'LoginForm')).toBeNull();
    expect(match('xyz', 'main')).toBeNull();
  });
  it('排序：开头 > 词首 > 中间 > 缩写', () => {
    const s = (t: string) => match('main', t)!.score;
    expect(s('main')).toBeGreaterThan(s('origin/main'));
    expect(s('origin/main')).toBeGreaterThan(s('domain'));
    expect(s('domain')).toBeGreaterThan(s('mA-in'));
  });
  it('中文与空查询', () => {
    expect(match('分支', '新建分支…')!.ranges).toEqual([[2, 4]]);
    expect(match('  ', 'x')!.ranges).toEqual([]);
  });
  it('病态输入不会指数回溯', () => {
    // 指数回溯时永远算不完；上限只为区分这一点，留足机器繁忙的余量。
    const t = Date.now();
    expect(match('a'.repeat(40) + 'b', 'a-'.repeat(300))).toBeNull();
    expect(Date.now() - t).toBeLessThan(4000);
  });
});
