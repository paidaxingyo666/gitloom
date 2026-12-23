/** 收藏的切换。 */
import { rpc } from '@/api/client';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { reloadRepos } from '@/state/project';
import { findRef, reposOf } from './refs';
import type { BranchTarget } from './refs';

/** 任一仓库中未收藏则全部收藏，否则全部取消。 */
export async function toggleFavorite(targets: readonly BranchTarget[]): Promise<void> {
  try {
    for (const { roots, name, kind } of targets) {
      const repos = reposOf(roots).filter((r) => findRef(r, kind, name));
      const favorite = repos.some((r) => !findRef(r, kind, name)!.favorite);
      for (const r of repos) if (findRef(r, kind, name)!.favorite !== favorite) await rpc('repo.setFavorite', { root: r.root, kind, name, favorite });
    }
    await reloadRepos();
  } catch (e) {
    notifyError(tr('Could not change favorites', '无法更改收藏'), e);
  }
}
