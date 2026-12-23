/** 进行中操作（合并、变基、拣选、还原）所在仓库的查询，供菜单、工具栏与状态栏共用。 */
import type { RepoInfo, RepoState, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { choose } from '@/ui';

export const reposIn = (state: RepoState): RepoInfo[] => useProject.getState().repos.filter((r) => r.state === state);

/** 仅一个仓库时直接返回，否则让用户选。 */
export async function pickRepo(repos: RepoInfo[]): Promise<Root | undefined> {
  if (repos.length <= 1) return repos[0]?.root;
  const active = useProject.getState().activeRoot;
  return choose({
    title: tr('Select Git Root', '选择 Git 根'),
    items: repos.map((r) => ({ value: r.root, text: r.name, trailing: r.branch ?? undefined })),
    selected: active ?? undefined,
  });
}

export const hasConflicts = () => useProject.getState().repos.some((r) => r.conflictCount > 0);

/** 状态栏与提示用的一句话状态；普通状态返回 null。 */
export function operationText(r: RepoInfo): string | null {
  const b = r.branch ?? r.rebase?.branch ?? '';
  switch (r.state) {
    case 'merging': return tr(`Merging ${b}`, `正在合并 ${b}`);
    case 'rebasing': return r.rebase?.total ? tr(`Rebasing ${b} (${r.rebase.current}/${r.rebase.total})`, `正在变基 ${b}（${r.rebase.current}/${r.rebase.total}）`) : tr(`Rebasing ${b}`, `正在变基 ${b}`);
    case 'cherryPicking': return tr(`Cherry-picking in ${b}`, `正在 ${b} 上拣选`);
    case 'reverting': return tr(`Reverting in ${b}`, `正在 ${b} 上还原`);
    case 'bisecting': return tr('Bisecting', '正在二分查找');
    case 'applying': return tr('Applying patches', '正在应用补丁');
    case 'detached': return tr('Detached HEAD', '游离的 HEAD');
    default: return null;
  }
}
