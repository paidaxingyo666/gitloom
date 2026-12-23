import { describe, expect, it } from 'vitest';
import type { LogRow } from '@/api/contract';
import { fitCount } from './CommitDetailsPanel';
import { toggleRoot } from './filterPopups';
import { findFixupTarget, fixupParts } from './fixup';
import { authorText, formatDate, prettyDateTime, samePerson, shorten, userFilterName, userName } from './format';
import { parseMessage, splitMessage } from './message';
import { wordStart } from './MultiLinePopup';
import { fromInput, toInput } from './PeriodDialog';

const person = (name: string, email = '') => ({ name, email });

describe('姓名与日期', () => {
  it('没有名字时取邮箱前缀，写法不同的同名视为一人', () => {
    expect(userName(person('', 'dev@example.com'))).toBe('dev');
    expect(samePerson(person('John.Smith'), person('john smith'))).toBe(true);
    expect(samePerson(person('李雷'), person('韩梅梅'))).toBe(false);
    expect(userFilterName(person('john.smith'))).toBe('John Smith');
  });
  it('提交者不同加星号，GitHub 网页提交除外', () => {
    expect(authorText({ author: person('A'), committer: person('B') })).toBe('A*');
    expect(authorText({ author: person('A'), committer: person('GitHub', 'noreply@github.com') })).toBe('A');
    expect(authorText({ author: person('A'), committer: person('a') })).toBe('A');
  });
  it('相对时间分界', () => {
    const now = new Date(2026, 4, 20, 15, 0).getTime();
    expect(prettyDateTime(now - 10_000, now)).toBe('Moments ago');
    expect(prettyDateTime(now - 60_000, now)).toBe('A minute ago');
    expect(prettyDateTime(now - 59 * 60_000, now)).toBe('59 minutes ago');
    expect(prettyDateTime(now - 3 * 3_600_000, now)).toMatch(/^Today /);
    expect(prettyDateTime(new Date(2026, 4, 19, 0, 1).getTime(), now)).toMatch(/^Yesterday /);
    const old = new Date(2026, 4, 18, 23, 59).getTime();
    expect(prettyDateTime(old, now)).toContain(formatDate(old));
  });
  it('省略中间', () => {
    expect(shorten('abcdef', 6)).toBe('abcdef');
    expect(shorten('abcdefgh', 6, 2)).toBe('abc…gh');
  });
});

describe('提交消息', () => {
  it('首段为标题，兼容 CRLF', () => {
    expect(splitMessage('a\r\n\r\nb\r\n')).toEqual({ subject: 'a', body: '\n\nb', bold: true });
    expect(splitMessage('a\nb')).toEqual({ subject: 'a\nb', body: '', bold: false });
  });
  it('识别网址与哈希，去掉句末标点', () => {
    const parts = parseMessage('See https://x.io/a_(b). and (http://y.io/c) or 1234567, ok');
    expect(parts.filter((p) => p.t !== 'text')).toEqual([{ t: 'url', text: 'https://x.io/a_(b)' }, { t: 'url', text: 'http://y.io/c' }, { t: 'hash', text: '1234567' }]);
    expect(parts.map((p) => p.text).join('')).toBe('See https://x.io/a_(b). and (http://y.io/c) or 1234567, ok');
  });
  it('不把 javascript: 当链接', () => {
    expect(parseMessage('javascript:alert(1)').every((p) => p.t === 'text')).toBe(true);
  });
});

describe('fixup 前缀', () => {
  const row = (hash: string, subject: string, ...parents: string[]) => ({ hash, subject, parents }) as unknown as LogRow;
  it('逐层拆分', () => {
    expect(fixupParts('fixup! squash! x')).toEqual([{ prefix: 'fixup!', rest: 'squash! x' }, { prefix: 'squash!', rest: 'x' }]);
    expect(fixupParts('x fixup! y')).toEqual([]);
  });
  it('只沿单父提交查找', () => {
    const map = new Map([row('b', 'mid', 'c'), row('c', 'x', 'd', 'e'), row('d', 'y')].map((r) => [r.hash, r]));
    const from = row('a', 'fixup! x', 'b');
    expect(findFixupTarget(from, 'x', (h) => map.get(h), 100)?.hash).toBe('c');
    expect(findFixupTarget(from, 'y', (h) => map.get(h), 100)).toBeNull();
    expect(findFixupTarget(from, 'x', (h) => map.get(h), 1)).toBeNull();
  });
});

describe('过滤输入', () => {
  it('日期边界取当天始末，非法日期为空', () => {
    const start = fromInput('2026-05-20', false)!;
    const end = fromInput('2026-05-20', true)!;
    expect(new Date(start).getHours()).toBe(0);
    expect(toInput(end)).toBe('2026-05-20');
    expect(end).toBeGreaterThan(start);
    expect(fromInput('', false)).toBeNull();
  });
  it('补全从分隔符或排除号之后开始', () => {
    const o = { separator: '|', branches: true } as Parameters<typeof wordStart>[2];
    expect(wordStart('main|fea', 8, o)).toBe(5);
    expect(wordStart('main\nfea', 8, o)).toBe(5);
    expect(wordStart('-fea', 4, o)).toBe(1);
  });
  it('多仓库勾选：取消一个留下其余，全选等于不过滤', () => {
    const all = ['/a', '/b', '/c'];
    const less = toggleRoot({}, all, '/a', false);
    expect(less.roots).toEqual(['/b', '/c']);
    expect(toggleRoot({ roots: ['/b', '/c'] }, all, '/a', false).roots).toBeUndefined();
    expect(toggleRoot({}, all, '/b', true).roots).toEqual(['/b']);
  });
});

it('详情中的分支按宽度截断', () => {
  const w = (s: string) => s.length;
  expect(fitCount(['aa', 'bb'], 100, w)).toBe(2);
  expect(fitCount(['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'], 24, w)).toBeLessThan(3);
});
