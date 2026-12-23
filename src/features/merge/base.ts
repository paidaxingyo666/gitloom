/** 没有共同祖先（双方新增、补丁缺少基准）时，用两侧的公共行充当 base，公共部分便不会显示为冲突。 */
import { rpc } from '@/api/client';
import type { LineFragment } from '@/api/contract';

export function commonLines(left: string, fragments: readonly Pick<LineFragment, 'left'>[]): string {
  const lines = left.split('\n');
  const out: string[] = [];
  let at = 0;
  for (const f of fragments) {
    out.push(...lines.slice(at, f.left[0]));
    at = f.left[1];
  }
  out.push(...lines.slice(at));
  return out.join('\n');
}

export async function synthesizeBase(left: string, right: string): Promise<string> {
  if (!left || !right) return '';
  try {
    return commonLines(left, await rpc('diff.compare', { left, right, options: { ignorePolicy: 'default', highlightPolicy: 'lines' } }));
  } catch {
    // 过大时退回空基准，由查看器自行提示。
    return '';
  }
}
