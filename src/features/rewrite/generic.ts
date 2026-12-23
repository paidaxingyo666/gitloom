/** 不属于合并、变基、拣选、还原的历史操作结果的通用提示。 */
import type { HistoryResult, Root, UndoToken } from '@/api/contract';
import { tr } from '@/i18n';
import { notify } from '@/state/notifications';
import { showUntrackedConflict } from '../branches/smartOperation';
import { compact, inRepo, reportRestore, resolveConflicts, showFiles, viewSaved } from './common';
import { notifyWithUndo } from './undo';

export async function finishGeneric(operation: string, root: Root, r: HistoryResult, undo?: UndoToken): Promise<boolean> {
  const title = operation + inRepo(root);
  const failed = tr(`${operation} failed`, `${operation}失败`) + inRepo(root);
  let ok = false;
  switch (r.kind) {
    case 'success':
    case 'empty':
    case 'pendingCommit':
      notifyWithUndo({
        title: tr(`${operation} successful`, `${operation}成功`) + inRepo(root),
        undo,
        texts: { progress: tr(`Undoing ${operation}…`, `正在撤销${operation}…`), impossible: tr(`Cannot undo ${operation}`, `无法撤销${operation}`), failed: tr(`Undo ${operation} failed`, `撤销${operation}失败`) },
      });
      ok = true;
      break;
    case 'conflicts':
      ok = await resolveConflicts(root);
      if (!ok)
        notify({
          type: 'warning',
          title,
          content: tr('There are unresolved conflicts in the working tree.', '工作树中有未解决的冲突。'),
          actions: compact([{ text: tr('Resolve…', '解决…'), keepOpen: true, run: async () => void (await resolveConflicts(root)) }, viewSaved(r.savedChanges)]),
        });
      break;
    case 'untracked':
      showUntrackedConflict({ operation, files: [{ root, files: r.files }] });
      break;
    case 'localChanges':
      notify({ type: 'error', title: failed, content: tr('Your local changes to the following files would be overwritten:', '以下文件的本地更改会被覆盖：') + `\n${r.files.join('\n')}`, actions: compact([showFiles(root, r.files, failed, tr('Show Files', '显示文件'))]) });
      break;
    case 'error':
      notify({ type: 'error', title: failed, content: r.message.trim() });
      break;
    case 'stoppedForEdit':
      break;
  }
  await reportRestore(operation, operation, r.restoreConflicts);
  return ok;
}
