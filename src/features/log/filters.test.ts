import { describe, expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { branchValueText, filterTitle, hashesIn, isEmptyFilter, normalizeFilter, parsePath, parseValues, pathText, pushRecent, singleBranch, tabTitle, valuesText } from './filters';

setLanguage('en');
const one = [{ root: '/w/app', name: 'app' }];
const two = [...one, { root: '/w/api', name: 'api' }];
const H = 'a'.repeat(40);

describe('过滤条件', () => {
  it('规整', () => {
    expect(normalizeFilter({ text: '  ', regex: true, users: [], branches: [] })).toEqual({});
    expect(normalizeFilter({ text: ' x ', matchCase: true })).toEqual({ text: 'x', matchCase: true });
    expect(normalizeFilter({ roots: ['/a'], paths: [{ root: '/a', path: 'x', isDirectory: false }] })).not.toHaveProperty('roots');
    expect(isEmptyFilter({ roots: [] })).toBe(false);
  });
  it('哈希', () => {
    expect(hashesIn('abcdef1, 1234567')).toEqual(['abcdef1', '1234567']);
    expect(hashesIn('abcdef1 fix')).toBeNull();
    expect(hashesIn('abcdef')).toBeNull();
  });
  it('单一分支', () => {
    expect(singleBranch({ branches: ['main'] })).toBe('main');
    for (const b of ['-main', 'a..b', H]) expect(singleBranch({ branches: [b] })).toBeNull();
  });
  it('值的解析与显示', () => {
    expect(parseValues('a | b\nc|a')).toEqual(['a', 'b', 'c']);
    expect(branchValueText(H)).toBe('aaaaaaaa');
    expect(branchValueText(`${H}..main`)).toBe('aaaaaaaa..main');
    expect(valuesText(['feature/one', 'feature/two'], (x) => x)).toHaveLength(20);
  });
  it('路径', () => {
    expect(parsePath('src/', one)).toEqual({ root: '/w/app', path: 'src', isDirectory: true });
    expect(parsePath('/w/app/a.ts', one)).toEqual({ root: '/w/app', path: 'a.ts', isDirectory: false });
    expect(parsePath('api/x.go', two)).toEqual({ root: '/w/api', path: 'x.go', isDirectory: false });
    expect(parsePath('nope/x.go', two)).toBeNull();
    expect(parsePath('/elsewhere/x', one)).toBeNull();
    for (const t of ['src/', 'a/b.ts']) expect(pathText(parsePath(t, one)!, one)).toBe(t);
  });
  it('最近值按集合去重', () => {
    expect(pushRecent([['a', 'b'], ['c']], ['b', 'a'])).toEqual([['b', 'a'], ['c']]);
  });
});

describe('标签标题', () => {
  it('单个条件不带介词', () => {
    expect(tabTitle({}, {}, one)).toBe('Log');
    expect(tabTitle({ branches: ['main'] }, {}, one)).toBe('Log: main');
  });
  it('多个条件按键名次序并带介词', () => {
    expect(filterTitle({ users: ['*'], branches: ['main'], text: 'fix', noMerges: true }, {}, one)).toBe('on main --no-merges containing fix by me');
    expect(filterTitle({ branches: ['main'] }, { firstParent: true }, one)).toBe('--first-parent on main');
  });
  it('哈希优先，过长截断', () => {
    expect(filterTitle({ text: H, branches: ['x'] }, {}, one)).toBe('aaaaaaaa');
    expect(filterTitle({ text: 'x'.repeat(300) }, {}, one)).toHaveLength(150);
  });
});
