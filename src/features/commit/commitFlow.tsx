/** 提交执行：校验、加入未跟踪文件、检查、提交、结果通知与后续动作。规则见规格第 4 节。 */
import { create } from 'zustand';
import { on, rpc, toRpcError } from '@/api/client';
import type { CommitItem, CommitOptions, CommitResult, Hash, RepoState, Root, RootError } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { reloadChanges, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { beforeLeave } from '@/state/leave';
import { notify, notifyError, removeNotification, useNotifications } from '@/state/notifications';
import { getRepo, reloadRepos, useProject } from '@/state/project';
import { cancelTask, runTask } from '@/state/tasks';
import { Dialog, confirm, openExternal } from '@/ui';
import { endAmend, setAmendBusy, useAmend } from './amend';
import { askRemoveEmpty } from './changelists';
import { runChecks, type CheckFailure } from './checks';
import { changelistsOn, isCurrentProject, projectId, stagingOn } from './common';
import { errorText } from './files';
import { freshItems, includedItems, useInclusion } from './inclusion';
import { freezeMessage, messageAfterCommit, reloadCommitInfo, useMessage } from './message';
import { isAwaitingPick } from '@/features/rewrite/pickQueue';
import { commitOptions, resetOptions } from './options';
import { isAutosquash, squashTarget } from './autosquash';
import { tempListsSettled } from './tempLists';
import { commitAllEnabled, reloadStage, stagePlan, useStage } from './stage/store';

interface Flow {
  phase: 'idle' | 'adding' | 'checks' | 'committing';
  taskId: string | null;
  /** 消息框下方的红字。 */
  error: string | null;
  failures: CheckFailure[];
  /** 上次检查失败，再点一次跳过它们。 */
  skipEarly: boolean;
}
const IDLE: Flow = { phase: 'idle', taskId: null, error: null, failures: [], skipEarly: false };
export const useFlow = create<Flow>(() => IDLE);

export const isBusy = () => useFlow.getState().phase !== 'idle';
/** 仓库就绪、没有正在提交或检查、amend 信息已载入。 */
export const canCommit = () => useProject.getState().repos.length > 0 && !isBusy() && !useAmend.getState().loading;

export function cancelCommit() {
  const { taskId } = useFlow.getState();
  if (taskId) cancelTask(taskId);
}

/** 改了消息、勾选或文件：清除红字与检查结果。 */
const clearResults = () => {
  if (hasResults()) useFlow.setState(IDLE);
};
const hasResults = () => {
  const s = useFlow.getState();
  return s.phase === 'idle' && !!(s.error || s.failures.length || s.skipEarly);
};
/** 刷新常常只是重建对象，内容相同就不算修改。没有结果可清时不必比较。 */
const changed = <T,>(a: T, b: T, pick: (v: T) => unknown = (v) => v) => hasResults() && a !== b && JSON.stringify(pick(a)) !== JSON.stringify(pick(b));

export interface Plan {
  items: CommitItem[];
  roots: Root[];
  commitAll: boolean;
  error: string | null;
}

const inState = (s: RepoState) => useProject.getState().repos.filter((r) => r.state === s);

function currentPlan(): Plan {
  const amend = useAmend.getState().on;
  if (stagingOn()) return stagePlan(useStage.getState().statuses ?? [], useStage.getState().excluded, { commitAll: commitAllEnabled(), amend });
  const items = includedItems();
  const allowed =
    items.length > 0 ||
    (amend && useProject.getState().repos.length === 1) ||
    // 冲突全部取“您的”后没有任何改动，合并仍需要提交。
    (inState('merging').length > 0 && !useChanges.getState().snapshot?.changelists.some((l) => l.changes.length));
  return { items, roots: [...new Set(items.map((i) => i.root))], commitAll: false, error: allowed ? null : tr('Select files to commit', '选择要提交的文件') };
}

function validate(plan: Plan, message: string): string | null {
  const noMessage = !message.trim();
  if (!noMessage) return plan.error;
  if (!plan.error) return tr('Specify commit message', '指定提交消息');
  // 冲突类原因单独显示。
  const pairs: Record<string, string> = {
    [tr('Select files to commit', '选择要提交的文件')]: tr('Select files to commit and specify commit message', '选择要提交的文件并指定提交消息'),
    [tr('Stage files to commit', '暂存要提交的文件')]: tr('Stage files to commit and specify commit message', '暂存要提交的文件并指定提交消息'),
    [tr('Modify files to commit', '修改要提交的文件')]: tr('Modify files to commit and specify commit message', '修改要提交的文件并指定提交消息'),
    [tr('Select roots to commit', '选择要提交的根')]: tr('Select roots to commit and specify commit message', '选择要提交的根并指定提交消息'),
  };
  return pairs[plan.error] ?? plan.error;
}

/** 勾选的未跟踪文件先加入版本控制，否则快照里没有对应的改动。 */
async function addUnversioned(project: string): Promise<void> {
  const snap = useChanges.getState().snapshot;
  const included = new Set(includedItems().map((i) => `${i.root}\u0000${i.path}`));
  const files = (snap?.unversioned ?? []).filter((f) => included.has(`${f.root}\u0000${f.path}`));
  if (!files.length) return;
  useFlow.setState({ phase: 'adding' });
  await rpc('changes.addToVcs', { project, files, to: changelistsOn() ? (useMessage.getState().listId ?? undefined) : undefined, force: true });
}

/** 发起提交的项目已经不在本窗口：放弃，当前的勾选与消息属于另一个项目。 */
class ProjectLeft extends Error {}
const assertStill = (project: string) => {
  if (!isCurrentProject(project)) throw new ProjectLeft();
};

/** checksOnly：只运行检查，不提交。 */
export async function commit(o: { push?: boolean; checksOnly?: boolean; rebase?: boolean } = {}): Promise<void> {
  if (!canCommit()) return;
  const project = projectId();
  const message = useMessage.getState().text;
  const error = o.checksOnly ? currentPlan().error : validate(currentPlan(), message);
  if (error) return useFlow.setState({ ...IDLE, error });
  const skipEarly = useFlow.getState().skipEarly && !o.checksOnly;
  useFlow.setState({ ...IDLE, phase: 'checks' });
  setAmendBusy(true);
  freezeMessage(true);
  let done = false;
  try {
    const staged = stagingOn();
    if (staged) await reloadStage();
    else {
      await addUnversioned(project);
      assertStill(project);
      await reloadChanges(true);
      await freshItems();
    }
    assertStill(project);
    useFlow.setState({ phase: 'checks' });
    const amend = useAmend.getState();
    const options = commitOptions(amend.on, amend.target?.hash);
    let plan = currentPlan();
    if (plan.error) return useFlow.setState({ ...IDLE, error: plan.error });
    const r = await runChecks(project, plan.items, options, { skipEarly, staged });
    assertStill(project);
    if (r.result === 'failed') {
      useFlow.setState({ ...IDLE, failures: r.failures, skipEarly: true });
      return announceFailures(r.failures, o);
    }
    if (r.result === 'stopped') return useFlow.setState(IDLE);
    if (o.checksOnly) return void notify({ content: tr('Commit checks passed', '提交检查已通过') });
    // 检查期间可能弹过框，文件又变了就以最新内容为准。
    if (!staged) {
      await freshItems();
      assertStill(project);
      plan = currentPlan();
      if (plan.error) return useFlow.setState({ ...IDLE, error: plan.error });
    }
    done = await execute(project, plan, message, options, o);
  } catch (e) {
    if (e instanceof ProjectLeft) return;
    const err = toRpcError(e);
    if (err.canceled) canceled();
    else if (useFlow.getState().phase === 'adding')
      notify({ type: 'error', title: tr('Failed to add files', '无法添加文件'), content: `${tr('The following problems have occurred when adding the files:', '添加文件时出现以下问题：')}\n${err.message}` });
    else if (err.code === 'staleSelection') notify({ type: 'warning', key: RESULT, title: tr('Commit failed', '提交失败'), content: tr('The files were modified while the commit was being prepared. Review the selected lines and try again.', '准备提交期间文件被修改，请核对所选的行后重试。') });
    else notifyError(tr('Commit failed', '提交失败'), e);
  } finally {
    setAmendBusy(false);
    // amend 载入的消息在关闭 amend 前不随列表切换。
    if (!done && !useAmend.getState().on) freezeMessage(false);
    if (useFlow.getState().phase !== 'idle') useFlow.setState(IDLE);
  }
}

/** 提交窗口不可见时，检查结果改用通知呈现。 */
function announceFailures(failures: CheckFailure[], after: After) {
  if (document.querySelector<HTMLElement>('.cmt-panel')?.offsetParent) return;
  notify({
    type: 'warning',
    key: RESULT,
    title: tr('Commit checks failed', '提交检查失败'),
    content: failures.map((f) => f.text).join('\n'),
    actions: [
      { text: tr('Commit Anyway', '仍然提交'), run: () => void commit(after) },
      { text: tr('Show details', '显示详情'), run: () => services.openCommit() },
    ],
  });
}

/** 提交成功之后接着做的事。 */
interface After {
  push?: boolean;
  rebase?: boolean;
  /** 就地提交单个块：提交窗口的消息与选项保持原样。 */
  inPlace?: boolean;
}

const RESULT = 'commit.result';
const canceled = () => notify({ key: RESULT, content: tr('Commit canceled', '提交已取消') });

/** 返回是否全部成功。项目在提交执行期间换掉时只报告结果，不再改动界面状态。 */
export async function execute(project: string, plan: Plan, message: string, options: CommitOptions, after: After): Promise<boolean> {
  const before = new Map(useProject.getState().repos.map((r) => [r.root, r.state]));
  const amended = options.amend;
  // 由拣选流程自己等待提交并继续的仓库，这里不能再继续一次。
  const awaited = new Set([...before.keys()].filter(isAwaitingPick));
  const title = tr('Committing…', '正在提交…');
  // 提交后 HEAD 会变化，目标须先确定。
  const [only] = plan.roots;
  const target = after.rebase && plan.roots.length === 1 && isAutosquash(message) ? await squashTarget(only, message) : null;
  assertStill(project);
  const r = await runTask(title, (taskId) => {
    useFlow.setState({ phase: 'committing', taskId });
    return stagingOn()
      ? rpc('stage.commit', { project, roots: plan.roots, message, options, commitAll: plan.commitAll, taskId })
      : rpc('commit.run', { project, items: plan.items, message, options, taskId });
  }).catch((e) => {
    // 整体失败也要恢复一次性选项；取消则保留。
    if (!toRpcError(e).canceled && !after.inPlace && isCurrentProject(project)) finish(false);
    throw e;
  });
  const failed = r.errors.filter((e) => e.reason !== 'canceled');
  const wasCanceled = failed.length < r.errors.length;
  const ok = !r.errors.length;
  const left = () => !isCurrentProject(project);
  if (left()) return report(project, r, failed, message, plan, amended, options), ok;
  // 先取得提交后的状态再更新消息：来源可能已变化（MERGE_MSG 消失、列表变空）。
  await Promise.all([reloadChanges(true), reloadCommitInfo(), reloadRepos(), stagingOn() ? reloadStage() : null]).catch((e) => notifyError(tr('Failed to refresh', '刷新失败'), e));
  if (left()) return report(project, r, failed, message, plan, amended, options), ok;
  if ((ok || failed.length) && !after.inPlace) finish(ok);
  if (ok && !after.inPlace) messageAfterCommit(message);
  report(project, r, failed, message, plan, amended, options);
  if (wasCanceled && !failed.length) canceled();
  for (const c of r.committed) if (!awaited.has(c.root) && !left()) await continueOperation(c.root, before.get(c.root));
  // 提交已结束，后面的询问与推送不再显示进度。
  useFlow.setState(IDLE);
  await tempListsSettled();
  if (left()) return ok;
  const lists = r.changelists.emptied ?? [];
  if (lists.length) await askRemoveEmpty(lists);
  if (left()) return ok;
  if (ok && after.push) await pushAfter(r.committed.map((c) => c.root));
  if (ok && after.rebase) {
    if (target) await services.interactiveRebaseFrom(only, target, { autosquash: true });
    else notify({ type: 'warning', content: tr('The commit to fix up was not found in the current branch', '在当前分支中找不到要整理的提交') });
  }
  return ok;
}

function finish(success: boolean) {
  resetOptions(success);
  endAmend(success);
}

/** 提交结束了某个进行中的操作：恢复合并前保存的改动，或继续剩余的拣选/还原。 */
async function continueOperation(root: Root, before: RepoState | undefined) {
  try {
    if (before === 'merging') {
      const saved = await rpc('rewrite.savedChanges', { root });
      if (!saved.some((s) => s.operation === 'merge')) return;
      const restoreConflicts = await runTask(tr('Restoring local changes…', '正在恢复本地更改…'), (taskId) => rpc('rewrite.restoreSaved', { root, taskId }));
      await reloadChanges(true);
      if (restoreConflicts.length && hasService('handleMultiRootResult'))
        await services.handleMultiRootResult(tr('Merge', '合并'), { succeeded: [root], skipped: [], localChanges: [], untracked: [], unmerged: [], conflicts: [], errors: [], restoreConflicts, previous: [] });
    } else if (before === 'cherryPicking' || before === 'reverting') {
      const name = before === 'reverting' ? tr('Revert', '还原') : tr('Cherry-Pick', '拣选');
      const r = await runTask(name, (taskId) => rpc('pick.continue', { root, taskId }));
      // 用户的提交就是最后一个时没有剩余工作，不必再报一次成功。
      if (r.kind === 'success' && !r.applied.length) return;
      if (hasService('handleHistoryResult')) await services.handleHistoryResult(name, root, r);
    }
  } catch (e) {
    if (toRpcError(e).code !== 'noOperation') notifyError(tr('Failed to continue the operation', '继续操作失败'), e);
  }
}

async function pushAfter(roots: Root[]) {
  if (!hasService('openPush') || !roots.length) return;
  await services.openPush({ roots, afterCommit: true });
}

// ── 结果通知 ──

function OutputDialog({ title, text, close }: DialogProps<void> & { title: string; text: string }) {
  return (
    <Dialog title={title} width={720} height={420} sizeKey="commit.output" cancelText={null} onOk={() => close()} onCancel={() => close()}>
      <pre className="cmt-output selectable mono" tabIndex={0}>
        {text}
      </pre>
    </Dialog>
  );
}
const showOutput = (title: string, text: string) => void openDialog(OutputDialog, { title, text });

function report(project: string, r: CommitResult, failed: RootError[], message: string, plan: Plan, amended: boolean, options: CommitOptions) {
  if (failed.length) return reportFailure(project, r, failed, message, plan, options);
  if (!r.committed.length) return;
  const n = r.committed.reduce((s, c) => s + c.filesCount, 0);
  const empty = amended && !plan.items.length;
  const title = empty || n === 0 ? tr('No files committed', '未提交任何文件') : n === 1 ? tr('1 file committed', '已提交 1 个文件') : tr(`${n} files committed`, `已提交 ${n} 个文件`);
  const [first] = r.committed;
  notify({
    key: RESULT,
    title,
    content: message.trim(),
    sticky: false,
    actions: [
      hasService('reword') && r.committed.length === 1 && { text: tr('Edit Commit Message…', '编辑提交消息…'), run: () => editMessage(first.root, first.hash) },
      // hook 成功但有输出时可查看。
      !!r.output.trim() && { text: tr('Show details', '显示详情'), keepOpen: true, run: () => showOutput(title, r.output) },
    ].filter((a) => !!a),
  });
  if (r.committed.length === 1) expireOnHeadChange(first.root, first.hash);
}

/** HEAD 移动后“编辑提交消息”不再适用。 */
function expireOnHeadChange(root: Root, hash: Hash) {
  const off = useProject.subscribe(() => {
    const repo = getRepo(root);
    if (repo?.head === hash) return;
    off();
    useNotifications.setState((s) => ({ items: s.items.map((i) => (i.key === RESULT ? { ...i, actions: i.actions?.filter((a) => a.text !== tr('Edit Commit Message…', '编辑提交消息…')) } : i)) }));
  });
}

async function editMessage(root: Root, hash: Hash) {
  try {
    if (getRepo(root)?.head !== hash) return void notify({ type: 'warning', content: tr('The commit is no longer the latest one', '该提交已不是最新提交') });
    const [c] = await rpc('log.details', { commits: [{ root, hash }] });
    if (c) await services.reword(c);
  } catch (e) {
    notifyError(tr('Failed to edit the commit message', '编辑提交消息失败'), e);
  }
}

const GPG_GUIDE = 'https://git-scm.com/book/en/v2/Git-Tools-Signing-Your-Work';

const reasonText = (e: RootError): string => {
  switch (e.reason) {
    case 'nothingToCommit':
      return tr('Nothing to commit', '没有要提交的内容');
    case 'unresolvedConflicts':
      return tr('Committing is not possible because you have unmerged files.', '存在未合并的文件，无法提交。');
    case 'gpgFailed':
      return `${tr('Commit signing failed', '提交签名失败')}\n${e.message}`;
    case 'amendConflict':
      return tr('Cannot amend commit due to conflicts. You can create an “amend!” commit and resolve conflicts manually during interactive rebase.', '由于冲突无法修正提交。您可以创建一个“amend!”提交，并在交互式变基时手动解决冲突。');
    case 'amendTargetNotFound':
      return tr('Cannot find the commit in the current branch', '在当前分支中找不到该提交');
    case 'gitTooOld':
      return tr(`Amending a specific commit requires a newer Git: ${e.message}`, `修正指定提交需要更新版本的 Git：${e.message}`);
    case 'indexLocked':
      return `${tr('The index is locked by another Git process.', '索引被另一个 Git 进程锁定。')}\n${e.message}`;
    default:
      return e.message;
  }
};

function reportFailure(project: string, r: CommitResult, failed: RootError[], message: string, plan: Plan, options: CommitOptions) {
  const n = failed.length;
  const title = n === 1 ? tr('Commit failed with 1 error', '提交失败，1 个错误') : tr(`Commit failed with ${n} errors`, `提交失败，${n} 个错误`);
  const text = errorText(failed.map((e) => ({ ...e, message: reasonText(e), files: e.reason === 'amendConflict' ? undefined : e.files })));
  const conflict = failed.find((e) => e.reason === 'amendConflict');
  const details = [text, r.output.trim()].filter(Boolean).join('\n\n');
  notify({
    type: 'error',
    key: RESULT,
    title,
    content: `${message.trim()}\n${text}`,
    actions: [
      conflict && amendFallback(project, conflict.root, message, plan, options),
      failed.some((e) => e.reason === 'gpgFailed') && { text: tr('See GPG setup guide', '查看 GPG 设置指南'), keepOpen: true, run: () => openExternal(GPG_GUIDE) },
      failed.some((e) => e.reason === 'unresolvedConflicts') && hasService('resolveConflicts') && { text: tr('Resolve…', '解决…'), run: () => void services.resolveConflicts() },
      { text: tr('Show details', '显示详情'), keepOpen: true, run: () => showOutput(title, details) },
    ].filter((a) => !!a),
  });
}

/** 修正较早的提交发生冲突：改为创建 “amend!” 提交，留待交互式变基处理。 */
function amendFallback(project: string, root: Root, message: string, plan: Plan, options: CommitOptions) {
  const head = getRepo(root)?.head;
  return {
    text: tr('Create an “amend!” commit', '创建“amend!”提交'),
    run: async () => {
      const failedTitle = tr('Failed to create an “amend!” commit', '创建“amend!”提交失败');
      if (getRepo(root)?.head !== head) return void notify({ type: 'error', title: failedTitle, content: tr('The branch has changed since then', '分支在此之后已发生变化') });
      try {
        const [target] = await rpc('log.details', { commits: [{ root, hash: options.amendCommit! }] });
        const { amendCommit: _, author: _a, ...rest } = options;
        const res = await rpc('commit.run', { project, items: plan.items, message: `amend! ${target.subject}\n\n${message}`, options: { ...rest, amend: false, allowEmpty: true } });
        if (res.errors.length) notify({ type: 'error', title: failedTitle, content: errorText(res.errors) });
        else notify({ content: tr('“amend!” commit created', '已创建“amend!”提交') });
        await reloadChanges(true);
      } catch (e) {
        notifyError(failedTitle, e);
      }
    },
  };
}

export function initFlow() {
  beforeLeave(async (kind) => {
    const { phase } = useFlow.getState();
    // 执行中的提交是后台任务，由外壳统一询问。
    if (phase !== 'adding' && phase !== 'checks') return true;
    return !!(await confirm({
      title: tr('Commit in Progress', '正在提交'),
      message:
        kind === 'window'
          ? tr('A commit is being prepared. Close the window and cancel it?', '正在准备提交。要关闭窗口并取消提交吗？')
          : tr('A commit is being prepared. Leave the project and cancel it?', '正在准备提交。要离开项目并取消提交吗？'),
      type: 'warning',
      okText: tr('Cancel Commit', '取消提交'),
      cancelText: tr('Stay', '留下'),
    }));
  });
  useMessage.subscribe((s, prev) => s.text !== prev.text && clearResults());
  useInclusion.subscribe((s, prev) => changed(s, prev, selection) && clearResults());
  useChanges.subscribe((s, prev) => {
    // 草稿会存进列表注释，注释变化不算。
    if (changed(s.snapshot, prev.snapshot, (v) => [v?.changelists.map((l) => [l.id, l.changes]), v?.conflicts, v?.unversioned])) clearResults();
  });
  useStage.subscribe((s, prev) => {
    if (changed(s.statuses, prev.statuses) || s.excluded.size !== prev.excluded.size) clearResults();
  });
  // 只改了文件内容时快照不变。
  on('repo.changed', (e) => {
    if (e.kinds.includes('worktree') && e.project === useProject.getState().project?.id) clearResults();
  });
  useAmend.subscribe((s, prev) => s.on !== prev.on && clearResults());
  useProject.subscribe((s, prev) => {
    if (s.project?.id === prev.project?.id) return;
    clearResults();
    removeNotification(RESULT);
  });
}

const selection = (s: ReturnType<typeof useInclusion.getState>) => [[...s.included].sort(), [...s.partial].sort(([a], [b]) => (a < b ? -1 : 1))];
