/** 中止合并、变基、拣选、还原。 */
import { rpc, toRpcError } from '@/api/client';
import type { MultiRootResult, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { notify, notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { problemOf } from '../branches/execute';
import { clearOp, exclusive, inRepo, OP_ZH, opOfState, reportRestore, repoName, stateOf } from './common';
import type { Op } from './common';
import { forgetPick } from './pickQueue';
import { forgetRebase, rebaseLabel } from './rebaseGroup';
import type { RebaseGroup } from './rebaseGroup';

const COMMAND = { merge: 'merge.abort', rebase: 'rebase.abort', 'cherry-pick': 'pick.abort', revert: 'pick.abort' } as const;
const DIALOG: Record<Op, string> = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };

export async function abortOperation(root: Root): Promise<void> {
  let op: Op | null;
  try {
    op = opOfState(await stateOf(root));
  } catch (e) {
    notifyError(tr('Operation Failed', '操作失败'), e);
    return;
  }
  if (!op) {
    clearOp(root);
    const was = opOfState(getRepo(root)?.state) ?? 'rebase';
    notify({ type: 'error', title: tr(`Cannot abort ${was}`, `无法中止${OP_ZH[was]}`), content: tr(`No ${was} in progress`, `没有进行中的${OP_ZH[was]}`) });
    return;
  }
  const zh = OP_ZH[op];
  const done = op === 'rebase' ? (rebaseLabel(root)?.group?.done ?? []) : [];
  if (done.length) {
    const others = done.map((d) => repoName(d.root)).join(', ');
    const choice = await confirm({
      title: tr('Abort Rebase', '中止变基'),
      message: tr(`Abort rebase in ${repoName(root)} only or also rollback rebase in ${others}?`, `只中止 ${repoName(root)} 中的变基，还是同时回滚 ${others} 中的变基？`),
      okText: tr('Abort and Rollback', '中止并回滚'),
      extra: tr('Abort Only', '仅中止'),
    });
    if (choice && (await abortNow(root, op)) && choice === 'ok') await rollback(done, root);
    return;
  }
  const ok = await confirm({
    title: tr(`Abort ${DIALOG[op]}`, `中止${zh}`),
    message: op === 'rebase' ? tr(`Abort rebase in ${repoName(root)}?`, `中止 ${repoName(root)} 中的变基？`) : tr(`Abort ${op}${inRepo(root)}?`, `中止${zh}${inRepo(root)}？`),
    okText: tr('Abort', '中止'),
  });
  if (!ok) return;
  await abortNow(root, op);
}

/** 不再确认直接中止；返回是否成功。 */
export async function abortNow(root: Root, op: Op): Promise<boolean> {
  const zh = OP_ZH[op];
  const name = DIALOG[op];
  const done = () => {
    clearOp(root);
    notify({ title: tr(op === 'rebase' ? 'Abort rebase succeeded' : `${name} abort succeeded`, `已中止${zh}`) + inRepo(root) });
  };
  forgetPick(root);
  if (op === 'rebase') forgetRebase(root);
  try {
    const r = await exclusive([root], () => runTask(tr(`Aborting ${op} process…`, `正在中止${zh}…`), (taskId) => rpc(COMMAND[op], { root, taskId }), { cancellable: false }));
    if (r === undefined) return false;
    done();
    return true;
  } catch (e) {
    const err = toRpcError(e);
    // 中止本身已成功，只是之前保存的本地改动没能放回。
    if (err.code === 'restoreConflicts') {
      done();
      await reportRestore(op, zh, err.details?.restoreConflicts);
      return true;
    }
    notifyError(tr(op === 'rebase' ? 'Abort rebase failed' : `${name} abort failed`, `中止${zh}失败`) + inRepo(root), e);
    return false;
  }
}

/** 后面的仓库没能开始变基：询问是否撤回已经完成的。 */
export async function rollbackRebase(root: Root, done: RebaseGroup['done']): Promise<void> {
  const ok = await confirm({
    title: tr('Abort Rebase', '中止变基'),
    message: tr(`Do you want to rollback the successful rebase in ${done.map((d) => repoName(d.root)).join(', ')}?`, `是否回滚 ${done.map((d) => repoName(d.root)).join('、')} 中已成功的变基？`),
    okText: tr('Rollback', '回滚'),
  });
  if (!ok) return;
  clearOp(root);
  forgetRebase(root);
  if (await rollback(done)) notify({ title: tr('Abort rebase succeeded', '已中止变基') });
}

/** 分支回到变基前的提交，并切回原来的分支。 */
async function rollback(done: RebaseGroup['done'], aborted?: Root): Promise<boolean> {
  for (const d of done) {
    try {
      const results = await exclusive([d.root], async () => {
        // 其他仓库停在冲突期间，这里可能已切换分支或有了新提交，重置会动到无关的内容，由后端持锁核对。
        const out: MultiRootResult[] = [await rpc('rewrite.reset', { items: [{ root: d.root, target: d.before, expectedHead: d.after, expectedBranch: d.rebased }], mode: 'keep', saveChanges: true })];
        if (d.branch && !problemOf(d.root, out[0]) && (await rpc('repo.info', { root: d.root })).branch !== d.branch) out.push(await rpc('branch.checkout', { roots: [d.root], ref: d.branch, mode: 'smart' }));
        return out;
      });
      if (!results) return false;
      const problem = results.map((r) => problemOf(d.root, r)).find(Boolean);
      if (problem) throw new Error(problem);
      for (const r of results) await reportRestore('rebase', '变基', r.restoreConflicts);
    } catch (e) {
      const message = toRpcError(e).message;
      const name = repoName(d.root);
      notify({
        type: 'warning',
        title: tr('Rebase rollback failed', '变基回滚失败'),
        content: aborted
          ? tr(`Abort rebase was successful in ${repoName(aborted)}, but rollback failed in ${name}:\n${message}`, `已中止 ${repoName(aborted)} 中的变基，但 ${name} 回滚失败：\n${message}`)
          : tr(`Rollback failed in ${name}:\n${message}`, `${name} 回滚失败：\n${message}`),
      });
      return false;
    }
  }
  return true;
}
