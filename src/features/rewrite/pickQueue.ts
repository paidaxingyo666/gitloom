/** 停在冲突处、等用户在提交窗口提交结果的 cherry-pick / revert。提交后由仓库状态监听继续剩余部分。 */
import type { Hash, Root } from '@/api/contract';

export interface Waiting {
  /** 停下时的 HEAD；离开进行中状态而 HEAD 未变，说明操作被放弃。 */
  head: Hash | null;
  resume: () => Promise<void>;
}

const waiting = new Map<Root, Waiting>();

export const awaitCommit = (root: Root, w: Waiting) => waiting.set(root, w);
export const isAwaitingPick = (root: Root) => waiting.has(root);
export const forgetPick = (root: Root) => waiting.delete(root);

export function takePick(root: Root): Waiting | undefined {
  const w = waiting.get(root);
  waiting.delete(root);
  return w;
}
