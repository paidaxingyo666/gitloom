/** 逐行注解的纯逻辑：名字缩写、色带、行号映射、悬停差异。规则取自 IDEA 的 AnnotateToggleAction / ShortNameType。 */
import type { BlameCommit, BlameResult, Hash, LineFragment, LineRange, Person } from '@/api/contract';

export type NameType = 'initials' | 'last' | 'first' | 'full' | 'email';
export type ColorMode = 'order' | 'author' | 'hide';
/** outer：-C，包含文件内移动；inner：-M。 */
export type DetectMode = 'none' | 'inner' | 'outer';
export type ColumnId = 'revision' | 'date' | 'author' | 'number';

export interface AnnotateOptions {
  columns: Record<ColumnId, boolean>;
  color: ColorMode;
  names: NameType;
  hoverDiff: boolean;
  ignoreWhitespace: boolean;
  detect: DetectMode;
}

export const DEFAULT_OPTIONS: AnnotateOptions = {
  columns: { revision: false, date: true, author: true, number: false },
  color: 'order',
  names: 'last',
  hoverDiff: true,
  ignoreWhitespace: true,
  detect: 'none',
};

const DELIMITERS = /[.,<>()":_-]/g;
const upperFirst = (s: string) => {
  const [c = ''] = s;
  return c.toUpperCase() + s.slice(c.length);
};

export function shortenName(p: Person, type: NameType): string {
  const email = p.email.trim();
  if (type === 'email') return email || p.name;
  let name = p.name.replace(/\s+/g, ' ').trim() || email;
  if (type === 'full') return name;
  const raw = name;
  const fromEmail = name.indexOf('@') > 0 && !name.includes(' ');
  if (fromEmail) name = name.slice(0, name.indexOf('@')).replace(DELIMITERS, ' ');
  const parts = name.split(' ').filter(Boolean);
  if (!parts.length) return raw;
  if (type === 'initials')
    return parts
      .flatMap((x) => x.split(DELIMITERS))
      .filter(Boolean)
      .map((x) => [...x][0].toUpperCase())
      .join('');
  const r = type === 'first' ? parts[0] : parts[parts.length - 1];
  return fromEmail ? upperFirst(r) : r;
}

const parseHex = (c: string) => [1, 3, 5].map((i) => parseInt(c.trim().slice(i, i + 2), 16));

/** 相邻锚点之间插入 4 个过渡色，分量按整数截断。 */
export function orderedPalette(anchors: readonly string[], between = 4): string[] {
  const out: string[] = [];
  const css = (v: number[]) => `rgb(${v.join(', ')})`;
  anchors.forEach((a, i) => {
    const from = parseHex(a);
    out.push(css(from));
    if (i === anchors.length - 1) return;
    const to = parseHex(anchors[i + 1]);
    for (let k = 1; k <= between; k++) out.push(css(from.map((v, c) => Math.trunc(v + ((to[c] - v) * k) / (between + 1)))));
  });
  return out;
}

/** 作者用同一批颜色，但按步长打乱，使相邻作者颜色差别明显。 */
export function authorPalette(ordered: readonly string[], step = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < step; i++) for (let k = i; k < ordered.length; k += step) out.push(ordered[k]);
  return out;
}

/** 每个提交的背景色；只有一个提交时不着色。 */
export function commitColors(commits: readonly BlameCommit[], mode: ColorMode, palette: readonly string[]): Map<Hash, string> {
  const out = new Map<Hash, string>();
  const done = commits.filter((c) => !c.uncommitted);
  if (mode === 'hide' || !palette.length || new Set(done.map((c) => c.hash)).size < 2) return out;
  if (mode === 'author') {
    const colors = authorPalette(palette);
    const names = [...new Set(done.map((c) => c.author.name))].sort();
    for (const c of done) out.set(c.hash, colors[names.indexOf(c.author.name) % colors.length]);
  } else {
    const times = [...new Set(done.map((c) => c.committerTime))].sort((a, b) => b - a);
    const rank = new Map(times.map((t, i) => [t, i]));
    for (const c of done) out.set(c.hash, palette[Math.floor((palette.length * rank.get(c.committerTime)!) / times.length)]);
  }
  return out;
}

/** 右侧每一行对应的左侧行号；改动过的行为 -1。 */
export function mapLines(chunks: readonly { left: LineRange; right: LineRange }[], rightCount: number): Int32Array {
  const out = new Int32Array(rightCount);
  let r = 0;
  let delta = 0;
  for (const c of chunks) {
    for (; r < c.right[0] && r < rightCount; r++) out[r] = r + delta;
    for (; r < c.right[1] && r < rightCount; r++) out[r] = -1;
    delta = c.left[1] - c.right[1];
  }
  for (; r < rightCount; r++) out[r] = r + delta;
  return out;
}

/** 把左侧的行换算到右侧；落在改动块内时按块内位置取最近的行。 */
export function translateLine(chunks: readonly { left: LineRange; right: LineRange }[], line: number): number {
  let delta = 0;
  for (const { left, right } of chunks) {
    if (line < left[0]) break;
    if (line < left[1]) return Math.min(right[0] + line - left[0], Math.max(right[0], right[1] - 1));
    delta = right[1] - left[1];
  }
  return line + delta;
}

export interface Lines {
  count: number;
  line(i: number): string;
}

/** 编辑后立即给出的近似映射：公共首尾平移，中间改动过的行清空；随后由精确比较取代。 */
export function shiftMap(map: Int32Array, before: Lines, after: Lines): Int32Array {
  const max = Math.min(before.count, after.count);
  let head = 0;
  while (head < max && before.line(head) === after.line(head)) head++;
  let tail = 0;
  while (tail < max - head && before.line(before.count - 1 - tail) === after.line(after.count - 1 - tail)) tail++;
  const out = new Int32Array(after.count).fill(-1);
  for (let i = 0; i < head; i++) out[i] = map[i] ?? -1;
  for (let i = 1; i <= tail; i++) out[after.count - i] = map[before.count - i] ?? -1;
  return out;
}

export type HoverChange = { start: number; end: number; type: 'added' | 'deleted' | 'modified' };

/** 新版本第 line 行相对上一版本的改动：'line' 表示整行新增；数组为行内片段；null 表示这一行没有变化。 */
export function lineChanges(chunks: readonly LineFragment[], right: readonly string[], line: number): 'line' | HoverChange[] | null {
  const c = chunks.find((x) => x.right[0] <= line && line < x.right[1]);
  if (!c) return null;
  if (!c.inner || c.left[0] === c.left[1]) return 'line';
  let at = 0;
  for (let i = c.right[0]; i < line; i++) at += right[i].length + 1;
  const end = at + right[line].length;
  return c.inner
    .filter((f) => f.right[1] >= at && f.right[0] <= end)
    .map((f) => ({
      start: Math.max(f.right[0], at) - at,
      end: Math.min(f.right[1], end) - at,
      type: f.left[0] === f.left[1] ? ('added' as const) : f.right[0] === f.right[1] ? ('deleted' as const) : ('modified' as const),
    }))
    .filter((f) => f.end > f.start || f.type === 'deleted');
}

/** 注解中最新的修订，缺少文件历史时用来判断“当前修订”。 */
export function latestCommit(b: BlameResult): Hash | null {
  let best: BlameCommit | null = null;
  for (const c of b.commits) if (!c.uncommitted && (!best || c.committerTime > best.committerTime)) best = c;
  return best?.hash ?? null;
}
