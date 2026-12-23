/** 更新项目：前置检查 → 后端更新 → 冲突引导与续行 → 结果通知。 */
import { create } from 'zustand';
import { rpc, toRpcError } from '@/api/client';
import type { HistoryResult, RepoInfo, Root, UpdateResult } from '@/api/contract';
import { guardAction, hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { notify, notifyError, removeNotification } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { currentProject, reloadRepos, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { confirm, refreshActions } from '@/ui';
import { compact, errorLines, formatDateTime, forgetNoCommit, isMulti, openCommitIn, openConsoleAction, repoName, reposOf, resolveAction, staysUncommitted } from './common';
import { notifySavedChanges } from './savedChanges';
import { countMatching, updatePaths } from './updatePaths';
import { emptyResult, matchingText, skippedText, statusOf, totals, updatedText, updateInfoFilter } from './updateTexts';
import type { UpdateStatus } from './updateTexts';

export type UpdateMethod = 'merge' | 'rebase';

const useUpdating = create<{ running: boolean }>(() => ({ running: false }));
export const isUpdating = () => useUpdating.getState().running;

export async function whileUpdating<T>(fn: () => Promise<T>): Promise<T> {
  useUpdating.setState({ running: true });
  refreshActions();
  try {
    return await fn();
  } finally {
    useUpdating.setState({ running: false });
    refreshActions();
  }
}

export interface UpdateOutcome {
  status: UpdateStatus;
  result: UpdateResult;
}

export interface UpdateRequest {
  roots?: Root[];
  method: UpdateMethod;
  /** 以指定的远程分支代替上游，仅单仓库。 */
  explicit?: { remote: string; branch: string };
  /** 推送被拒后的更新：合并提交风险已在对话框里问过。 */
  mergeCommitsChecked?: boolean;
  /** 推送过程中的更新：收到的提交并入推送通知，成功时不另外提示。 */
  quiet?: boolean;
}

const cannotUpdate = () => tr('Cannot update', '无法更新');

/** 有未完成的操作时说明原因；返回 true 表示不能更新。 */
function blockedByOperation(repos: RepoInfo[]): boolean {
  const rebasing = repos.filter((r) => r.state === 'rebasing');
  const merging = repos.filter((r) => r.state === 'merging');
  const unmerged = repos.filter((r) => r.conflictCount > 0 || r.state === 'cherryPicking' || r.state === 'reverting' || r.state === 'applying');
  const list = rebasing.length ? rebasing : merging.length ? merging : unmerged;
  if (!list.length) return false;
  const text = rebasing.length
    ? tr('You have unfinished rebase process. These conflicts must be resolved before update.', '有未完成的变基。更新前必须先解决这些冲突。')
    : merging.length
      ? tr('You have unfinished merge. These conflicts must be resolved before update.', '有未完成的合并。更新前必须先解决这些冲突。')
      : tr('Unmerged files detected. These conflicts must be resolved before update.', '检测到未合并的文件。更新前必须先解决这些冲突。');
  const conflicted = list.filter((r) => r.conflictCount > 0).map((r) => r.root);
  notify({
    type: 'error',
    key: 'sync.update',
    title: cannotUpdate(),
    content: isMulti() ? `${text}\n${list.map((r) => r.name).join('\n')}` : text,
    actions: compact([
      conflicted.length > 0 && !rebasing.length && resolveAction(conflicted),
      rebasing.length === 1 && continueRebaseAction(rebasing[0].root),
      rebasing.length === 1 && abortAction(rebasing[0].root),
    ]),
  });
  return true;
}

const continueRebaseAction = (root: Root): NotificationAction | false =>
  hasService('continueRebase') && { text: tr('Continue rebase', '继续变基'), run: guardAction(() => services.continueRebase(root)) };
const abortAction = (root: Root): NotificationAction | false =>
  hasService('abortOperation') && { text: tr('Abort rebase', '中止变基'), run: guardAction(() => services.abortOperation(root)) };

/** 全部仓库都没有可更新的上游时给出指引；部分有问题则由后端跳过。 */
function blockedByTracking(repos: RepoInfo[], chooseUpstream: (root: Root) => Promise<void>): boolean {
  const bad = (r: RepoInfo) => {
    // 游离的子模块由父仓库更新。
    if (!r.branch) return r.isSubmodule && r.state !== 'rebasing' ? null : 'detached';
    const t = r.localBranches.find((b) => b.name === r.branch)?.tracking;
    // 空仓库的当前分支还没有引用，上游由后端从配置读取。
    return r.fresh ? null : !t || t.gone ? 'noUpstream' : null;
  };
  if (!repos.length || repos.some((r) => !bad(r))) return false;
  const noUpstream = repos.find((r) => bad(r) === 'noUpstream');
  if (!noUpstream) {
    notify({
      type: 'error',
      key: 'sync.update',
      title: tr('Cannot Update: No Current Branch', '无法更新：没有当前分支'),
      content: tr("You are in the 'detached HEAD' state, which means that you're not on any branch.\nCheckout a branch to be able to update the project.", '当前处于“游离的 HEAD”状态，不在任何分支上。\n请先检出一个分支，再更新项目。'),
    });
    return true;
  }
  notify({
    type: 'error',
    key: 'sync.update',
    title: cannotUpdate(),
    content: tr(`${noUpstream.branch} has no tracked branch`, `${noUpstream.branch} 没有跟踪分支`),
    actions: noUpstream.remotes.length ? [{ text: tr('Choose upstream branch', '选择上游分支'), run: () => chooseUpstream(noUpstream.root) }] : [],
  });
  return true;
}

/** 变基前的风险询问；返回最终采用的方式，取消返回 null。 */
async function checkRebase(roots: Root[], skipMergeCommits?: boolean): Promise<UpdateMethod | null> {
  const risk = await rpc('sync.rebaseCheck', { roots });
  if (risk.mergeCommits.length && !skipMergeCommits) {
    const r = await confirm({
      title: tr('Rebasing Merge Commits', '变基合并提交'),
      message: tr(
        "You are about to rebase a merge commit with conflicts.\n\nChoose 'Merge' if you don't want to resolve conflicts again, or you still can rebase if you want to linearize the history.",
        '即将变基一个解决过冲突的合并提交。\n\n如果不想再次解决冲突，请选择“合并”；如果希望历史保持线性，仍可以变基。',
      ),
      okText: tr('Merge', '合并'),
      extra: { id: 'rebase', text: tr('Rebase', '变基') },
      type: 'warning',
    });
    if (!r) return null;
    if (r === 'ok') return 'merge';
  }
  if (risk.published.length) {
    const ok = await confirm({
      title: tr('Rebasing Published Commit', '变基已发布的提交'),
      message: tr(
        'You are trying to rebase some commits already pushed to a protected branch.\nRebasing them would duplicate commits, which is not recommended and most likely unwanted.',
        '要变基的提交中，有一部分已推送到受保护的分支。\n变基会产生重复的提交，不建议这样做，这通常也不是想要的结果。',
      ),
      okText: tr('Rebase Anyway', '仍然变基'),
      type: 'warning',
    });
    if (!ok) return null;
  }
  return 'rebase';
}

let chooseUpstream: (root: Root) => Promise<void> = async () => {};
/** 对话框依赖本模块，由注册入口注入以避免循环引用。 */
export const setUpstreamChooser = (fn: typeof chooseUpstream) => void (chooseUpstream = fn);

/** 执行更新并发出通知。失败也以状态返回，不抛出。 */
export async function runUpdate(req: UpdateRequest): Promise<UpdateOutcome> {
  const failed = (status: UpdateStatus): UpdateOutcome => ({ status, result: emptyResult() });
  const project = currentProject().id;
  return whileUpdating(async () => {
    try {
      await reloadRepos();
      // 等待期间可能换了项目，此后读到的仓库、发出的询问都属于另一个项目。
      if (useProject.getState().project?.id !== project) return failed('canceled');
      const repos = reposOf(req.roots);
      if (!repos.length) {
        notify({ key: 'sync.update', title: tr('Nothing to update', '没有可更新的内容') });
        return failed('nothing');
      }
      if (blockedByOperation(repos)) return failed('notReady');
      if (!req.explicit && blockedByTracking(repos, chooseUpstream)) return failed('notReady');
      let method: UpdateMethod = req.method;
      if (method === 'rebase') {
        const m = await checkRebase(repos.map((r) => r.root), req.mergeCommitsChecked);
        if (!m) return failed('canceled');
        method = m;
      }
      const raw = await runTask(tr('Updating…', '正在更新…'), (taskId) =>
        req.explicit
          ? rpc('sync.pull', { root: repos[0].root, ...req.explicit, options: method === 'rebase' ? ['--rebase'] : [], taskId })
          : rpc('sync.update', { project, roots: req.roots, method, taskId }),
      );
      // 这是一次新的合并，以前选过的“不提交”与它无关。
      raw.conflicts.forEach(forgetNoCommit);
      const done = await finishConflicts(project, raw, method);
      const status = statusOf(done.result, done.resolved);
      notifyUpdate(done.result, { status, quiet: req.quiet, project });
      return { status, result: done.result };
    } catch (e) {
      if (toRpcError(e).canceled) {
        notify({ type: 'warning', key: 'sync.update', title: tr('Update canceled', '更新已取消') });
        return failed('canceled');
      }
      notifyError(tr('Update failed', '更新失败'), e, compact([openConsoleAction()]));
      return failed('error');
    } finally {
      void reloadRepos().catch(() => {});
    }
  });
}

/**
 * 更新停在冲突处时打开冲突解决；全部解决后自动提交合并或继续变基，并取回保存的本地改动。
 * 用户没有解决完则保持原状。
 */
export async function finishConflicts(project: string, r: UpdateResult, method: UpdateMethod): Promise<{ result: UpdateResult; resolved: boolean }> {
  if (!r.conflicts.length || !hasService('resolveConflicts')) return { result: r, resolved: false };
  const result: UpdateResult = { ...r, conflicts: [], updated: [...r.updated], errors: [...r.errors], restoreConflicts: [...r.restoreConflicts], notRestored: [...(r.notRestored ?? [])] };
  let resolved = false;
  for (const root of r.conflicts) {
    // 期间换了项目：在那里查不到这些冲突，会误当成已解决。
    if (!reposOf([root]).length) {
      result.conflicts.push(root);
      continue;
    }
    const end = method === 'merge' ? await finishMerge(project, root) : await finishRebase(root);
    if (end.kind === 'unresolved') {
      result.conflicts.push(root);
      continue;
    }
    if (end.kind === 'error') {
      result.errors.push({ root, message: end.message });
      continue;
    }
    resolved = true;
    result.updated.push(...(r.conflictRanges ?? []).filter((u) => u.root === root));
    result.notRestored = result.notRestored!.filter((x) => x.root !== root);
    result.restoreConflicts.push(...end.restoreConflicts);
  }
  return { result, resolved };
}

type Finished = { kind: 'done'; restoreConflicts: UpdateResult['restoreConflicts'] } | { kind: 'unresolved' } | { kind: 'error'; message: string };

async function finishMerge(project: string, root: Root): Promise<Finished> {
  if (!(await services.resolveConflicts([root]))) return { kind: 'unresolved' };
  const error = await commitMerge(project, root);
  if (error) return { kind: 'error', message: error };
  return { kind: 'done', restoreConflicts: await restoreSaved(root) };
}

/** 冲突解决后提交合并；用户可能已在冲突对话框之外自行提交。返回错误文字。 */
export async function commitMerge(project: string, root: Root): Promise<string | null> {
  const info = await rpc('repo.info', { root });
  if (info.state !== 'merging') return null;
  const prep = await rpc('commit.prepare', { project });
  // git 在 MERGE_MSG 里附带的“# Conflicts:”清单不该进入提交消息。
  const message = (prep.roots.find((r) => r.root === root)?.pendingMessage ?? '').replace(/^#.*$/gm, '').trim();
  const r = await rpc('stage.commit', {
    project,
    roots: [root],
    message: message || `Merge branch '${info.branch ?? 'HEAD'}' of ${info.name} with conflicts.`,
    options: { amend: false, signOff: false, noVerify: false },
  });
  return r.errors[0]?.message ?? null;
}

async function restoreSaved(root: Root): Promise<UpdateResult['restoreConflicts']> {
  return (await rpc('rewrite.savedChanges', { root })).length ? rpc('rewrite.restoreSaved', { root }) : [];
}

async function finishRebase(root: Root): Promise<Finished> {
  for (;;) {
    if (!(await services.resolveConflicts([root]))) return { kind: 'unresolved' };
    let info = await rpc('repo.info', { root });
    if (info.state !== 'rebasing') return { kind: 'done', restoreConflicts: await restoreSaved(root) };
    let r: HistoryResult = await runTask(tr('Rebasing…', '正在变基…'), (taskId) => rpc('rebase.continue', { root, taskId }));
    // 解决后又有未暂存的改动：与 IDEA 相同，暂存后继续。
    if (r.kind === 'localChanges') r = await runTask(tr('Rebasing…', '正在变基…'), (taskId) => rpc('rebase.continue', { root, stageAll: true, taskId }));
    if (r.kind === 'conflicts') continue;
    if (r.kind === 'error') return { kind: 'error', message: r.message };
    if (r.kind === 'success' || r.kind === 'empty') return { kind: 'done', restoreConflicts: r.restoreConflicts ?? [] };
    info = await rpc('repo.info', { root });
    return info.state === 'rebasing' ? { kind: 'unresolved' } : { kind: 'done', restoreConflicts: r.restoreConflicts ?? [] };
  }
}

/** 其他功能（分支列表的“更新”、改写后的更新）复用同一套通知。 */
export const showUpdateResult = (r: UpdateResult) => notifyUpdate(r, { status: statusOf(r) });

export function notifyUpdate(r: UpdateResult, o: { status: UpdateStatus; quiet?: boolean; project?: string }) {
  const { status } = o;
  if (status === 'notReady') {
    const busy = r.skipped.filter((s) => s.reason === 'operationInProgress').map((s) => s.root);
    if (!blockedByOperation(reposOf(busy)))
      notify({ type: 'error', key: 'sync.update', title: cannotUpdate(), content: tr('Another Git operation is in progress in:', '以下仓库正在进行其他 Git 操作：') + `\n${busy.map(repoName).join('\n')}` });
    return;
  }
  void notifySavedChanges(r, 'update', '更新');
  const { files, commits } = totals(r);
  const skipped = skippedText(r, repoName);
  const failed = r.errors.filter((e) => e.reason !== 'canceled');
  const received = r.updated.some((u) => u.commits > 0);
  const view = received && viewCommitsAction(r.updated);
  if (failed.length || r.conflicts.length || status === 'canceled') {
    notifyProblems(r, failed, o.project ?? useProject.getState().project?.id ?? '');
    // 部分仓库已更新，单独说明，避免只看到失败。
    if (received)
      notify({
        type: 'warning',
        key: 'sync.updated',
        title: tr('Project Partially Updated', '项目部分更新'),
        content: [updatedText(files, commits), skipped].filter(Boolean).join('\n'),
        actions: compact([view]),
      });
  } else if (o.quiet) {
    if (skipped) notify({ type: 'warning', key: 'sync.updated', content: skipped });
  } else if (received) {
    openUpdateInfo(r.updated, { focus: false });
    void countMatching(r.updated.filter((u) => u.commits > 0)).then((n) =>
      notify({ key: 'sync.updated', title: updatedText(files, commits), content: [matchingText(n), skipped].filter(Boolean).join('\n'), actions: compact([view]) }),
    );
  } else {
    notify({ key: 'sync.updated', title: tr('All files are up to date', '所有文件都是最新的'), content: skipped });
  }
}

function notifyProblems(r: UpdateResult, failed: UpdateResult['errors'], project: string) {
  if (failed.length) notify({ type: 'error', key: 'sync.update', title: tr('Update failed', '更新失败'), content: errorLines(failed), actions: compact([openConsoleAction()]) });
  else if (!r.conflicts.length) notify({ type: 'warning', key: 'sync.update', title: tr('Update canceled', '更新已取消') });
  for (const root of r.conflicts) {
    const name = isMulti() ? ` (${repoName(root)})` : '';
    if (reposOf([root])[0]?.state === 'rebasing') {
      notify({
        type: 'warning',
        key: `sync.conflicts.${root}`,
        title: tr('Cannot continue rebase', '无法继续变基') + name,
        content: tr(
          'Merge conflicts detected. Resolve them before continuing rebase.\nThen you may continue rebase. You also may abort rebase to restore the original branch and stop rebasing.',
          '检测到合并冲突，请先解决再继续变基。\n解决后可以继续变基；也可以中止变基，恢复原来的分支。',
        ),
        actions: compact([resolveAction([root]), continueRebaseAction(root), abortAction(root)]),
        sticky: true,
      });
    } else {
      notify({
        type: 'warning',
        key: `sync.conflicts.${root}`,
        title: tr('Pending Unresolved conflicts', '存在未解决的冲突') + name,
        content: tr('There are pending unresolved conflicts.', '还有冲突没有解决。'),
        actions: compact([hasService('resolveConflicts') && { text: tr('Resolve…', '解决…'), keepOpen: true, run: guardAction(() => resumeMerge(project, root)) }]),
        sticky: true,
      });
    }
  }
}

/** 从通知继续解决：全部解决后与更新流程一样自动提交并取回本地改动。 */
async function resumeMerge(project: string, root: Root) {
  if (await staysUncommitted(root)) {
    if (!(await services.resolveConflicts([root]))) return;
    removeNotification(`sync.conflicts.${root}`);
    openCommitIn(project);
    return;
  }
  const end = await finishMerge(project, root);
  if (end.kind === 'unresolved') return;
  for (const n of [`sync.conflicts.${root}`, 'sync.notRestored.stash', 'sync.notRestored.shelf']) removeNotification(n);
  if (end.kind === 'error') notify({ type: 'error', title: tr('Commit failed', '提交失败'), content: end.message });
  else await notifySavedChanges({ restoreConflicts: end.restoreConflicts }, 'update', '更新');
  await reloadRepos();
}

export function viewCommitsAction(updated: UpdateResult['updated']): NotificationAction | false {
  return hasService('openLogTab') && { text: tr('View Commits', '查看提交'), run: () => openUpdateInfo(updated, { focus: true }), keepOpen: true };
}

/** 新开以完成时间命名的日志标签，只含本次收到的提交。 */
function openUpdateInfo(updated: UpdateResult['updated'], o: { focus: boolean }) {
  const list = updated.filter((u) => u.commits > 0);
  if (!list.length || !hasService('openLogTab')) return;
  const before = document.activeElement as HTMLElement | null;
  services.openLogTab(updateInfoFilter(list, updatePaths()), tr('Update Info: ', '更新信息：') + formatDateTime(Date.now()));
  // 自动打开时不抢焦点；工具窗口在下一帧才取焦点，因此等两帧再还回去。
  if (!o.focus) requestAnimationFrame(() => requestAnimationFrame(() => before?.isConnected && before.focus()));
}
