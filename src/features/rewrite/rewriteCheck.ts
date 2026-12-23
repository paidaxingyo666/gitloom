/** 改写历史前的检查：不允许时说明原因，涉及根提交时先确认。 */
import { rpc } from '@/api/client';
import type { Hash, LogCommit, RewriteActionKind, RewriteCheck, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { confirm, messageBox } from '@/ui';
import { opOfState, OP_ZH, short } from './common';

const NAMES: Record<RewriteActionKind, [string, string]> = {
  reword: ['reword', '改写'],
  squash: ['squash', '压缩'],
  drop: ['drop', '丢弃'],
  splitChanges: ['change commits', '更改提交'],
  undoCommit: ['undo commit', '撤销提交'],
  interactive: ['rebase', '变基'],
};

/** blocked 对应的说明文字。 */
export function blockedText(root: Root, c: RewriteCheck, action: RewriteActionKind, merge?: LogCommit): string {
  switch (c.blocked) {
    case 'operationInProgress': {
      const op = opOfState(getRepo(root)?.state);
      const [en, zh] = NAMES[action];
      return op ? tr(`Cannot ${en} during ${op}`, `${OP_ZH[op]}过程中无法${zh}`) : tr(`Cannot ${en}`, `无法${zh}`);
    }
    case 'notInCurrentBranch':
      return tr('The commit is not in the current branch', '该提交不在当前分支中');
    case 'mergeCommitInRange':
      return merge
        ? tr(`Commit ${short(merge.hash)} has ${merge.parents.length} parents`, `提交 ${short(merge.hash)} 有 ${merge.parents.length} 个父提交`)
        : tr('There are merge commits among the commits to be rewritten', '要改写的提交中包含合并提交');
    case 'initialCommit':
      return tr('The initial commit cannot be changed this way', '不能对初始提交执行此操作');
    case 'pushedToProtected':
      return tr(`The commit is already pushed to protected branch '${c.protectedBranch ?? ''}'`, `该提交已推送到受保护分支“${c.protectedBranch ?? ''}”`);
    case 'detachedHead':
      return tr('The repository is in the detached HEAD state', '仓库处于游离 HEAD 状态');
    case 'localChanges':
      return tr('There are uncommitted changes', '存在未提交的更改');
    default:
      return '';
  }
}

export const showFailure = (title: string, message: string) => messageBox({ title, message, type: 'error' });

export async function checkEditable(root: Root, commits: readonly (Hash | LogCommit)[], action: RewriteActionKind, failureTitle: string): Promise<boolean> {
  let c: RewriteCheck;
  try {
    c = await rpc('rewrite.check', { root, commits: commits.map((x) => (typeof x === 'string' ? x : x.hash)), action });
  } catch (e) {
    notifyError(failureTitle, e);
    return false;
  }
  if (c.blocked) {
    const merge = commits.find((x): x is LogCommit => typeof x !== 'string' && x.parents.length > 1);
    await showFailure(failureTitle, blockedText(root, c, action, merge));
    return false;
  }
  if (!c.initialCommit) return true;
  return !!(await confirm({
    title: tr('Editing Initial Commit', '编辑初始提交'),
    message: tr('Are you sure you want to edit the initial commit?', '确定要编辑初始提交吗？'),
    okText: tr('Continue', '继续'),
    type: 'warning',
  }));
}
