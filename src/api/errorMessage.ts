/** 后端只给出英文说明、又需要用户动手处理的错误，在这里换成界面语言的说明。 */
import { tr } from '@/i18n';
import type { RootError } from './contract';

interface Failure {
  code?: string;
  message: string;
  details?: any;
}

/** 自动保存失败又没能完全放回时附在消息末尾。那份搁置是唯一的副本，换用界面语言的说明时也不能丢。 */
const KEPT = /\nLocal changes were not fully restored and are kept in the shelf: ([^]*)$/;

export function errorMessage(e: Failure): string {
  const kept = KEPT.exec(e.message)?.[1];
  if (kept === undefined) return explain(e);
  return `${explain({ ...e, message: e.message.replace(KEPT, '') })}\n${tr(`Local changes were not fully restored and are kept in the shelf: ${kept}`, `本地更改没有完全恢复，仍保存在搁置中：${kept}`)}`;
}

/** 自动保存失败时 code 可能是笼统的 saveFailed，带有文件的就是位置被占用。 */
function explain({ code, message, details }: Failure): string {
  const files: string[] = details?.files ?? [];
  if (code === 'pathOccupied' || (code === 'saveFailed' && files.length))
    return [
      tr(
        'Your local changes could not be saved because these files are in the place of a deleted or renamed one and would be lost. Move them away or commit them, then try again:',
        '无法保存本地更改：以下文件占用了已删除或重命名的文件的位置，继续会丢失它们。请先移到别处或提交，然后重试：',
      ),
      ...files.slice(0, 10),
      ...(files.length > 10 ? [tr(`and ${files.length - 10} more`, `以及另外 ${files.length - 10} 个`)] : []),
    ].join('\n');
  if (code === 'headChanged') return tr('Repository has already been changed', '仓库已被更改');
  if (code === 'branchMoved') return tr('The new branch already has new commits, so it was not rolled back.', '新建的分支已有新的提交，没有回滚。');
  if (code === 'lossyText')
    return tr(
      'The file contains bytes that are not valid in its encoding. Nothing was written, to avoid damaging them.',
      '文件含有不符合其编码的字节，为避免损坏这些内容，没有写入。',
    );
  if (code === 'wouldOverwrite' && files.length)
    return [
      tr('Nothing was changed, because these files would be overwritten. Move, delete or commit them first:', '没有做任何修改，因为会覆盖以下文件。请先移走、删除或提交它们：'),
      ...files.slice(0, 10),
      ...(files.length > 10 ? [tr(`and ${files.length - 10} more`, `以及另外 ${files.length - 10} 个`)] : []),
    ].join('\n');
  if (code === 'queueDamaged')
    return tr(
      `The list of remaining commits is damaged and was moved aside, so nothing was done this time. Continuing again finishes only the current commit; apply the others again afterwards. The damaged list:\n${details?.path ?? ''}`,
      `剩余提交的记录已损坏并被移走，这次没有执行任何操作。再次继续只会完成当前提交，其余提交请之后重新选择。损坏的记录：\n${details?.path ?? ''}`,
    );
  if (code === 'recordNotCleared')
    return tr(
      `The operation is finished, but its record could not be removed and the operation may be repeated later. Delete this file manually:\n${details?.path ?? ''}`,
      `操作已完成，但它的记录文件无法删除，之后可能会重复执行。请手动删除该文件：\n${details?.path ?? ''}`,
    );
  if (code === 'dataUnreadable')
    return tr(
      `The data file cannot be read, so nothing was changed. Check its permissions and try again:\n${details?.path ?? ''}`,
      `无法读取数据文件，因此没有做任何修改。请检查该文件的权限后重试：\n${details?.path ?? ''}`,
    );
  return message.trim();
}

export const rootErrorMessage = (e: Pick<RootError, 'reason' | 'message' | 'files'>) => errorMessage({ code: e.reason, message: e.message, details: { files: e.files } });
