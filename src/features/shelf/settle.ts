/** 应用补丁与取消搁置共用的收尾：冲突合并、部分失败与整体撤回（PatchApplier）。 */
import { rpc, toRpcError } from '@/api/client';
import type { FileId, PatchConflict, RootError } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey } from '@/state/changes';
import { notify } from '@/state/notifications';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { reasonText } from './logic';

export interface Outcome {
  applied: number;
  errors: RootError[];
  conflicts: PatchConflict[];
  snapshot?: string;
}

export interface Settled {
  /** 用户撤回了全部改动。 */
  aborted: boolean;
  /** 没有应用成功的文件（出错或在合并时跳过）。 */
  left: ReadonlySet<string>;
  /** 实际改动的文件数，含合并后写入的。 */
  touched: number;
}

export function errorLines(errors: readonly RootError[]): string {
  return errors
    .slice(0, 10)
    .map((e) => (e.files?.length ? `${e.files.slice(0, 5).join(', ')}${e.files.length > 5 ? '…' : ''}: ${reasonText(e.reason, e.message)}` : reasonText(e.reason, e.message)))
    .concat(errors.length > 10 ? [tr(`and ${errors.length - 10} more`, `以及另外 ${errors.length - 10} 项`)] : [])
    .join('\n');
}

const TOO_LARGE = () => tr('The files are too large to be rolled back automatically. The changes that have been applied were kept.', '文件过大，无法自动回滚。已应用的更改予以保留。');

export type Written = FileId & { hash: string };

function rolledBack(skipped: FileId[]) {
  notify({
    type: 'warning',
    title: tr('Apply patch aborted', '已中止应用补丁'),
    content: skipped.length ? skippedText(skipped) : tr("All files changed during 'Apply Patch' action were rolled back", '“应用补丁”期间更改的所有文件均已回滚'),
  });
}

const listFiles = (files: readonly FileId[]) => files.slice(0, 10).map((f) => f.path).join('\n') + (files.length > 10 ? '\n…' : '');
export const skippedText = (skipped: readonly FileId[]) =>
  `${tr('Changes were rolled back except for the files that have been modified since then:', '更改已回滚，但以下文件之后又被修改过，予以保留：')}\n${listFiles(skipped)}`;

/**
 * 撤回已写入的改动，失败时可用同一快照重试，全部撤回后调用 done。
 * 返回 false 表示没有快照、什么都没有撤回。用户放弃重试时其余文件多半已经撤回，仍返回 true，调用方不能再当作已应用。
 */
export async function rollback(project: string, snapshot: string | undefined, written: Written[], done: (skipped: FileId[]) => void): Promise<boolean> {
  if (!snapshot) return void notify({ type: 'warning', title: tr('Rollback failed', '回滚失败'), content: TOO_LARGE() }), false;
  /** 历次尝试中因之后又被修改而保留的文件。 */
  const skipped: FileId[] = [];
  for (;;) {
    try {
      const r = await runTask(tr('Rollback applied changes…', '正在回滚已应用的更改…'), () => rpc('patch.rollback', { project, snapshot, written }), { cancellable: false });
      skipped.push(...r.skipped);
      done(skipped);
      return true;
    } catch (e) {
      const { message, details } = toRpcError(e);
      const files: FileId[] = details?.files ?? [];
      skipped.push(...(details?.skipped ?? []));
      // 多为文件被其他程序占用，关闭后重试即可；快照只留一份，错过就没有机会了。
      const again = await confirm({
        title: tr('Rollback failed', '回滚失败'),
        message: [message, files.length ? `${tr('Not rolled back:', '未能回滚：')}\n${listFiles(files)}` : ''].filter(Boolean).join('\n\n'),
        okText: tr('Retry', '重试'),
        type: 'error',
      });
      if (!again) return true;
    }
  }
}

async function merge(conflicts: PatchConflict[], left: Set<string>, written: Written[]): Promise<'resolved' | 'skipped' | 'rollback'> {
  if (!conflicts.length) return 'resolved';
  if (hasService('resolvePatchConflicts'))
    return services.resolvePatchConflicts(conflicts, { left: tr('Local version', '本地版本'), right: tr('Patched version', '补丁版本') }, (c, hash) => {
      left.delete(fileKey(c));
      written.push({ root: c.root, path: c.path, hash });
    });
  notify({ type: 'error', title: tr('Patch Conflict', '补丁冲突'), content: conflicts.map((c) => c.path).join('\n') });
  return 'skipped';
}

/** indexNote：有文件没能更新暂存区时的补充说明。 */
export async function settle(project: string, r: Outcome, title: string, indexNote?: string): Promise<Settled> {
  // 内容已写入，仅归属或暂存区未更新的不算失败。
  const failed = r.errors.filter((e) => e.reason !== 'changelist' && e.reason !== 'index');
  const soft = r.errors.filter((e) => !failed.includes(e));
  const left = new Set(r.conflicts.map(fileKey));
  const written: Written[] = [];
  const aborted = { aborted: true, left, touched: 0 };
  if ((await merge(r.conflicts, left, written)) === 'rollback' && (await rollback(project, r.snapshot, written, rolledBack))) return aborted;

  const touched = r.applied + r.conflicts.length - left.size;
  if (failed.length) {
    const files = failed.flatMap((e) => (e.files ?? []).map((path): FileId => ({ root: e.root, path })));
    const head = `${files.length === 1 ? tr('Failed to apply patch to file:', '无法将补丁应用到文件：') : tr('Failed to apply patch to files:', '无法将补丁应用到文件：')}\n${errorLines(failed)}`;
    if (touched && r.snapshot) {
      const back = await confirm({
        title: tr('Patch Applying Partly Failed', '补丁应用部分失败'),
        message: `${head}\n\n${tr('Other changes from the patch have been applied successfully, would you like to rollback them?', '补丁中的其他更改已成功应用，是否要回滚这些更改？')}`,
        okText: tr('Rollback', '回滚'),
        type: 'error',
      });
      if (back && (await rollback(project, r.snapshot, written, rolledBack))) return aborted;
    } else notify({ type: 'error', title, content: head });
    for (const f of files) left.add(fileKey(f));
  }
  if (soft.length) {
    const note = soft.some((e) => e.reason === 'index') && indexNote;
    notify({ type: 'warning', title, content: errorLines(soft) + (note ? `\n${note}` : '') });
  }
  return { aborted: false, left, touched };
}

/** 全部成功时的提示；有失败或跳过的文件时不报告成功。 */
export function reportApplied({ aborted, left, touched }: Settled, skipped = false) {
  if (aborted || left.size) return;
  notify({
    key: 'shelf.applied',
    content: !touched
      ? tr('All changes in the specified patch are already contained in the code', '指定补丁中的所有更改都已包含在代码中')
      : skipped
        ? tr('Some of the changes in the specified patch were skipped because they are already contained in the code', '指定补丁中的部分更改已包含在代码中，因此被跳过')
        : tr('Patch successfully applied', '补丁已成功应用'),
  });
}
