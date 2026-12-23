/** 统一视图：把两侧文本合成一份，并记录每行对应的左右行号。 */
import type { LineRange } from '@/api/contract';
import { type Chunk, type Side, isEmpty, splitLines } from './model';

export interface UnifiedChunk {
  chunk: Chunk;
  /** 左侧（删除）与右侧（新增）行在合成文本中的位置，前后相接。 */
  removed: LineRange;
  added: LineRange;
}

export interface Unified {
  text: string;
  /** 合成行 → 左 / 右行号；不存在为 -1。 */
  left: number[];
  right: number[];
  chunks: UnifiedChunk[];
}

/** master 决定相等行取自哪一侧（忽略空白时两侧可能不同），也是可编辑的一侧。 */
export function buildUnified(leftText: string, rightText: string, chunks: readonly Chunk[], master: Side): Unified {
  const L = splitLines(leftText);
  const R = splitLines(rightText);
  const lines: string[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const out: UnifiedChunk[] = [];
  let l = 0;
  let r = 0;
  const equal = (le: number, re: number) => {
    // 两侧行数在忽略空行时可能不同，按主侧输出，另一侧尽量逐行对应。
    const n = master === 'right' ? re - r : le - l;
    for (let i = 0; i < n; i++) {
      lines.push(master === 'right' ? R[r + i] : L[l + i]);
      left.push(l + i < le ? l + i : -1);
      right.push(r + i < re ? r + i : -1);
    }
    l = le;
    r = re;
  };
  for (const c of chunks) {
    equal(c.left[0], c.right[0]);
    const at = lines.length;
    for (; l < c.left[1]; l++) {
      lines.push(L[l]);
      left.push(l);
      right.push(-1);
    }
    const mid = lines.length;
    for (; r < c.right[1]; r++) {
      lines.push(R[r]);
      left.push(-1);
      right.push(r);
    }
    out.push({ chunk: c, removed: [at, mid], added: [mid, lines.length] });
  }
  equal(L.length, R.length);
  return { text: lines.join('\n'), left, right, chunks: out };
}

export const unifiedRange = (c: UnifiedChunk): LineRange => [c.removed[0], c.added[1]];

/** 某侧的行在合成文本中的位置；该侧没有对应行时取最近的前一行。 */
export function toUnified(u: Pick<Unified, 'left' | 'right'>, side: Side, line: number): number {
  const map = u[side];
  // 每侧行号单调递增，但夹杂 -1，先二分到附近再线性越过空位。
  let lo = 0;
  let hi = map.length - 1;
  let best = 0;
  while (lo <= hi) {
    let m = (lo + hi) >> 1;
    let k = m;
    while (k <= hi && map[k] < 0) k++;
    if (k > hi) {
      hi = m - 1;
      continue;
    }
    if (map[k] <= line) {
      best = k;
      lo = k + 1;
    } else hi = m - 1;
  }
  return best;
}

/** 合成行对应哪一侧的哪一行，prefer 侧优先。 */
export function fromUnified(u: Pick<Unified, 'left' | 'right'>, line: number, prefer: Side): { side: Side; line: number } {
  const alt: Side = prefer === 'left' ? 'right' : 'left';
  if (u[prefer][line] >= 0) return { side: prefer, line: u[prefer][line] };
  if (u[alt][line] >= 0) return { side: alt, line: u[alt][line] };
  return { side: prefer, line: 0 };
}

/** 光标所在行在指定侧的近似行：没有对应行时取前面最近的一行之后。 */
export function sideLine(u: Pick<Unified, 'left' | 'right'>, line: number, side: Side): number {
  for (let i = Math.min(line, u[side].length - 1); i >= 0; i--) if (u[side][i] >= 0) return u[side][i] + (i === line ? 0 : 1);
  return 0;
}

/**
 * 合成文本中 [from,to] 行的编辑能否写回主侧：每行都来自主侧且在主侧相邻。
 * 返回主侧起始行，不可编辑为 -1。
 */
export function editableSpan(u: Pick<Unified, 'left' | 'right'>, master: Side, from: number, to: number): number {
  const map = u[master];
  for (let i = from; i <= to; i++) if (map[i] < 0 || (i > from && map[i] !== map[i - 1] + 1)) return -1;
  return map[from];
}

/** 编辑后就地更新行映射：[from,to] 行被 count 行取代。返回新映射。 */
export function spliceRows(u: Pick<Unified, 'left' | 'right'>, master: Side, from: number, to: number, count: number): Pick<Unified, 'left' | 'right'> {
  const shift = count - (to - from + 1);
  const start = u[master][from];
  const slave: Side = master === 'left' ? 'right' : 'left';
  const m = [...u[master].slice(0, from), ...Array.from({ length: count }, (_, i) => start + i), ...u[master].slice(to + 1).map((x) => (x < 0 ? x : x + shift))];
  const s = [...u[slave].slice(0, from), ...Array.from({ length: count }, (_, i) => (from + i <= to ? u[slave][from + i] : -1)), ...u[slave].slice(to + 1)];
  return (master === 'left' ? { left: m, right: s } : { left: s, right: m });
}

/** 折叠用：每处差异在合成文本中的区间。 */
export const unifiedRanges = (u: Unified): LineRange[][] => u.chunks.filter((c) => !isEmpty(unifiedRange(c))).map((c) => [unifiedRange(c)]);
