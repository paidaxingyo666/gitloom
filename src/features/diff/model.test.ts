import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangeHunk, LineFragment, LineRange } from '@/api/contract';
import { setLanguage } from '@/i18n';
import { canGoNext, canGoPrev, changeType, countChunks, goNext, goPrev, localChunks, shiftChunks, splitLines, statusText, textEdit, toChunks, touchesLines, type Chunk } from './model';
import { transfer } from './SideViewer';
import { buildUnified, editableSpan, fromUnified, sideLine, toUnified } from './unified';

beforeAll(() => setLanguage('en'));

/** 按最长公共子序列求差异，供随机测试使用。 */
function lcs(a: string[], b: string[]): LineFragment[] {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out: LineFragment[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const [i0, j0] = [i, j];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) break;
      if (j >= b.length || (i < a.length && t[i + 1][j] >= t[i][j + 1])) i++;
      else j++;
    }
    if (i > i0 || j > j0) out.push({ left: [i0, i], right: [j0, j], inner: null });
    else [i, j] = [i + 1, j + 1];
  }
  return out;
}
const unified = (l: string, r: string, master: 'left' | 'right' = 'right') => {
  const [a, b] = [l.replaceAll('_', '\n'), r.replaceAll('_', '\n')];
  return buildUnified(a, b, toChunks(lcs(splitLines(a), splitLines(b))), master);
};
const sides = (u: ReturnType<typeof unified>) => u.left.map((l, i) => (l >= 0 && u.right[i] >= 0 ? '=' : l >= 0 ? 'L' : 'R')).join('');

describe('统一文本', () => {
  it('U1~U3', () => {
    expect(unified('A_', 'B')).toMatchObject({ text: 'A\n\nB' });
    expect(sides(unified('A_', 'B'))).toBe('LLR');
    const u2 = unified('A_B_C_D_E_F', 'A_X_C_D_Y_F');
    expect(u2.text.replaceAll('\n', ' ')).toBe('A B X C D E Y F');
    expect(sides(u2)).toBe('=LR==LR=');
    expect(unified('A_B_C_D_E_F', 'A_B_X_Y_E_F').text.replaceAll('\n', ' ')).toBe('A B C D X Y E F');
  });
  it('随机文本：两侧的行都完整保留，行号可双向换算', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let k = 0; k < 200; k++) {
      const make = () => Array.from({ length: rnd(12) }, () => 'abc'[rnd(3)]).join('_');
      const [l, r] = [make(), make()];
      const u = unified(l, r);
      const lines = splitLines(u.text);
      for (const [side, src] of [['left', l], ['right', r]] as const) {
        const own = splitLines(src.replaceAll('_', '\n'));
        const rows = u[side].flatMap((n, i) => (n >= 0 ? [[n, i]] : []));
        expect(rows.map(([n]) => n)).toEqual(own.map((_, i) => i));
        for (const [n, i] of rows) {
          expect(lines[i]).toBe(own[n]);
          expect(toUnified(u, side, n)).toBe(i);
          expect(sideLine(u, i, side)).toBe(n);
          expect(fromUnified(u, i, side)).toEqual({ side, line: n });
        }
      }
    }
  });
  it('只有主侧相邻的行可以编辑', () => {
    const u = unified('A_B_C', 'A_X_C');
    expect(editableSpan(u, 'right', 0, 0)).toBe(0);
    expect(editableSpan(u, 'right', 1, 1)).toBe(-1);
    expect(editableSpan(u, 'right', 2, 3)).toBe(1);
    expect(editableSpan(u, 'right', 0, 2)).toBe(-1);
  });
});

describe('导航', () => {
  const ranges: LineRange[] = [[4, 5], [10, 10], [20, 23]];
  it('下一处取首个起点大于光标行的差异', () => {
    expect([0, 4, 10, 20, 39].map((l) => canGoNext(ranges, l, 39))).toEqual([true, true, true, false, false]);
    expect([0, 4, 10].map((l) => goNext(ranges, l))).toEqual([0, 1, 2]);
    expect(canGoNext(ranges, 5, 5)).toBe(false);
  });
  it('上一处跳过光标所在的差异', () => {
    expect([0, 4, 5, 10, 11, 21, 30].map((l) => canGoPrev(ranges, l))).toEqual([false, false, true, true, true, true, true]);
    expect([5, 10, 11, 21, 30].map((l) => goPrev(ranges, l))).toEqual([0, 0, 1, 1, 2]);
  });
});

describe('编辑期间的平移', () => {
  const chunk = (left: LineRange, right: LineRange): Chunk => ({ left, right, inner: null, type: changeType(left, right) });
  it('之后的整体平移，内部的改变长度，跨越边界的失效', () => {
    const list = [chunk([2, 4], [2, 4]), chunk([10, 11], [10, 11])];
    expect(shiftChunks(list, 'right', [{ start: 0, end: 0, shift: 3 }]).map((c) => c.right)).toEqual([[5, 7], [13, 14]]);
    expect(shiftChunks(list, 'right', [{ start: 2, end: 3, shift: 2 }]).map((c) => c.right)).toEqual([[2, 6], [12, 13]]);
    expect(shiftChunks(list, 'right', [{ start: 3, end: 6, shift: -1 }])[0].damaged).toBe(true);
  });
  it('由两段文本求出行级编辑', () => {
    expect(textEdit('a\nb\nc', 'a\nx\ny\nc')).toEqual({ start: 1, end: 2, shift: 1 });
    expect(textEdit('a', 'a')).toBeNull();
  });
});

describe('行号换算', () => {
  it('差异之外精确，之内限制在块内', () => {
    const chunks = [{ left: [2, 4] as LineRange, right: [2, 3] as LineRange }, { left: [8, 8] as LineRange, right: [7, 9] as LineRange }];
    expect([0, 2, 3, 4, 7, 8, 9].map((l) => transfer(chunks, 'left', l))).toEqual([0, 2, 2, 3, 6, 9, 10]);
    expect([2, 3, 7, 8, 9].map((l) => transfer(chunks, 'right', l))).toEqual([2, 4, 8, 8, 8]);
  });
  it('空区间只在光标位于该行时算选中', () => {
    expect(touchesLines([3, 3], [[3, 3]], 10)).toBe(true);
    expect(touchesLines([3, 3], [[2, 3]], 10)).toBe(false);
    expect(touchesLines([10, 10], [[9, 9]], 10)).toBe(true);
    expect(touchesLines([3, 5], [[4, 4]], 10)).toBe(true);
    expect(touchesLines([3, 5], [[5, 5]], 10)).toBe(false);
  });
});

describe('状态文案', () => {
  const hunk = (at: number, changelistId = 'a'): ChangeHunk => ({ base: [at, at + 1], work: [at, at + 1], changelistId }) as ChangeHunk;
  const frag = (at: number): LineFragment[] => [{ left: [at, at + 1], right: [at, at + 1], inner: null }];
  it('统计包含数与其他变更列表', () => {
    const hunks = [hunk(1), hunk(5), hunk(9, 'b')];
    const part = { base: [[1, 2]], work: [[1, 2]] } as never;
    const chunks = localChunks([frag(1), frag(5), frag(9)], hunks, 'a', part);
    expect(statusText(countChunks(chunks), false)).toBe('2 differences, 1 included (1 inactive)');
    expect(statusText(countChunks(localChunks([frag(1), frag(5), frag(9)], hunks, 'a', 'all')), false)).toBe('2 differences (1 inactive)');
  });
  it('没有差异与差异被忽略', () => {
    const none = countChunks([]);
    expect(statusText(none, true)).toBe('No differences');
    expect(statusText(none, false)).toBe('Differences ignored');
    expect(statusText(countChunks(toChunks(frag(1))), false)).toBe('1 difference');
  });
});
