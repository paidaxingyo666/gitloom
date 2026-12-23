/** “Get”：用某修订的内容覆盖工作区文件。 */
import { rpc, toRpcError } from '@/api/client';
import type { FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { useChanges } from '@/state/changes';
import { notify, notifyError } from '@/state/notifications';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { openDocument, documentText } from './fileDocument';
import { fileName, shortHash } from './format';
import { vcsState } from './target';

const running = new Set<string>();

/** revPath 为该修订中的路径，可能与现在的路径不同。 */
export async function getRevision(file: FileId, rev: string, revPath: string): Promise<boolean> {
  const key = `${file.root}\u0000${file.path}`;
  if (running.has(key)) return false;
  running.add(key);
  const title = tr('Get Revision Content', '获取修订内容');
  try {
    // 未保存的编辑先落盘，否则确认之后会被自动保存再次覆盖。
    const unsaved = documentText(file) !== null;
    if (unsaved && !(await openDocument(file).save(true))) return false;
    const confirmLoss = () =>
      confirm({
        title: tr('Files Have Been Modified', '文件已被修改'),
        message: tr(`“${file.path}” has local changes. Getting the revision will overwrite them.`, `“${file.path}” 有本地更改，获取该修订会覆盖这些更改。`),
        okText: tr('Overwrite Modified File(s)', '覆盖已修改的文件'),
        type: 'warning',
        danger: true,
      });
    // 本地已经删除的文件没有内容会被覆盖；更改状态还没载入时无从判断，一律确认。
    const agreed = unsaved || !useChanges.getState().snapshot || !['clean', 'deleted'].includes(vcsState(file));
    if (agreed && !(await confirmLoss())) return false;
    const get = (overwrite: boolean) =>
      runTask(tr('Getting revision…', '正在获取修订…'), () => rpc('history.get', { root: file.root, rev, path: revPath, localPath: file.path, overwrite }), { cancellable: false });
    try {
      await get(agreed);
    } catch (e) {
      if (toRpcError(e).code !== 'wouldOverwrite') throw e;
      if (!(await confirmLoss())) return false;
      await get(true);
    }
    notify({ content: tr(`Got ${fileName(revPath)} from revision ${shortHash(rev)}`, `已从修订 ${shortHash(rev)} 获取 ${fileName(revPath)}`) });
    return true;
  } catch (e) {
    if (toRpcError(e).code === 'fileExists')
      notify({ type: 'error', title, content: tr(`“${revPath}”, the path of the file in this revision, is already used by another file. Move or delete that file first.`, `该修订中的路径 “${revPath}” 已被另一个文件占用，请先移走或删除那个文件。`) });
    else notifyError(title, e);
    return false;
  } finally {
    running.delete(key);
  }
}
