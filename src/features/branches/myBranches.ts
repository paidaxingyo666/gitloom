/** “我的分支”：独占提交非空且全部由我创作的分支。 */
import type { LogRow, RepoInfo } from '@/api/contract';
import { refKey } from './dashboardModel';
import { walkLog } from './logView';

const SHARED = '';
type Row = Pick<LogRow, 'root' | 'hash' | 'parents' | 'refs' | 'mine'>;

/**
 * 按“子提交在父提交之前”的次序喂入全部提交：每个分支头把自己的标记传给祖先，
 * 遇到不同标记即为共享。指向同一提交的多个分支视为一体。
 */
export class MyBranches {
  /** 尚未遇到的提交应有的标记。 */
  private pending = new Map<string, string>();
  private tips = new Map<string, { any: boolean; all: boolean }>();

  add(rows: readonly Row[]) {
    for (const r of rows) {
      const key = `${r.root}\0${r.hash}`;
      const isTip = r.refs.some((x) => x.kind === 'local' || x.kind === 'remote');
      const from = this.pending.get(key);
      this.pending.delete(key);
      if (isTip) this.tips.set(key, { any: false, all: true });
      const owner = isTip ? (from === undefined ? key : SHARED) : (from ?? SHARED);
      const tip = owner === SHARED ? undefined : this.tips.get(owner);
      if (tip) {
        tip.any = true;
        tip.all &&= r.mine;
      }
      for (const p of r.parents) {
        const k = `${r.root}\0${p}`;
        const old = this.pending.get(k);
        this.pending.set(k, old === undefined || old === owner ? owner : SHARED);
      }
    }
  }

  isMine(root: string, hash: string): boolean {
    const t = this.tips.get(`${root}\0${hash}`);
    return !!t && t.any && t.all;
  }
}

export async function findMyBranches(repos: readonly RepoInfo[]): Promise<Set<string>> {
  const m = new MyBranches();
  await walkLog({}, (rows) => m.add(rows));
  const out = new Set<string>();
  for (const r of repos) {
    for (const b of r.localBranches) if (m.isMine(r.root, b.hash)) out.add(refKey(r.root, 'local', b.name));
    for (const b of r.remoteBranches) if (m.isMine(r.root, b.hash)) out.add(refKey(r.root, 'remote', b.name));
  }
  return out;
}
