/** 新建、重命名分支时的名称校验（纯函数），次序即优先级。 */
import type { RepoInfo } from '@/api/contract';
import { tr } from '@/i18n';
import { cleanBranchName, directoriesOf, windowsNameWarning } from './names';

export type NameOperation = 'create' | 'checkout' | 'rename';

export interface NameInput {
  text: string;
  repos: Pick<RepoInfo, 'root' | 'localBranches' | 'remoteBranches'>[];
  operation: NameOperation;
  overwrite: boolean;
  /** 对话框提供“覆盖现有分支”选项。 */
  canOverwrite: boolean;
  /** 只在部分仓库重名时允许继续。 */
  allowPartial: boolean;
  /** 点确定时才检查为空与 HEAD。 */
  onApply: boolean;
  /** 重命名前的名称，不与自己冲突。 */
  oldName?: string;
  /** 文件系统不区分大小写时按忽略大小写判断重名。 */
  ignoreCase: boolean;
}

export interface NameIssue {
  level: 'error' | 'warning';
  /** 逐行显示。 */
  lines: string[];
}

const error = (...lines: string[]): NameIssue => ({ level: 'error', lines });

export function validateBranchName(i: NameInput): NameIssue | null {
  const name = cleanBranchName(i.text);
  const fold = (s: string) => (i.ignoreCase ? s.toLowerCase() : s);
  const n = fold(name);
  if (!name) return i.onApply ? error(tr('Specify name for the new branch', '指定新分支的名称')) : null;
  if (name.toUpperCase() === 'HEAD') return i.onApply ? error(tr('HEAD is a reserved keyword', 'HEAD 是保留关键字')) : null;
  if (i.repos.some((r) => r.remoteBranches.some((b) => fold(b.name) === n)))
    return error(tr(`Branch name ${name} conflicts with remote branch with the same name`, `分支名称 ${name} 与同名远程分支冲突`));

  const locals = i.repos.map((r) => r.localBranches.map((b) => b.name).filter((b) => b !== i.oldName));
  if (locals.some((l) => [...directoriesOf(l)].some((d) => fold(d) === n)))
    return error(tr(`Branch name ${name} conflicts with local branch directory with the same name`, `分支名称 ${name} 与同名本地分支目录冲突`));
  const prefixes = new Set([...directoriesOf([name])].map(fold));
  const parent = locals.flat().find((b) => prefixes.has(fold(b)));
  if (parent) return error(tr(`Branch name ${name} conflicts with existing branch ${parent}`, `分支名称 ${name} 与现有分支 ${parent} 冲突`));

  const existing = locals.filter((l) => l.some((b) => fold(b) === n)).length;
  if (!existing || (i.overwrite && i.canOverwrite)) {
    const warning = windowsNameWarning(name);
    return warning ? { level: 'warning', lines: [warning] } : null;
  }
  const exists = tr(`Branch name ${name} already exists`, `分支名称 ${name} 已存在`);
  if (existing < i.repos.length && i.allowPartial)
    return {
      level: 'warning',
      lines: [
        `${exists}${tr('.', '。')}`,
        i.operation === 'checkout'
          ? tr('Checkout existing branches, and create new branches in other repositories', '签出现有分支，并在其他仓库中创建新分支')
          : tr('Create new branches in other repositories', '在其他仓库中创建新分支'),
      ],
    };
  return i.canOverwrite ? error(`${exists}${tr('.', '。')}`, tr('Change the name or overwrite existing branch', '更改名称或覆盖现有分支')) : error(exists);
}
