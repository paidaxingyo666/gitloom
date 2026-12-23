/** 历史编辑检查：结果供菜单置灰并说明原因；未知时按可用处理，执行时由历史改写功能再严格检查。 */
import { rpc } from '@/api/client';
import type { LogCommit, RewriteActionKind, RewriteCheck } from '@/api/contract';
import { blockedText } from '@/features/rewrite/rewriteCheck';
import { tr } from '@/i18n';
import { getRepo } from '@/state/project';

export type EditKind = RewriteActionKind | 'fixup';
const KINDS: EditKind[] = ['reword', 'squash', 'drop', 'interactive', 'undoCommit', 'splitChanges', 'fixup'];
const WAIT = 600;

let key = '';
const results = new Map<EditKind, RewriteCheck | null>();
const keyOf = (commits: readonly LogCommit[]) => commits.map((c) => c.root + c.hash).join();

/** 菜单打开前并行检查，最多等一小会儿。 */
export async function checkEdits(commits: readonly LogCommit[], kinds: readonly EditKind[] = KINDS): Promise<void> {
  const mine = keyOf(commits);
  key = mine;
  results.clear();
  if (!commits.length || localReason(commits)) return;
  const { root } = commits[0];
  const all = kinds.map(async (kind) => {
    // 失败时视为未知，执行时会再次检查并报告错误。
    const r = await rpc('rewrite.check', { root, commits: commits.map((c) => c.hash), action: kind === 'fixup' ? undefined : kind }).catch(() => null);
    if (key === mine) results.set(kind, r);
  });
  await Promise.race([Promise.all(all), new Promise((r) => setTimeout(r, WAIT))]);
}

/** 不必询问后端就能判断的原因。 */
function localReason(commits: readonly LogCommit[]): string | null {
  if (commits.some((c) => c.root !== commits[0].root)) return tr('Selected commits are from different repositories', '所选提交来自不同仓库');
  if (!getRepo(commits[0].root)?.head) return tr('Could not find HEAD branch in repository which contains selected commit(s)', '在所选提交所在的仓库中找不到 HEAD 分支');
  return null;
}

/** 不可执行的原因；可执行或未知返回 null。 */
export function editBlocked(commits: readonly LogCommit[], kind: EditKind): string | null {
  if (!commits.length) return null;
  const local = localReason(commits);
  if (local) return local;
  const [first] = commits;
  const merge = commits.find((c) => c.parents.length > 1);
  if (merge && !(kind === 'reword' && merge.hash === getRepo(first.root)?.head)) return tr(`Selected commit has ${merge.parents.length} parents`, `所选提交有 ${merge.parents.length} 个父提交`);
  if (keyOf(commits) !== key) return null;
  const r = results.get(kind);
  return r?.blocked ? blockedText(first.root, r, kind === 'fixup' ? 'squash' : kind, merge) : null;
}
