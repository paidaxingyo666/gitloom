import { describe, expect, it } from 'vitest';
import type { BlameCommit } from '@/api/contract';
import { authorPalette, commitColors, lineChanges, mapLines, orderedPalette, shiftMap, shortenName, translateLine } from './annotateModel';

const p = (name: string, email = 'x@y.z') => ({ name, email });
const lines = (...l: string[]) => ({ count: l.length, line: (i: number) => l[i] });

describe('名字缩写', () => {
  it('按类型取部分', () => {
    const n = p('  John  van Doe ');
    expect((['initials', 'last', 'first', 'full', 'email'] as const).map((t) => shortenName(n, t))).toEqual(['JVD', 'Doe', 'John', 'John van Doe', 'x@y.z']);
    expect(shortenName(p('李雷'), 'last')).toBe('李雷');
    expect(shortenName(p('李雷'), 'initials')).toBe('李');
  });
  it('名字是邮箱时取 @ 之前', () => {
    expect(shortenName(p('john.doe@corp.com'), 'last')).toBe('Doe');
    expect(shortenName(p('', 'han_mei@corp.com'), 'first')).toBe('Han');
    expect(shortenName(p('jean-luc p'), 'initials')).toBe('JLP');
  });
});

describe('色带', () => {
  const anchors = ['#000000', '#0a0a0a', '#141414', '#1e1e1e', '#282828'];
  const pal = orderedPalette(anchors);
  it('21 级，首尾为锚点', () => {
    expect(pal).toHaveLength(21);
    expect([pal[0], pal[1], pal[5], pal[20]]).toEqual(['rgb(0, 0, 0)', 'rgb(2, 2, 2)', 'rgb(10, 10, 10)', 'rgb(40, 40, 40)']);
    expect(authorPalette(pal).slice(0, 3)).toEqual([pal[0], pal[4], pal[8]]);
    expect(new Set(authorPalette(pal)).size).toBe(21);
  });
  const c = (hash: string, committerTime: number, name = 'A', uncommitted = false) => ({ hash, committerTime, author: p(name), uncommitted }) as BlameCommit;
  it('按时间从新到旧分配', () => {
    const m = commitColors([c('old', 1), c('new', 3), c('mid', 2), c('0', 9, 'me', true)], 'order', pal);
    expect([m.get('new'), m.get('mid'), m.get('old'), m.has('0')]).toEqual([pal[0], pal[7], pal[14], false]);
  });
  it('按作者、隐藏、只有一个提交', () => {
    const m = commitColors([c('a', 1, 'Zed'), c('b', 2, 'Amy'), c('d', 3, 'Zed')], 'author', pal);
    expect([m.get('b'), m.get('a'), m.get('d')]).toEqual([pal[0], pal[4], pal[4]]);
    expect(commitColors([c('a', 1), c('b', 2)], 'hide', pal).size).toBe(0);
    expect(commitColors([c('a', 1)], 'order', pal).size).toBe(0);
  });
});

describe('行映射', () => {
  // 左 6 行；右侧第 1 行前插入 2 行，左第 3 行被改，左第 5 行删除。
  const chunks = [
    { left: [1, 1], right: [1, 3] },
    { left: [3, 4], right: [5, 6] },
    { left: [5, 6], right: [7, 7] },
  ] as { left: [number, number]; right: [number, number] }[];
  it('改动行为 -1', () => expect([...mapLines(chunks, 7)]).toEqual([0, -1, -1, 1, 2, -1, 4]));
  it('左到右换算', () => expect([0, 1, 2, 3, 4, 6].map((l) => translateLine(chunks, l))).toEqual([0, 3, 4, 5, 6, 7]));
  it('编辑后近似平移', () => {
    const map = Int32Array.from([0, 1, 2, 3]);
    expect([...shiftMap(map, lines('a', 'b', 'c', 'd'), lines('a', 'x', 'y', 'c', 'd'))]).toEqual([0, -1, -1, 2, 3]);
    expect([...shiftMap(map, lines('a', 'a', 'a', 'a'), lines('a', 'a'))]).toEqual([0, 1]);
  });
});

describe('悬停差异', () => {
  it('整行新增、行内修改、未变', () => {
    const right = ['same', 'foo(b)', 'bar', 'new'];
    const chunks = [
      { left: [1, 3], right: [1, 3], inner: [{ left: [4, 5], right: [4, 5] }] },
      { left: [3, 3], right: [3, 4], inner: null },
    ] as any;
    expect(lineChanges(chunks, right, 0)).toBeNull();
    expect(lineChanges(chunks, right, 1)).toEqual([{ start: 4, end: 5, type: 'modified' }]);
    expect(lineChanges(chunks, right, 2)).toEqual([]);
    expect(lineChanges(chunks, right, 3)).toBe('line');
  });
});
