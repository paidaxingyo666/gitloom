/** 补丁与取消搁置的冲突：逐个打开三方合并，结果直接写入工作区。 */
import { rpc } from '@/api/client';
import type { ContentPayload, FileId, PatchConflict } from '@/api/contract';
import { tr } from '@/i18n';
import { reloadChanges } from '@/state/changes';
import { openDialog } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { confirm } from '@/ui';
import { synthesizeBase } from './base';
import { nativePath } from './conflict';
import { MergeDialog } from './MergeDialog';
import { saveMerged } from './save';

interface Written {
  file: FileId;
  was: ContentPayload;
  hash: string;
}

const load = (file: FileId) => rpc('content.load', { ref: { kind: 'worktree', ...file } });

const save = (file: FileId, text: string, was: ContentPayload, format: Pick<ContentPayload, 'encoding' | 'bom'>) =>
  rpc('content.save', { file, text, encoding: format.encoding || 'UTF-8', bom: format.bom, eol: was.exists && was.eol !== 'none' ? was.eol : 'lf', expectedHash: was.exists ? was.hash : null });

const undo = ({ file, was, hash }: Written) =>
  was.exists ? save(file, was.text, { ...was, hash }, was) : rpc('changes.deleteFiles', { files: [file] });

export async function mergePatchConflicts(conflicts: readonly PatchConflict[], titles: { left: string; right: string }, onResolved?: (c: PatchConflict, hash: string) => void): Promise<'resolved' | 'skipped' | 'rollback'> {
  /** 本轮已写入的文件，中止时恢复。 */
  const written: Written[] = [];
  let result: 'resolved' | 'skipped' | 'rollback' = 'resolved';
  for (const c of conflicts) {
    const file: FileId = { root: c.root, path: c.path };
    const path = nativePath(c.path);
    let was: ContentPayload;
    try {
      was = await load(file);
    } catch (e) {
      notifyError(tr(`Cannot merge ${path}`, `无法合并 ${path}`), e);
      result = 'skipped';
      continue;
    }
    const write = async (text: string) => {
      const r = await saveMerged({ encoding: was.encoding, bom: was.bom }, async (format, overwrite) => {
        // 覆盖前重新读取，撤回时才能还原成覆盖之前的内容。
        if (overwrite) was = await load(file);
        return save(file, text, was, format);
      });
      if (!r) return false;
      written.push({ file, was, hash: r.hash });
      return true;
    };
    let decision: 'rollback' | 'skipped' = 'skipped';
    const closed = await openDialog(MergeDialog, {
      title: tr(`Patch Conflict for ${path}`, `${path} 的补丁冲突`),
      fileName: c.path,
      titles: { left: titles.left, center: tr('Merge result', '合并结果'), right: titles.right },
      content: { kind: 'text', left: c.local, base: c.base ?? (await synthesizeBase(c.local, c.patched)), right: c.patched },
      onApply: write,
      onAccept: (side) => write(side === 'left' ? c.local : c.patched),
      abortText: tr('Abort…', '中止…'),
      onAbort: async () => {
        const answer = await confirm({
          title: tr('Abort Patch', '中止补丁'),
          message: tr('Abort and Rollback applying patch or Skip this file?', '中止并回滚补丁应用，还是跳过此文件？'),
          okText: tr('Abort and Rollback', '中止并回滚'),
          extra: [{ id: 'skip', text: tr('Skip', '跳过') }],
          cancelText: tr('Continue Resolve', '继续解决'),
          type: 'warning',
        });
        if (!answer) return false;
        decision = answer === 'skip' ? 'skipped' : 'rollback';
        return true;
      },
    });
    if (closed === 'applied') {
      onResolved?.(c, written[written.length - 1]?.hash ?? '');
      continue;
    }
    result = decision;
    if (result === 'skipped') continue;
    for (const w of written.reverse()) await undo(w).catch((e) => notifyError(tr(`Cannot roll back ${w.file.path}`, `无法回滚 ${w.file.path}`), e));
    break;
  }
  void reloadChanges();
  return result;
}
