/** 正在进行的变基在界面侧的说明，以及多仓库依次变基时的进度。继续、中止从任何入口触发都能接上。 */
import type { Hash, Root } from '@/api/contract';

export interface RebaseGroup {
  /** 已成功的仓库；中止时可一并回滚。 */
  done: {
    root: Root;
    before: Hash;
    /** 变基后的位置；此后仓库又有变化就不能再回滚。 */
    after: Hash;
    rebased: string | null;
    /** 变基前所在的分支，回滚后切回。 */
    branch: string | null;
  }[];
  /** 尚未开始的仓库。 */
  rest: Root[];
  start: (root: Root) => Promise<boolean>;
}

/** 用于成功通知的说明；继续由外部发起的变基时两者都可能未知。 */
export interface RebaseLabel {
  branch?: string;
  /** 变基前先检出了该分支。 */
  checkedOut?: boolean;
  base?: string;
  /** 变基前所在的分支。 */
  initial?: string | null;
  group?: RebaseGroup;
}

const labels = new Map<Root, RebaseLabel>();

export const rememberRebase = (root: Root, label: RebaseLabel) => labels.set(root, label);
export const forgetRebase = (root: Root) => labels.delete(root);
export const rebaseLabel = (root: Root) => labels.get(root);
