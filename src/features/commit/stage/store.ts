/** 暂存区模式的状态：各仓库的暂存情况，以及哪些仓库参与提交。 */
import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { CommitItem, FileChange, Root, StageStatus } from '@/api/contract';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { coalesced, useProject } from '@/state/project';
import { getSettings, useSettingsStore } from '@/state/settings';
import { isCurrentProject, stagingOn } from '../common';

interface State {
  statuses: StageStatus[] | null;
  /** 用户取消勾选的仓库；仓库不再有暂存内容时移除，下次出现暂存即自动勾选。 */
  excluded: ReadonlySet<Root>;
}
export const useStage = create<State>(() => ({ statuses: null, excluded: new Set() }));

export const reloadStage = coalesced(async (project) => {
  if (!stagingOn()) return;
  const statuses = await rpc('stage.status', { project });
  if (!isCurrentProject(project)) return;
  const staged = new Set(statuses.filter((s) => s.staged.length).map((s) => s.root));
  useStage.setState((s) => ({ statuses, excluded: new Set([...s.excluded].filter((r) => staged.has(r))) }));
});

const refresh = () => {
  if (stagingOn()) void reloadStage().catch((e) => notifyError(tr('Failed to read the staging area', '读取暂存区失败'), e));
};

export const COMMIT_ALL = 'commit.commitAll';
/** 没有任何暂存内容而有已跟踪改动时提交全部。 */
export const isCommitAll = (statuses: readonly StageStatus[], enabled: boolean) => enabled && statuses.every((s) => !s.staged.length) && statuses.some((s) => s.unstaged.length);
export const commitAllEnabled = () => getSettings().ui[COMMIT_ALL] !== false;

const toItem = (root: Root, c: FileChange): CommitItem => ({ root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) });

export interface StagePlan {
  roots: Root[];
  /** 交给提交检查的文件。 */
  items: CommitItem[];
  commitAll: boolean;
  /** 不能提交的原因（不含消息为空）。 */
  error: string | null;
}

/** 点击提交时将提交什么；amend 允许没有暂存内容。 */
export function stagePlan(statuses: readonly StageStatus[], excluded: ReadonlySet<Root>, o: { commitAll: boolean; amend: boolean }): StagePlan {
  const staged = statuses.filter((s) => s.staged.length);
  const commitAll = !o.amend && isCommitAll(statuses, o.commitAll);
  const chosen = commitAll ? statuses.filter((s) => s.unstaged.length) : staged.length > 1 ? staged.filter((s) => !excluded.has(s.root)) : staged;
  const roots = chosen.map((s) => s.root);
  const items = chosen.flatMap((s) => (commitAll ? s.unstaged : s.staged).map((c) => toItem(s.root, c)));
  const plan = { roots, items, commitAll, error: null as string | null };
  if (statuses.some((s) => s.conflicts.length && (roots.includes(s.root) || !roots.length))) plan.error = tr('Resolve conflicts in order to commit', '需要解决冲突才能提交');
  else if (o.amend && !roots.length && !staged.length && statuses.length) plan.roots = statuses.length === 1 ? [statuses[0].root] : [];
  if (!plan.error && !plan.roots.length)
    plan.error = staged.length
      ? tr('Select roots to commit', '选择要提交的根')
      : statuses.some((s) => s.unstaged.length || s.untracked.length)
        ? tr('Stage files to commit', '暂存要提交的文件')
        : tr('Modify files to commit', '修改要提交的文件');
  return plan;
}

export function initStage() {
  const reset = () => useStage.setState({ statuses: null, excluded: new Set() });
  useProject.subscribe((s, prev) => {
    if (s.project?.id === prev.project?.id) return;
    reset();
    if (s.project) refresh();
  });
  on('repo.changed', (e) => {
    if (isCurrentProject(e.project) && e.kinds.some((k) => k === 'index' || k === 'worktree' || k === 'head' || k === 'state')) refresh();
  });
  on('changes.updated', (e) => {
    if (isCurrentProject(e.project)) refresh();
  });
  window.addEventListener('focus', refresh);
  useSettingsStore.subscribe((s, prev) => {
    const now = s.settings?.git.stagingAreaEnabled;
    if (now === prev.settings?.git.stagingAreaEnabled) return;
    if (now) refresh();
    else reset();
  });
}
