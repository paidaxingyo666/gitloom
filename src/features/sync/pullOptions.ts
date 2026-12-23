/** Pull 对话框的参数与互斥关系，顺序即菜单顺序。 */
import { tr } from '@/i18n';
import type { CmdOption } from '../rewrite/options';

export type PullOption = '--rebase' | '--ff-only' | '--no-ff' | '--squash' | '--no-commit' | '--no-verify';

export const PULL_OPTIONS: readonly CmdOption<PullOption>[] = [
  { id: '--rebase', flag: '--rebase', text: () => tr('Rebase the current branch on top of incoming changes', '将当前分支变基到传入更改之上'), excludes: ['--ff-only', '--no-ff', '--squash', '--no-commit'] },
  { id: '--ff-only', flag: '--ff-only', text: () => tr('Merge only if it can be fast-forwarded', '仅在可以快进时合并'), excludes: ['--no-ff', '--squash', '--rebase'] },
  { id: '--no-ff', flag: '--no-ff', text: () => tr('Create a merge commit even if it can be fast-forwarded', '即使可以快进也创建合并提交'), excludes: ['--ff-only', '--squash', '--rebase'] },
  { id: '--squash', flag: '--squash', text: () => tr('Create a single commit for all pulled changes', '为所有拉取的更改创建单个提交'), excludes: ['--no-ff', '--ff-only', '--rebase'] },
  { id: '--no-commit', flag: '--no-commit', text: () => tr('Merge, but do not commit the result', '合并，但不提交结果'), excludes: ['--rebase'] },
  { id: '--no-verify', flag: '--no-verify', text: () => tr('Bypass the pre-merge and commit message hooks', '跳过 pre-merge 与提交消息钩子') },
];

/** 合并时跳过钩子需要 git 2.24。 */
export function supportsNoVerify(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 24);
}
