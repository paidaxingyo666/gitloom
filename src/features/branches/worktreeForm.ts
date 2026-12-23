/** 新建工作树表单的默认值与校验（纯函数）。 */
import type { RepoInfo } from '@/api/contract';
import { tr } from '@/i18n';
import { cleanBranchName } from './names';

export interface WorktreeForm {
  kind: 'local' | 'remote' | null;
  branch: string;
  withNewBranch: boolean;
  newBranch: string;
  project: string;
  location: string;
}

export type WorktreeField = 'branch' | 'newBranch' | 'project' | 'location';
export type WorktreeIssues = Partial<Record<WorktreeField, { level: 'error' | 'warning'; text: string }>>;

export const defaultProjectName = (mainDir: string, branch: string) => (branch ? `${mainDir}-${branch.slice(branch.lastIndexOf('/') + 1)}` : mainDir);

type Repo = Pick<RepoInfo, 'localBranches' | 'remoteBranches' | 'worktrees'>;

/** 分支已被哪个工作树签出。 */
export const checkedOutIn = (repo: Repo, branch: string) => repo.worktrees.find((w) => w.branch === branch);

export function validateWorktree(f: WorktreeForm, repo: Repo): WorktreeIssues {
  const out: WorktreeIssues = {};
  const error = (field: WorktreeField, text: string) => (out[field] ??= { level: 'error', text });
  const exists = (n: string) => repo.localBranches.some((b) => b.name === n);
  if (!f.kind || !f.branch) error('branch', tr('Select a branch to create the worktree', '选择用于创建工作树的分支'));
  else if (!f.withNewBranch) {
    if (f.kind === 'local' && checkedOutIn(repo, f.branch)) out.branch = { level: 'warning', text: tr('Selected branch is checked out, so a new branch is required', '所选分支已签出，因此需要新建分支') };
    const short = f.kind === 'remote' ? repo.remoteBranches.find((b) => b.name === f.branch)?.shortName : undefined;
    if (short && exists(short)) error('branch', tr(`Local branch ${short} already exists, provide explicit name for the branch in the worktree`, `本地分支 ${short} 已存在，请为工作树中的分支指定名称`));
  }
  if (f.withNewBranch) {
    const n = cleanBranchName(f.newBranch);
    if (!n) error('newBranch', tr('Provide a name for the new branch', '请提供新分支的名称'));
    else if (exists(n)) error('newBranch', tr(`Local branch ${n} already exists`, `本地分支 ${n} 已存在`));
  }
  if (!f.project.trim()) error('project', tr('Provide a name for the worktree', '请提供工作树的名称'));
  else if (/[\\/]/.test(f.project) || f.project === '.' || f.project === '..') error('project', tr('The name must not contain path separators', '名称不能包含路径分隔符'));
  if (!f.location.trim()) error('location', tr('Provide a location for the worktree', '请提供工作树的位置'));
  return out;
}
