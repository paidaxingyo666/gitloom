/**
 * 驼峰 / 通配模糊匹配，算法参照 IntelliJ 的 MinusculeMatcher（不区分大小写）：
 * - 模式按片段匹配，新片段必须从“词首”开始（分隔符后、大写字母、数字、汉字）；
 * - `*` 与空格为通配，其后的片段可从任意位置开始；
 * - 大写的模式字符只匹配大写字母或词首；
 * - 输入了大写驼峰或分隔符时才允许跨越空格、括号等硬分隔符。
 */
export type TextRange = readonly [start: number, end: number];

const HARD = /[ ()\n\t]/;
const SEPARATORS = ' \t\n_-:+.';

const isUpper = (c: string) => c !== c.toLowerCase();
const isLower = (c: string) => c !== c.toUpperCase();
const isDigit = (c: string) => c >= '0' && c <= '9';
const isLetter = (c: string) => isUpper(c) || isLower(c) || /\p{L}/u.test(c);
const isAlnum = (c: string) => isLetter(c) || isDigit(c);
const isIdeograph = (c: string) => /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(c);

export function isWordStart(text: string, i: number): boolean {
  const c = text[i];
  if (c === undefined) return false;
  const prev = i > 0 ? text[i - 1] : '';
  if (isUpper(c)) {
    if (prev && isUpper(prev)) return i + 1 < text.length && isLower(text[i + 1]);
    return true;
  }
  if (isDigit(c) || isIdeograph(c)) return true;
  if (!isLetter(c)) return false;
  return !prev || !isAlnum(prev) || isIdeograph(prev);
}

/** 下一个词的起点；分隔符各自成词。 */
function nextWord(text: string, start: number): number {
  if (start < text.length && !isAlnum(text[start])) return start + 1;
  let i = start + 1;
  while (i < text.length && isAlnum(text[i]) && !isWordStart(text, i)) i++;
  return i;
}

export class Matcher {
  private readonly p: string;
  private readonly lower: string;
  private readonly up: boolean[];
  private readonly low: boolean[];
  private readonly sep: boolean[];
  private readonly meaningful: string;
  private readonly hasHumps: boolean;
  private readonly hasSeparators: boolean;
  private readonly hasDots: boolean;

  constructor(pattern: string) {
    this.p = pattern;
    this.lower = pattern.toLowerCase();
    const chars = [...Array(pattern.length).keys()].map((i) => pattern[i]);
    this.up = chars.map(isUpper);
    this.low = chars.map(isLower);
    this.sep = chars.map((c) => SEPARATORS.includes(c));
    this.meaningful = chars.filter((c) => c !== '*' && c !== ' ').join('').toLowerCase();
    let start = 0;
    while (this.wild(start)) start++;
    this.hasHumps = this.up.some((u, i) => u && i > start) && this.low.some((l, i) => l && i >= start);
    this.hasSeparators = this.sep.some((s, i) => s && i > start);
    this.hasDots = pattern.includes('.', start + 1);
  }

  get pattern() {
    return this.p;
  }

  matches(name: string): boolean {
    return this.match(name) !== null;
  }

  /** 命中的片段（升序、不重叠）；不匹配返回 null。空模式返回空数组。 */
  match(name: string): TextRange[] | null {
    if (name.length < this.meaningful.length) return null;
    const lowerName = name.toLowerCase();
    // toLowerCase 可能改变长度（如 İ），此时下标不再对应，退回按字符转换。
    const ln = lowerName.length === name.length ? lowerName : [...Array(name.length).keys()].map((i) => name[i].toLowerCase()[0]).join('');
    for (let i = 0, from = 0; i < this.meaningful.length; i++) {
      const at = ln.indexOf(this.meaningful[i], from);
      if (at < 0) return null;
      from = at + 1;
    }
    const r = this.matchWildcards(name, ln, 0, 0);
    if (!r) return null;
    const merged: [number, number][] = [];
    for (const [a, b] of r) {
      const last = merged[merged.length - 1];
      if (last && last[1] === a) last[1] = b;
      else merged.push([a, b]);
    }
    return merged;
  }

  /** 匹配程度，越大越靠前；不匹配为 -Infinity。 */
  degree(name: string, fragments: readonly TextRange[] | null = this.match(name)): number {
    if (!fragments) return -Infinity;
    if (!fragments.length) return 0;
    const first = fragments[0];
    const startMatch = first[0] === 0;
    let score = 0;
    let p = -1;
    let skipped = 0;
    let nextHump = 0;
    let humpUpper = false;
    outer: for (const f of fragments) {
      for (let i = f[0]; i < f[1]; i++) {
        const afterGap = i === f[0] && f !== first;
        let hump = false;
        while (nextHump <= i) {
          if (nextHump === i) hump = true;
          else if (afterGap) skipped++;
          nextHump = nextWord(name, nextHump);
        }
        p = this.lower.indexOf(name[i].toLowerCase(), p + 1);
        if (p < 0) break outer;
        const same = name[i] === this.p[p];
        if (hump) humpUpper = same && this.up[p];
        if (afterGap && hump && this.low[p]) score -= 10;
        else if (same) score += this.up[p] ? 50 : i === 0 && startMatch ? 150 : hump ? 1 : 0;
        else if (hump || (this.low[p] && humpUpper)) score -= 1;
      }
    }
    const s = first[0];
    const wordStart = s === 0 || (isWordStart(name, s) && !isWordStart(name, s - 1));
    const afterSeparator = /[/\\]/.test(name.slice(0, s)) || HARD.test(name.slice(0, s));
    return (
      (wordStart ? 1000 : 0) + score - fragments.length - skipped * 10 + (afterSeparator ? 0 : 2) + (startMatch ? 1 : 0) +
      (fragments[fragments.length - 1][1] === name.length ? 1 : 0)
    );
  }

  private wild(i: number) {
    return i >= 0 && i < this.p.length && (this.p[i] === '*' || this.p[i] === ' ');
  }

  private is(c: string, i: number) {
    return i >= 0 && i < this.p.length && this.p[i] === c;
  }

  private matchWildcards(name: string, ln: string, p: number, n: number): TextRange[] | null {
    if (n < 0) return null;
    if (!this.wild(p)) {
      if (p === this.p.length) return [];
      const len = this.fragment(name, ln, p, n);
      return len === 0 ? null : this.inside(name, ln, p, n, len);
    }
    while (this.wild(p)) p++;
    if (p === this.p.length) return [];
    return this.skipWords(name, ln, p, this.nextOccurrence(name, ln, n, p), true);
  }

  private skipWords(name: string, ln: string, p: number, n: number, allowSpecial: boolean): TextRange[] | null {
    let maxFound = 0;
    while (n >= 0) {
      const len = !this.up[p] || isUpper(name[n]) || isWordStart(name, n) || !this.hasHumps ? this.fragment(name, ln, p, n) : 0;
      // 更短或等长的片段已证明无法匹配剩余模式，不必重试。
      if (len > maxFound) {
        if (!this.middle(name, p, n)) maxFound = len;
        const r = this.inside(name, ln, p, n, len);
        if (r) return r;
      }
      const next = this.nextOccurrence(name, ln, n + 1, p);
      n = allowSpecial ? next : this.checkSpecial(name, n + 1, next, p);
    }
    return null;
  }

  private checkSpecial(name: string, start: number, end: number, p: number): number {
    if (end < 0) return -1;
    if (!this.hasSeparators && !this.hasHumps && HARD.test(name.slice(start, end))) return -1;
    if (this.hasDots && !this.is('.', p - 1) && name.slice(start, end).includes('.')) return -1;
    return end;
  }

  private nextOccurrence(name: string, ln: string, start: number, p: number): number {
    if (this.is('*', p - 1) || this.sep[p]) return ln.indexOf(this.lower[p], start);
    return this.nextWordStart(name, ln, p, start);
  }

  private nextWordStart(name: string, ln: string, p: number, start: number): number {
    if (start >= name.length || (this.hasHumps && this.low[p] && !(p > 0 && this.sep[p - 1]))) return -1;
    const symbol = !isAlnum(this.p[p]);
    for (let i = ln.indexOf(this.lower[p], start); i >= 0; i = ln.indexOf(this.lower[p], i + 1)) if (symbol || isWordStart(name, i)) return i;
    return -1;
  }

  /** 从 p/n 开始连续相同的长度。 */
  private fragment(name: string, ln: string, p: number, n: number): number {
    if (this.lower[p] !== ln[n]) return 0;
    let i = 1;
    while (p + i < this.p.length && n + i < name.length && this.lower[p + i] === ln[n + i]) i++;
    return i;
  }

  /** 从词中间开始的匹配（只有 `*` 之后才允许）。 */
  private middle(name: string, p: number, n: number) {
    return this.is('*', p - 1) && !this.wild(p + 1) && isAlnum(name[n]) && !isWordStart(name, n);
  }

  private inside(name: string, ln: string, p: number, n: number, len: number): TextRange[] | null {
    // 词中间的短片段多为巧合，至少 3 个字符（或匹配完整个模式）。
    const min = this.middle(name, p, n) ? 3 : 1;
    for (let i = min; i < len; i++) {
      // 大写模式字符命中了小写字母时，优先尝试后面真正的词首。
      if (this.up[p + i] && this.p[p + i] !== name[n + i]) {
        const at = this.nextWordStart(name, ln, p + i, n + i);
        const rest = at < 0 ? null : this.matchWildcards(name, ln, p + i, at);
        if (rest) return [[n, n + i], ...rest];
      }
    }
    if (p + len >= this.p.length) return [[n, n + len]];
    for (let i = len; i >= min || (i > 0 && this.wild(p + i)); i--) {
      const rest = this.wild(p + i)
        ? this.matchWildcards(name, ln, p + i, n + i)
        : this.skipWords(name, ln, p + i, this.checkSpecial(name, n + i, this.nextOccurrence(name, ln, n + i + 1, p + i), p + i), false);
      if (rest) return [[n, n + i], ...rest];
    }
    return null;
  }
}

/** 列表与树的快速搜索：可从任意位置开始匹配。空模式返回 null。 */
export function speedSearchMatcher(input: string): Matcher | null {
  const p = input.trim();
  return p ? new Matcher(`*${p}`) : null;
}

/**
 * 过滤弹窗（分支等）用：给出匹配片段与排序分。越靠前命中分越高，
 * 与 GitBranchesMatcherWrapper 一致。
 */
export function scoreMatch(m: Matcher, name: string): { ranges: TextRange[]; score: number } | null {
  const ranges = m.match(name);
  return ranges && { ranges, score: m.degree(name, ranges) + (ranges.length ? 10000 - ranges[0][0] : 0) };
}
