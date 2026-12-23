/** 快速搜索匹配：不区分大小写的子串优先，其次按词首/驼峰缩写匹配（IDEA MinusculeMatcher 的常用行为）。 */
export type Range = [start: number, end: number];

export interface Match {
  ranges: Range[];
  /** 越大越好。 */
  score: number;
}

const isWord = (c: string) => /[\p{L}\p{N}]/u.test(c);

function wordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const p = text[i - 1];
  const c = text[i];
  if (!isWord(p)) return true;
  if (/\p{Lu}/u.test(c) && !/\p{Lu}/u.test(p)) return true;
  return /\d/.test(c) !== /\d/.test(p);
}

export function match(pattern: string, text: string): Match | null {
  const q = pattern.trim().toLowerCase();
  if (!q) return { ranges: [], score: 0 };
  const t = text.toLowerCase();
  // 少数字符转小写后长度会变，此时位置对不上，只做包含判断。
  const aligned = t.length === text.length;
  let best = -1;
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + 1)) {
    if (best < 0) best = i;
    if (aligned && wordStart(text, i)) {
      best = i;
      break;
    }
  }
  if (best >= 0) {
    const start = aligned && wordStart(text, best);
    return { ranges: aligned ? [[best, best + q.length]] : [], score: (best === 0 ? 3000 : start ? 2000 : 1000) - Math.min(text.length, 500) };
  }
  if (!aligned || q.length > 64) return null;
  const ranges = humps(q, text, t);
  return ranges && { ranges, score: 500 - ranges.length * 10 - Math.min(text.length, 300) / 10 };
}

/** 每段字符必须从词首开始连续匹配；记忆失败状态以避免指数回溯。 */
function humps(q: string, text: string, t: string): Range[] | null {
  const failed = new Set<number>();
  const go = (qi: number, from: number): Range[] | null => {
    while (qi < q.length && q[qi] === ' ') qi++;
    if (qi === q.length) return [];
    const key = qi * (t.length + 1) + from;
    if (failed.has(key)) return null;
    for (let i = from; i < t.length; i++) {
      if (t[i] !== q[qi] || !wordStart(text, i)) continue;
      let n = 1;
      while (qi + n < q.length && i + n < t.length && t[i + n] === q[qi + n]) n++;
      for (; n > 0; n--) {
        const rest = go(qi + n, i + n);
        if (rest) return [[i, i + n], ...rest];
      }
    }
    failed.add(key);
    return null;
  };
  return go(0, 0);
}
