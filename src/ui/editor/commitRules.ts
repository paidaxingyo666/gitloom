/** 提交消息检查与换行，对应 SubjectBodySeparation / SubjectLimit / BodyLimit 三项检查。 */

export type CommitProblemKind = 'blankLine' | 'subjectLimit' | 'bodyLimit';

export interface CommitProblem {
  kind: CommitProblemKind;
  line: number;
  from: number;
  to: number;
  limit: number;
}

export interface CommitRules {
  /** 主题与正文间必须有空行，默认开。 */
  blankLine?: boolean;
  /** 主题长度上限，默认 72；0 表示关闭该项检查。 */
  subjectLimit?: number;
  bodyLimit?: number;
}

export const DEFAULT_LIMIT = 72;

const limits = (r: CommitRules) => ({ blank: r.blankLine ?? true, subject: r.subjectLimit ?? DEFAULT_LIMIT, body: r.bodyLimit ?? DEFAULT_LIMIT });

export function inspectCommitMessage(text: string, rules: CommitRules = {}): CommitProblem[] {
  const { blank, subject, body } = limits(rules);
  const out: CommitProblem[] = [];
  let from = 0;
  text.split('\n').forEach((s, line) => {
    const to = from + s.length;
    if (line === 1 && blank && s.length > 0) out.push({ kind: 'blankLine', line, from, to, limit: 0 });
    const limit = line === 0 ? subject : body;
    if (limit > 0 && s.length > limit) out.push({ kind: line === 0 ? 'subjectLimit' : 'bodyLimit', line, from: from + limit, to, limit });
    from = to + 1;
  });
  return out;
}

const isCjk = (c: number) => (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef);
/** 不应出现在行首的标点。 */
const NO_START = /[，。、；：？！）》」』】”’…,.;:?!)\]}]/;

function breakAt(s: string, indent: number, limit: number): { end: number; next: number } | null {
  let found: { end: number; next: number } | null = null;
  for (let i = indent + 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let hit: { end: number; next: number } | null = null;
    if (c === 32 || c === 9) {
      let end = i;
      while (end > indent && /\s/.test(s[end - 1])) end--;
      let next = i;
      while (next < s.length && /\s/.test(s[next])) next++;
      if (end > indent && next < s.length) hit = { end, next };
    } else if ((isCjk(c) || isCjk(s.charCodeAt(i - 1))) && !/\s/.test(s[i - 1]) && !NO_START.test(s[i]) && !/[（《「『【“‘(\[{]/.test(s[i - 1])) hit = { end: i, next: i };
    if (!hit) continue;
    // 首选不超过上限的最后一个断点；没有时取其后的第一个。
    if (hit.end <= limit) found = hit;
    else return found ?? hit;
  }
  return found;
}

/** 把一行按上限折行，续行保留缩进；没有可断开的位置时允许超长。 */
export function wrapLine(line: string, limit: number): string[] {
  const out: string[] = [];
  const indent = /^\s*/.exec(line)![0];
  let rest = line;
  while (limit > 0 && rest.length > limit) {
    const b = breakAt(rest, out.length || indent.length ? indent.length : 0, limit);
    if (!b) break;
    out.push(rest.slice(0, b.end));
    rest = indent + rest.slice(b.next);
  }
  out.push(rest);
  return out;
}

/** “重新格式化提交消息”：补空行并折正文的长行，主题保持不变。 */
export function reformatCommitMessage(text: string, rules: CommitRules = {}): string {
  const { blank, body } = limits(rules);
  const lines = text.split('\n');
  if (blank && lines.length > 1 && lines[1]) lines.splice(1, 0, '');
  return [lines[0], ...lines.slice(1).flatMap((l) => wrapLine(l, body))].join('\n');
}
