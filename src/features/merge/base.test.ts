import { describe, expect, it } from 'vitest';
import { commonLines } from './base';
import { flattenInner } from './useInner';

describe('合成基准', () => {
  it('只保留公共行', () => {
    expect(commonLines('a\nx\nb\nc\n', [{ left: [1, 2] }, { left: [3, 4] }])).toBe('a\nb\n');
    expect(commonLines('a\nb', [])).toBe('a\nb');
    expect(commonLines('x\ny', [{ left: [0, 2] }])).toBe('');
    expect(commonLines('a\nb', [{ left: [1, 1] }])).toBe('a\nb');
  });
});

describe('块内重新比较的行内差异', () => {
  it('换算为相对整处的偏移', () => {
    const inner = flattenInner(
      [
        { left: [0, 1], base: [0, 1], right: [0, 1], type: 'modified', leftChanged: true, rightChanged: false, resolvable: false, inner: { left: [[1, 2]], base: [[0, 1]], right: [] } },
        { left: [2, 3], base: [2, 2], right: [2, 2], type: 'inserted', leftChanged: true, rightChanged: false, resolvable: false, inner: null },
      ],
      ['abc', 'same', 'new'],
      ['xbc', 'same'],
      ['xbc', 'same'],
      { left: true, right: false },
    );
    expect(inner).toEqual({ left: [[1, 2], [9, 12]], base: [[0, 1]], right: [] });
  });
});
