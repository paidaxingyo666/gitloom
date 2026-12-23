import { describe, expect, it } from 'vitest';
import { rangeWithContext, spliceLines, stagedStatus, toStatus, withChangelists, wordRanges } from './lineStatusModel';

const L = (s: string) => s.split('\n');

it('仅空白不同', () => {
  expect(toStatus([0, 1], [0, 1], ['a b'], ['  a  b']).whitespaceOnly).toBe(true);
  expect(toStatus([0, 1], [0, 1], ['a'], ['b']).whitespaceOnly).toBeUndefined();
  expect(toStatus([0, 0], [0, 1], [], ['']).whitespaceOnly).toBeUndefined();
});

describe('changelist 归属', () => {
  const hunks = [
    { base: [1, 2], work: [1, 2], changelistId: 'a' },
    { base: [5, 5], work: [5, 7], changelistId: 'b' },
  ] as any;
  it('精确时直接采用', () => {
    const r = withChangelists([], hunks, 'a', true, L('0\n1\n2\n3\n4\n5'), L('0\nx\n2\n3\n4\ny\nz\n5'));
    expect(r.map((x) => [x.work, x.hollow, x.data])).toEqual([[[1, 2], undefined, { listId: 'a' }], [[5, 7], true, { listId: 'b' }]]);
  });
  it('编辑后按基准行推断，新块归活动列表', () => {
    const r = withChangelists([{ base: [3, 4], work: [3, 4] }, { base: [5, 5], work: [5, 9] }], hunks, 'a', false, [], []);
    expect(r.map((x) => x.data)).toEqual([{ listId: 'a' }, { listId: 'b' }]);
  });
});

it('暂存模式：已暂存块换算到工作区行，基准取 HEAD', () => {
  const head = 'a\nb\nc\nd';
  const index = 'a\nB\nc\nd';
  const work = 'new\na\nB\nc\nD';
  const r = stagedStatus(head, index, work, [{ left: [1, 2], right: [1, 2] }], [{ left: [0, 0], right: [0, 1] }, { left: [3, 4], right: [4, 5] }]);
  expect(r.ranges.map((x) => [x.work, x.base, !!x.hollow])).toEqual([[[0, 1], [0, 0], false], [[2, 3], [5, 6], true], [[4, 5], [3, 4], false]]);
  expect(L(r.baseText).slice(5, 6)).toEqual(['b']);
  expect(spliceLines(index, [1, 2], head, [1, 2])).toBe(head);
  expect(spliceLines(index, [3, 4], work, [4, 5])).toBe('a\nB\nc\nD');
});

it('按词偏移', () => {
  const r = wordRanges('ab\ncd', 'ab\ncX', [{ left: [1, 2], right: [1, 2], inner: [{ left: [1, 2], right: [1, 2] }] }]);
  expect(r).toEqual([{ left: [4, 5], right: [4, 5] }]);
});

it('区间差异各带一行上下文', () => {
  expect(rangeWithContext(L('a\nb\nc'), L('a\nx\ny\nc'), { base: [1, 2], work: [1, 3] })).toEqual({ left: 'a\nb\nc', right: 'a\nx\ny\nc' });
  expect(rangeWithContext(L('b\nc'), L('c'), { base: [0, 1], work: [0, 0] })).toEqual({ left: 'b\nc', right: 'c' });
});
