/** Merge / Rebase 对话框的命令行选项与互斥关系。 */
import { tr } from '@/i18n';

export interface CmdOption<T extends string> {
  id: T;
  /** 命令行写法；缺省表示不对应参数（Switch branch）。 */
  flag?: string;
  text: () => string;
  excludes?: readonly T[];
  separatorAbove?: boolean;
}

export type MergeOption = '--no-ff' | '--ff-only' | '--squash' | '-m' | '--no-commit' | '--no-verify' | '--allow-unrelated-histories';

export const MERGE_OPTIONS: readonly CmdOption<MergeOption>[] = [
  { id: '--no-ff', flag: '--no-ff', text: () => tr('Create a merge commit even if it can be fast-forwarded', '即使可以快进也创建合并提交'), excludes: ['--ff-only', '--squash'] },
  { id: '--ff-only', flag: '--ff-only', text: () => tr('Merge only if it can be fast-forwarded', '仅在可以快进时合并'), excludes: ['--no-ff', '--squash', '-m'] },
  { id: '--squash', flag: '--squash', text: () => tr('Create a single commit for all merged changes', '为所有合并的更改创建单个提交'), excludes: ['--no-ff', '--ff-only', '-m'] },
  { id: '-m', flag: '-m', text: () => tr('Specify a message for the merge commit', '指定合并提交的消息'), excludes: ['--ff-only', '--squash', '--no-commit'] },
  { id: '--no-commit', flag: '--no-commit', text: () => tr('Do not commit the merge result', '不提交合并结果'), excludes: ['-m'] },
  { id: '--no-verify', flag: '--no-verify', text: () => tr('Bypass the pre-merge and commit message hooks', '跳过 pre-merge 与提交消息钩子') },
  { id: '--allow-unrelated-histories', flag: '--allow-unrelated-histories', text: () => tr('Allow merging histories that do not share a common ancestor.', '允许合并没有共同祖先的历史') },
];

export type RebaseOption = 'branch' | '--onto' | '--rebase-merges' | '--keep-empty' | '--root' | '--interactive' | '--update-refs' | '--autosquash';

export const REBASE_OPTIONS: readonly CmdOption<RebaseOption>[] = [
  { id: 'branch', text: () => tr('Select another branch to rebase', '选择另一个分支进行变基') },
  { id: '--onto', flag: '--onto', text: () => tr('Specify a new base for the rebased commits', '为变基的提交指定新基底') },
  { id: '--rebase-merges', flag: '--rebase-merges', text: () => tr('Recreate commits topology', '重建提交拓扑') },
  { id: '--keep-empty', flag: '--keep-empty', text: () => tr('Do not remove empty commits during rebase', '变基时不移除空提交') },
  { id: '--root', flag: '--root', text: () => tr('Rebase all commits in the branch', '变基分支中的所有提交') },
  { id: '--interactive', flag: '--interactive', text: () => tr('Edit commits before rebasing', '变基前编辑提交'), separatorAbove: true },
  { id: '--update-refs', flag: '--update-refs', text: () => tr('Auto-update branches pointing to rebased commits', '自动更新指向被变基提交的分支') },
  { id: '--autosquash', flag: '--autosquash', text: () => tr('Auto-squash commits marked for fixup or squash', '自动压缩标记为 fixup 或 squash 的提交') },
];

/** 以标签形式显示、会被记住的参数；--onto 与 Switch branch 有自己的输入框。 */
export const REBASE_CHIPS = REBASE_OPTIONS.filter((o) => o.id !== 'branch' && o.id !== '--onto');

export function isExcluded<T extends string>(o: CmdOption<T>, selected: ReadonlySet<T>): boolean {
  return !selected.has(o.id) && !!o.excludes?.some((x) => selected.has(x));
}

export function toggled<T extends string>(selected: ReadonlySet<T>, id: T): Set<T> {
  const next = new Set(selected);
  if (!next.delete(id)) next.add(id);
  return next;
}

/** 从持久化值恢复，丢弃未知与互相冲突的项。 */
export function restoreOptions<T extends string>(all: readonly CmdOption<T>[], saved: unknown): Set<T> {
  const out = new Set<T>();
  if (Array.isArray(saved)) for (const o of all) if (saved.includes(o.id) && !isExcluded(o, out)) out.add(o.id);
  return out;
}
