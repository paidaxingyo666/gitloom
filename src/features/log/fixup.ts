/** fixup!/squash!/amend! 前缀指向的目标提交（GitLinkToCommitResolver）：只在已读取的提交里沿父提交查找。 */
import type { LogRow } from '@/api/contract';

const PREFIX = /^(fixup!|squash!|amend!) (.*)$/;

/** 逐层拆出前缀；没有前缀返回空数组。每层的 rest 为目标标题。 */
export function fixupParts(subject: string): { prefix: string; rest: string }[] {
  const out: { prefix: string; rest: string }[] = [];
  for (let m = PREFIX.exec(subject); m; m = PREFIX.exec(m[2])) out.push({ prefix: m[1], rest: m[2] });
  return out;
}

/** 遇到合并提交停止该方向；深度限制避免在长历史里反复遍历。 */
export function findFixupTarget(from: LogRow, subject: string, get: (hash: string) => LogRow | undefined, depth: number): LogRow | null {
  let cur = from.parents.length === 1 ? get(from.parents[0]) : undefined;
  for (let i = 0; cur && i < depth; i++) {
    if (cur.subject === subject) return cur;
    cur = cur.parents.length === 1 ? get(cur.parents[0]) : undefined;
  }
  return null;
}
