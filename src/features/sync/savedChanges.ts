/** 自动保存的本地改动没有完整恢复时的提示。 */
import { rpc } from '@/api/client';
import type { MultiRootResult, UpdateResult } from '@/api/contract';
import { hasSlot } from '@/app/slots';
import { showSaved } from '@/features/shelf/shelfOps';
import { tr } from '@/i18n';
import { notify, removeNotification } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { compact, isMulti, repoName, resolveAction } from './common';

type SavedAs = 'stash' | 'shelf';

function viewSaved(as: SavedAs): NotificationAction | false {
  return hasSlot(as === 'stash' ? 'stashTab' : 'shelfTab') && { text: tr('View saved changes…', '查看已保存的更改…'), run: () => showSaved(as), keepOpen: true };
}

const roots = (list: { root: string }[]) => (isMulti() ? `\n${list.map((x) => repoName(x.root)).join('\n')}` : '');

type Restore = MultiRootResult['restoreConflicts'];

/**
 * 改动已放回工作区、只是有冲突待解决。带有文件名不代表已放回：贮藏可能因文件被占用而整个没有应用，
 * 搁置中冲突的文件不会写入工作区。只有仓库里真有未合并文件才算，查不到时按没有放回处理，以免用户删掉唯一一份。
 */
export async function restoredWithConflicts(c: Restore[number]): Promise<boolean> {
  if (c.savedAs !== 'stash' || !c.files.length) return false;
  return rpc('repo.info', { root: c.root }).then((r) => r.conflictCount > 0, () => false);
}

/** 工作区已恢复、只有暂存内容放不回去的单独说明：没有冲突可解决，也不能提示用户删除保存的内容。返回其余各项。 */
export function reportIndexOnly(list: Restore): Restore {
  for (const c of list.filter((x) => x.indexOnly)) {
    const files = c.files.slice(0, 20).join('\n') + (c.files.length > 20 ? '\n…' : '');
    notify({
      type: 'warning',
      key: `sync.indexOnly.${c.root}`,
      title: tr('Staged changes were not fully restored', '暂存的更改未完全恢复') + (isMulti() ? ` (${repoName(c.root)})` : ''),
      content:
        (c.savedAs === 'stash'
          ? tr('The staged versions of these files differ from the working tree and could not be put back. They are kept in the stash:', '以下文件的暂存版本与工作树不同，无法放回，仍保留在贮藏中：')
          : tr('The staged versions of these files differ from the working tree and could not be put back. They are kept in a separate shelf whose name ends with “(index)”:', '以下文件的暂存版本与工作树不同，无法放回，已另存为名称以“(index)”结尾的搁置：')) + `\n${files}`,
      actions: compact([viewSaved(c.savedAs)]),
      sticky: true,
    });
  }
  return list.filter((x) => !x.indexOnly);
}

/** 通知里提到的、要等进行中的操作结束才会放回改动的仓库；试过但没能放回的不在其中，那些通知须一直保留。 */
const waiting: Record<SavedAs, { roots: Set<string>; failed: boolean }> = { stash: { roots: new Set(), failed: false }, shelf: { roots: new Set(), failed: false } };

/** 仓库的改动已随操作结束而处理完：不再有等待中的仓库时收起“未恢复”的通知。 */
export function savedChangesSettled(root: string) {
  for (const as of ['stash', 'shelf'] as const) {
    const w = waiting[as];
    if (w.roots.delete(root) && !w.roots.size && !w.failed) removeNotification(`sync.notRestored.${as}`);
  }
}

/** operation 为动词短语，例如 update、pull。 */
export async function notifySavedChanges(r: Pick<UpdateResult, 'notRestored' | 'restoreConflicts'>, operation: string, operationZh: string) {
  const list = reportIndexOnly(r.restoreConflicts);
  const applied = await Promise.all(list.map(restoredWithConflicts));
  const failed = list.filter((_, i) => !applied[i]);
  for (const as of ['stash', 'shelf'] as const) {
    const pending = (r.notRestored ?? []).filter((x) => x.savedAs === as);
    const kept = [...pending, ...failed.filter((x) => x.savedAs === as)];
    if (kept.length) {
      waiting[as] = { roots: new Set(pending.map((x) => x.root)), failed: kept.length > pending.length };
      notify({
        type: 'warning',
        key: `sync.notRestored.${as}`,
        title: tr('Local changes were not restored', '本地更改未恢复'),
        content:
          (as === 'stash'
            ? tr(`Before ${operation} your uncommitted changes were saved to stash.`, `${operationZh}前，未提交的更改已保存到贮藏。`)
            : tr(`Before ${operation} your uncommitted changes were saved to shelf.`, `${operationZh}前，未提交的更改已保存到搁置。`)) + roots(kept),
        actions: compact([viewSaved(as)]),
        sticky: true,
      });
    }
  }
  const bad = list.filter((_, i) => applied[i]);
  if (bad.length)
    notify({
      type: 'warning',
      key: 'sync.restoreConflicts.stash',
      title: tr('Local changes were restored with conflicts', '本地更改已恢复，但存在冲突'),
      content: tr('Your uncommitted changes were saved to stash.\nUnstash is not complete, you have unresolved merges in your working tree\nResolve conflicts and drop the stash.', '未提交的更改已保存到贮藏。\n取消贮藏尚未完成，工作树中有未解决的冲突。\n请解决冲突，然后删除该贮藏。') + roots(bad),
      actions: compact([viewSaved('stash'), resolveAction(bad.map((x) => x.root), { reversed: true })]),
      sticky: true,
    });
}
