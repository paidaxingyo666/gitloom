/** Git 控制台的文本格式：前缀、折叠 -c 参数、超长截断、终端转义清理。 */
import type { ConsoleLine } from '@/api/contract';

export const MAX_CHARS = 12000;
const KEEP = 10000;

/** 去掉 ANSI 颜色与光标控制序列；控制台自己按行类型着色。 */
export const stripAnsi = (s: string) => s.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g, '');

export function truncate(s: string): string {
  if (s.length <= MAX_CHARS) return s;
  return `${s.slice(0, KEEP * 0.3)}\n...\n${s.slice(-KEEP * 0.7)}`;
}

export function timestamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** 进度行（`Receiving objects:  45% (9/20)`）反复刷新，只保留最后一次。 */
export function progressKey(text: string): string | null {
  return /^(?:remote: )?([A-Z][\w -]*):\s+\d+%/.exec(text)?.[1] ?? null;
}

export function formatLine(l: ConsoleLine, rootName: string): string {
  const text = truncate(stripAnsi(l.text).replace(/\r\n?/g, '\n').replace(/\n+$/, ''));
  return l.kind === 'command' ? `${timestamp(l.time)}: [${rootName}] ${text}` : text;
}

/** 命令行中可折叠的 `-c key=value …` 区段，返回相对偏移。 */
export function configRange(text: string): [from: number, to: number] | null {
  const m = /(?:\s-c\s[\w.]+=[^ ]*)+/.exec(text);
  return m ? [m.index + 1, m.index + m[0].length] : null;
}

export interface Entry {
  seq: number;
  root: string;
  kind: ConsoleLine['kind'];
  text: string;
  progress: string | null;
}

/** 追加并合并进度行；返回新数组与第一处变化的下标（其后需要重绘）。 */
export function appendLines(list: Entry[], lines: ConsoleLine[], nameOf: (root: string) => string, limit: number): { list: Entry[]; from: number } {
  const out = list.slice();
  let from = out.length;
  for (const l of lines) {
    const e: Entry = { seq: l.seq, root: l.root, kind: l.kind, text: formatLine(l, nameOf(l.root)), progress: l.kind === 'command' ? null : progressKey(l.text) };
    const last = out[out.length - 1];
    if (last && e.seq <= last.seq) continue;
    if (last?.progress && last.progress === e.progress && last.root === e.root) {
      out[out.length - 1] = e;
      from = Math.min(from, out.length - 1);
    } else out.push(e);
  }
  if (out.length > limit) {
    // 一次多删一些，避免达到上限后每来一行都整体重排。
    out.splice(0, out.length - limit + Math.floor(limit / 10));
    from = 0;
  }
  return { list: out, from };
}
