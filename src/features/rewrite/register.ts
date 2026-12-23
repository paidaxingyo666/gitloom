/** 历史改写：合并、变基、拣选、还原、重置与提交编辑。 */
import { registerActions } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { rpc } from '@/api/client';
import type { HistoryResult, RepoState, Root, UndoToken } from '@/api/contract';
import { pickRepo, reposIn } from '@/app/repoOps';
import { guardAction } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { provide } from '@/services';
import { notify, notifyError } from '@/state/notifications';
import { abortOperation } from './abort';
import { allRepos, opOfState } from './common';
import { commitChangesAction, dropCommits, fixup, reword, squashCommits, squashInto, undoCommit } from './edit';
import { finishGeneric } from './generic';
import { todoActions } from './InteractiveRebaseDialog';
import { finishMergeOf, mergeBranch, openMergeDialog } from './merge';
import { adoptPick, cherryPick, resumePick, revertCommits } from './pick';
import { adoptRebase, interactiveRebaseFrom, openRebaseDialog, rebaseOnto, resumeRebase } from './rebase';
import { resetHead, resetTo } from './reset';
import './rewrite.css';
import { watchRepos } from './watch';

const nothing = (en: string, zh: string) => notify({ type: 'error', title: tr(`Cannot ${en} rebase`, `无法${zh}变基`), content: tr('No rebase in progress', '没有进行中的变基') });

/** 以仓库此刻的真实状态决定继续什么，命令行造成的状态同样适用。 */
async function currentOp(root: Root) {
  return opOfState((await rpc('repo.info', { root })).state);
}

async function continueOperation(root: Root): Promise<void> {
  try {
    const op = await currentOp(root);
    if (op === 'rebase') await resumeRebase(root, 'continue');
    else if (op === 'cherry-pick' || op === 'revert') await resumePick(root, 'continue');
    else if (op === 'merge') await finishMergeOf(root);
    else nothing('continue', '继续');
  } catch (e) {
    notifyError(tr('Operation Failed', '操作失败'), e);
  }
}

async function skipOperation(root: Root): Promise<void> {
  try {
    const op = await currentOp(root);
    if (op === 'rebase') await resumeRebase(root, 'skip');
    else if (op === 'cherry-pick' || op === 'revert') await resumePick(root, 'skip');
    else nothing('continue', '继续');
  } catch (e) {
    notifyError(tr('Operation Failed', '操作失败'), e);
  }
}

/** 其他功能得到的历史操作结果统一在这里收尾；返回是否最终成功。 */
async function handleHistoryResult(operation: string, root: Root, r: HistoryResult, undo?: UndoToken): Promise<boolean> {
  const op = r.kind === 'conflicts' || r.kind === 'stoppedForEdit' ? await currentOp(root).catch(() => null) : null;
  if (op === 'cherry-pick' || op === 'revert') return adoptPick(root, op, r);
  if (op === 'merge') return finishMergeOf(root);
  if (op === 'rebase' || /rebase/i.test(operation)) return adoptRebase(root, { ...r, undo });
  return finishGeneric(operation, root, r, undo);
}

provide({
  openMergeDialog, mergeBranch, openRebaseDialog, rebaseOnto, abortOperation, skipOperation, cherryPick, revertCommits, resetTo, undoCommit, reword, fixup, squashInto, squashCommits, dropCommits, commitChangesAction, handleHistoryResult,
  interactiveRebaseFrom,
  continueRebase: continueOperation,
});

const idle = (s: RepoState) => s === 'normal' || s === 'detached';
const inState = (s: RepoState) => () => reposIn(s).length > 0;
const action = (a: Omit<Action, 'text' | 'run'> & { en: string; zh: string; run: () => unknown }): Action => ({ ...a, text: () => tr(a.en, a.zh), run: guardAction(a.run) });

// 覆盖外壳的缺省登记：可见与可用条件依赖改写流程自身的规则。
registerActions(
  action({ id: 'git.merge', en: 'Merge…', zh: '合并…', icon: 'merge', isVisible: () => !inState('merging')(), isEnabled: () => allRepos().some((r) => idle(r.state) && !r.fresh), run: () => openMergeDialog() }),
  action({ id: 'git.rebase', en: 'Rebase…', zh: '变基…', isVisible: () => !inState('rebasing')(), isEnabled: () => allRepos().some((r) => idle(r.state) && !r.fresh), run: () => openRebaseDialog() }),
  action({ id: 'git.resetHead', en: 'Reset HEAD…', zh: '重置 HEAD…', icon: 'reset', isEnabled: () => allRepos().some((r) => !!r.head), run: resetHead }),
  // 仍有未解决冲突时不提供“继续”。
  action({
    id: 'git.continueCherryPick', en: 'Continue Cherry-Pick', zh: '继续拣选', icon: 'resolveContinue',
    isVisible: () => reposIn('cherryPicking').some((r) => !r.conflictCount),
    run: async () => {
      const root = await pickRepo(reposIn('cherryPicking').filter((r) => !r.conflictCount));
      if (root) await continueOperation(root);
    },
  }),
  ...todoActions(() => null),
);

watchRepos();
