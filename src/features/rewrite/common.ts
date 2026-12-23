/** 历史改写各流程共用的工具：仓库名、忙碌保护、冲突解决、保存的本地改动提示。 */
import { rpc, toRpcError } from '@/api/client';
import type { HistoryResult, MultiRootResult, RepoInfo, RepoPath, RepoState, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { hasSlot } from '@/app/slots';
import { showSaved } from '@/features/shelf/shelfOps';
import { reportIndexOnly, restoredWithConflicts } from '@/features/sync/savedChanges';
import { tr } from '@/i18n';
import { services } from '@/services';
import { notify, removeNotification } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { getRepo, reloadRepos, useProject } from '@/state/project';

export const short = (hash: string) => hash.slice(0, 8);
export const allRepos = (): RepoInfo[] => useProject.getState().repos;
export const isMulti = () => allRepos().length > 1;
export const repoName = (root: Root) => getRepo(root)?.name ?? root;
/** 多仓库时在操作名后注明仓库。 */
export const inRepo = (root: Root) => (isMulti() ? tr(` in ${repoName(root)}`, `（${repoName(root)}）`) : '');
export const branchOf = (root: Root) => {
  const r = getRepo(root);
  return r?.branch ?? r?.rebase?.branch ?? null;
};
export const branchText = (root: Root) => branchOf(root) ?? tr('detached HEAD', '游离的 HEAD');

export const compact = (list: (NotificationAction | false | null | undefined)[]): NotificationAction[] => list.filter((a) => !!a);

export type Op = 'merge' | 'rebase' | 'cherry-pick' | 'revert';
export const OP_ZH: Record<Op, string> = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '还原' };
export const opOfState = (s: RepoState | undefined): Op | null =>
  s === 'merging' ? 'merge' : s === 'rebasing' ? 'rebase' : s === 'cherryPicking' ? 'cherry-pick' : s === 'reverting' ? 'revert' : null;

/** 直接询问后端的当前状态；界面里的仓库信息可能还没刷新。 */
export const stateOf = async (root: Root): Promise<RepoState> => (await rpc('repo.info', { root })).state;

const busy = new Set<Root>();
export const isBusy = (root: Root) => busy.has(root);

/** 同一仓库同时只跑一个改写操作，重复点击直接忽略；结束后刷新仓库信息再返回，保证后续提示基于新状态。 */
export async function exclusive<T>(roots: readonly Root[], fn: () => Promise<T>): Promise<T | undefined> {
  if (roots.some((r) => busy.has(r))) {
    notify({ type: 'warning', key: 'rewrite.busy', content: tr('Another Git operation is already running', '另一个 Git 操作正在进行') });
    return undefined;
  }
  roots.forEach((r) => busy.add(r));
  try {
    return await fn();
  } finally {
    // 刷新失败会由仓库面板自行提示，不应掩盖操作本身的结果。
    await reloadRepos().catch(() => {});
    roots.forEach((r) => busy.delete(r));
  }
}

/** 打开冲突对话框；冲突功能不可用时视为未解决，由通知继续引导。换到别的项目后查不到这些冲突，也不能当作已解决。 */
export async function resolveConflicts(root: Root, reversed?: boolean): Promise<boolean> {
  return hasService('resolveConflicts') && getRepo(root) ? services.resolveConflicts([root], reversed ? { reversed } : undefined) : false;
}

export const opKey = (root: Root) => `rewrite.op:${root}`;
/** 操作已结束或换了状态：本模块与更新项目留下的“解决、继续、中止”通知都不再适用。 */
export const clearOp = (root: Root) => {
  removeNotification(opKey(root));
  removeNotification(`sync.conflicts.${root}`);
};

export const viewSaved = (as: 'stash' | 'shelf' | undefined, text?: string): NotificationAction | false =>
  !!as &&
  hasSlot(as === 'stash' ? 'stashTab' : 'shelfTab') && {
    text: text ?? (as === 'stash' ? tr('View Stash…', '查看贮藏…') : tr('View Shelf…', '查看搁置…')),
    run: () => showSaved(as),
    keepOpen: true,
  };

type Restore = MultiRootResult['restoreConflicts'];

/** 操作完成了但本地改动没有顺利放回。 */
export async function reportRestore(op: string, opZh: string, list: Restore | undefined) {
  for (const c of reportIndexOnly(list ?? [])) {
    const conflicted = await restoredWithConflicts(c);
    if (conflicted && (await resolveConflicts(c.root, true))) continue;
    if (conflicted)
      notify({
        type: 'warning',
        key: `rewrite.restore:${c.root}`,
        title: tr('Local changes were restored with conflicts', '本地更改已恢复，但存在冲突'),
        content: tr('Your uncommitted changes were saved to stash.\nUnstash is not complete, you have unresolved merges in your working tree\nResolve conflicts and drop the stash.', '未提交的更改已保存到贮藏。\n取消贮藏尚未完成，工作树中有未解决的冲突。\n请解决冲突，然后删除该贮藏。'),
        actions: compact([
          viewSaved(c.savedAs, tr('View saved changes…', '查看已保存的更改…')),
          { text: tr('Resolve conflicts…', '解决冲突…'), keepOpen: true, run: async () => void ((await resolveConflicts(c.root, true)) && removeNotification(`rewrite.restore:${c.root}`)) },
        ]),
        sticky: true,
      });
    else
      notify({
        type: 'warning',
        key: `rewrite.restore:${c.root}`,
        title: tr('Local changes were not restored', '本地更改未恢复'),
        content: c.savedAs === 'stash'
          ? tr(`Before ${op} your uncommitted changes were saved to stash.`, `${opZh}前，未提交的更改已保存到贮藏。`)
          : tr(`Before ${op} your uncommitted changes were saved to shelf.`, `${opZh}前，未提交的更改已保存到搁置。`),
        actions: compact([viewSaved(c.savedAs, tr('View saved changes…', '查看已保存的更改…'))]),
        sticky: true,
      });
  }
}

/** 恢复合并等操作前保存的改动；没有保存过则什么都不做。 */
export async function restoreSaved(root: Root, op: string, opZh: string) {
  if (!(await rpc('rewrite.savedChanges', { root })).length) return;
  await reportRestore(op, opZh, await rpc('rewrite.restoreSaved', { root }));
}

/** 列出文件的动作：在差异工具里逐个查看。 */
export function showFiles(root: Root, files: RepoPath[], title: string, text: string): NotificationAction | false {
  return (
    files.length > 0 &&
    hasService('openDiff') && {
      text,
      keepOpen: true,
      run: () => {
        services.openDiff({
          key: `rewrite.files:${root}`,
          title,
          index: 0,
          files: files.map((path) => ({
            root,
            path,
            status: 'modified',
            left: { ref: { kind: 'revision', root, rev: 'HEAD', path }, title: 'HEAD' },
            right: { ref: { kind: 'worktree', root, path }, title: tr('Current version', '当前版本'), editable: true },
          })),
        });
      },
    }
  );
}

/** MERGE_MSG 等文件里的消息；git 附带的“# Conflicts:”清单不该进入提交消息。 */
export async function pendingMessage(project: string, root: Root): Promise<string> {
  const p = await rpc('commit.prepare', { project });
  return (p.roots.find((r) => r.root === root)?.pendingMessage ?? '').replace(/^#.*$/gm, '').trim();
}

/** 后端在仍有未解决冲突时以 unmerged 报错；统一成冲突结果处理。 */
export async function asConflicts<T extends HistoryResult>(run: () => Promise<T>): Promise<T | (HistoryResult & { kind: 'conflicts' })> {
  try {
    return await run();
  } catch (e) {
    const err = toRpcError(e);
    if (err.code === 'unmerged') return { kind: 'conflicts', files: err.details?.files ?? [] };
    throw e;
  }
}
