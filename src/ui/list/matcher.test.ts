import { describe, expect, it } from 'vitest';
import { Matcher, isWordStart, scoreMatch, speedSearchMatcher } from './matcher';
import { naturalCompare } from './naturalCompare';

const frags = (pattern: string, name: string) => speedSearchMatcher(pattern)!.match(name)?.map(([a, b]) => name.slice(a, b)) ?? null;

describe('speed search matcher', () => {
  it('matches a substring anywhere, ignoring case', () => {
    expect(frags('tree', 'ChangesTree.tsx')).toEqual(['Tree']);
    expect(frags('TREE', 'changestree')).toEqual(['tree']);
    expect(frags('gest', 'ChangesTree')).toEqual(['gesT']);
    expect(frags('gesT', 'ChangesTree')).toEqual(['gesT']);
    expect(frags('zz', 'ChangesTree')).toBeNull();
  });
  it('matches camel humps and separated words', () => {
    expect(frags('ct', 'ChangesTree')).toEqual(['C', 'T']);
    expect(frags('chtr', 'ChangesTree')).toEqual(['Ch', 'Tr']);
    expect(frags('CT', 'ChangesTree')).toEqual(['C', 'T']);
    expect(frags('fl', 'feature/login')).toEqual(['f', 'l']);
    expect(frags('sp', 'speed-search-popup')).toEqual(['sp']);
    expect(frags('ssp', 'speed-search-popup')).toEqual(['s', 's', 'p']);
  });
  it('supports wildcards', () => {
    expect(frags('ch*ee', 'ChangesTree')).toEqual(['Ch', 'ee']);
    expect(frags('ch ts', 'ChangesTree.ts')).toEqual(['Ch', 'ts']);
    expect(frags('*', 'abc')).toEqual([]);
  });
  it('does not match lowercase humps across hard separators', () => {
    expect(frags('ab', 'apple banana')).toBeNull();
    expect(frags('a b', 'apple banana')).toEqual(['a', 'b']);
  });
  it('matches uppercase humps', () => {
    expect(frags('changesTree', 'changes_tree')).toEqual(['changes', 'tree']);
    expect(frags('gT', 'ChangesTree')).toBeNull();
  });
  it('works for CJK and digits', () => {
    expect(frags('提交', '修复提交窗口')).toEqual(['提交']);
    expect(frags('修窗', '修复提交窗口')).toEqual(['修', '窗']);
    expect(frags('v12', 'release-v1.2')).toEqual(['v1', '2']);
  });
  it('anchors at the beginning without a leading wildcard', () => {
    expect(new Matcher('tree').match('ChangesTree')).toBeNull();
    expect(new Matcher('ch').match('ChangesTree')).toEqual([[0, 2]]);
  });
  it('ranks earlier and word-start matches first', () => {
    const rank = (p: string, names: string[]) =>
      names
        .map((n) => ({ n, s: scoreMatch(speedSearchMatcher(p)!, n)?.score ?? -Infinity }))
        .filter((x) => x.s > -Infinity)
        .sort((a, b) => b.s - a.s)
        .map((x) => x.n);
    expect(rank('main', ['fix/domain', 'main', 'feature/main-menu'])).toEqual(['main', 'feature/main-menu', 'fix/domain']);
  });
  it('stays fast on repetitive input', () => {
    const t = performance.now();
    expect(speedSearchMatcher('aaaaaaaaaaaaaaaaaaab')!.match('a'.repeat(200))).toBeNull();
    expect(speedSearchMatcher('aBaBaBaBaBx')!.match('aB'.repeat(60) + 'y')).toBeNull();
    speedSearchMatcher('a_a_a_a_a_a_a_ax')!.match('a_'.repeat(60) + 'x_b');
    expect(performance.now() - t).toBeLessThan(500);
  });
  it('detects word starts', () => {
    expect([...'HTTPServer2'].map((_, i) => isWordStart('HTTPServer2', i))).toEqual([true, false, false, false, true, false, false, false, false, false, true]);
  });
});

describe('naturalCompare', () => {
  it('orders numbers by value and ignores case first', () => {
    expect(['b', 'a10', 'A2', 'a1', 'B1'].sort(naturalCompare)).toEqual(['a1', 'A2', 'a10', 'b', 'B1']);
    expect(naturalCompare('a01', 'a1')).not.toBe(0);
    expect(naturalCompare('x', 'x')).toBe(0);
  });
});
