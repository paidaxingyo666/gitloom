/** 更新结果的状态归并与文案。纯函数，便于测试。 */
import type { LogFilter, UpdateResult } from '@/api/contract';
import { plural, tr } from '@/i18n';

export type UpdateStatus = 'nothing' | 'success' | 'resolved' | 'incomplete' | 'canceled' | 'error' | 'notReady';

export const emptyResult = (): UpdateResult => ({ updated: [], upToDate: [], skipped: [], conflicts: [], errors: [], restoreConflicts: [] });

/** 多仓库取最坏的一种。resolved 表示更新中出现过冲突但已全部解决。 */
export function statusOf(r: UpdateResult, resolved = false): UpdateStatus {
  if (r.skipped.some((s) => s.reason === 'operationInProgress')) return 'notReady';
  if (r.errors.length) return r.errors.every((e) => e.reason === 'canceled') ? 'canceled' : 'error';
  if (r.conflicts.length) return 'incomplete';
  if (resolved) return 'resolved';
  if (r.updated.length) return 'success';
  return 'nothing';
}

export function totals(r: UpdateResult): { files: number; commits: number } {
  return r.updated.reduce((t, u) => ({ files: t.files + u.files, commits: t.commits + u.commits }), { files: 0, commits: 0 });
}

export function updatedText(files: number, commits: number): string {
  return tr(`${files} ${plural(files, 'file', 'files')} updated in ${commits} ${plural(commits, 'commit', 'commits')}`, `${commits} 个提交更新了 ${files} 个文件`);
}

const reasonText = (reason: UpdateResult['skipped'][number]['reason']) =>
  reason === 'detached' ? tr('detached HEAD', '游离的 HEAD') : reason === 'branchChanged' ? tr('branch was switched during the update', '更新期间切换了分支') : tr('no tracked branch', '没有跟踪分支');

export function skippedText(r: UpdateResult, name: (root: string) => string): string {
  const list = r.skipped.filter((s) => s.reason !== 'operationInProgress');
  if (!list.length) return '';
  if (list.length === 1) return tr(`${name(list[0].root)} was skipped (${reasonText(list[0].reason)})`, `已跳过 ${name(list[0].root)}（${reasonText(list[0].reason)}）`);
  const groups = new Map<string, string[]>();
  for (const s of list) groups.set(reasonText(s.reason), [...(groups.get(reasonText(s.reason)) ?? []), name(s.root)]);
  const lines = [...groups].map(([reason, names]) => tr(`${names.join(', ')} (${reason})`, `${names.join('、')}（${reason}）`));
  return [tr(`Skipped ${list.length} repositories:`, `已跳过 ${list.length} 个仓库：`), ...lines].join('\n');
}

export const matchingText = (n: number | null): string =>
  n === null ? '' : n === 0 ? tr('No commits matching filters', '没有符合过滤条件的提交') : tr(`${n} ${plural(n, 'commit', 'commits')} matching filters`, `${n} 个提交符合过滤条件`);

/** Update Info 标签的过滤条件：只含本次收到的提交。更新前为空仓库时取整个历史。 */
export function updateInfoFilter(updated: UpdateResult['updated'], paths: LogFilter['paths'] = []): LogFilter {
  return { ...(paths.length ? { paths } : null), branches: updated.map((u) => (u.from ? `${u.from}..${u.to}` : u.to)), roots: updated.map((u) => u.root) };
}
