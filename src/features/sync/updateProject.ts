/** “更新项目”入口：决定是否弹选项框，处理重置到远程与选择上游。 */
import { rpc } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { reloadRepos } from '@/state/project';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm } from '@/ui';
import { allRepos, errorLines, reposOf } from './common';
import { trackFetch } from './fetch';
import { isUpdating, runUpdate, setUpstreamChooser, whileUpdating } from './update';
import type { UpdateMethod } from './update';
import { FixTrackedDialog, resetToRemote, UpdateDialog } from './UpdateDialog';

const DONT_ASK = 'sync.updateDontAsk';
export const asksBeforeUpdate = () => getSettings().ui[DONT_ASK] !== true;

const trackingOf = (r: RepoInfo | undefined) => {
  const t = r?.branch ? r.localBranches.find((b) => b.name === r.branch)?.tracking : undefined;
  return t && !t.gone ? t : undefined;
};

async function saveMethod(method: UpdateMethod) {
  if (getSettings().git.updateMethod !== method) await patchSettings({ git: { updateMethod: method } });
}

export async function updateProject(roots?: Root[], opts: { forceDialog?: boolean } = {}): Promise<void> {
  if (isUpdating()) return;
  let method = getSettings().git.updateMethod;
  if (asksBeforeUpdate() || opts.forceDialog) {
    const only = allRepos().length === 1 ? allRepos()[0] : undefined;
    const r = await openDialog(UpdateDialog, { canReset: !!trackingOf(only), dontShow: !asksBeforeUpdate() });
    if (!r) return;
    if (r === 'reset') return resetProject(only!.root);
    setUiState(DONT_ASK, r.dontShow);
    method = r.method;
    await saveMethod(method);
  }
  await runUpdate({ roots, method });
}

async function resetProject(root: Root) {
  const repo = reposOf([root])[0];
  const t = trackingOf(repo);
  if (!repo?.branch || !t) return;
  const ok = await confirm({
    title: tr('Reset to the Remote Branch', '重置到远程分支'),
    message: tr(`Do you want to reset local branch ${repo.branch} to ${t.upstream}? Local commits will be dropped`, `要将本地分支 ${repo.branch} 重置到 ${t.upstream} 吗？本地提交将被丢弃`),
    okText: tr('Reset', '重置'),
    type: 'warning',
    danger: true,
  });
  if (!ok) return;
  const failed = tr('Reset failed', '重置失败');
  try {
    await whileUpdating(async () => {
      const f = await trackFetch(() => runTask(tr('Fetching…', '正在获取…'), (taskId) => rpc('sync.fetch', { roots: [root], remote: t.remote, taskId })));
      if (f.errors.length) return void notify({ type: 'error', title: tr('Fetch failed', '获取失败'), content: errorLines(f.errors) });
      const r = await runTask(tr('Resetting…', '正在重置…'), (taskId) => resetToRemote(root, repo.branch!, t.upstream, taskId));
      if (r.succeeded.includes(root)) notify({ title: tr(`Reset ${repo.branch} to ${t.upstream}`, `已将 ${repo.branch} 重置到 ${t.upstream}`) });
      else {
        const untracked = r.untracked.flatMap((u) => u.files);
        notify({
          type: 'error',
          title: failed,
          content: r.errors.length ? errorLines(r.errors) : untracked.length ? tr('Untracked files would be overwritten:', '未跟踪的文件会被覆盖：') + `\n${untracked.slice(0, 10).join('\n')}` : tr('Resolve conflicts first.', '请先解决冲突。'),
        });
      }
    });
  } catch (e) {
    notifyError(failed, e);
  }
}

/** 为没有上游的分支选择远程分支，然后立即更新。 */
export async function chooseUpstream(root: Root): Promise<void> {
  const repos = allRepos().filter((r) => r.branch && r.remotes.length && !trackingOf(r));
  if (!repos.some((r) => r.root === root)) return;
  const c = await openDialog(FixTrackedDialog, { repos, root });
  if (!c) return;
  await saveMethod(c.method);
  if (!c.setUpstream) {
    await runUpdate({ roots: [c.root], method: c.method, explicit: { remote: c.remote, branch: c.branch } });
    return;
  }
  try {
    const branch = repos.find((r) => r.root === c.root)!.branch!;
    await rpc('branch.setUpstream', { root: c.root, branch, upstream: `${c.remote}/${c.branch}` });
    await reloadRepos();
  } catch (e) {
    notifyError(tr('Cannot set an upstream branch', '无法设置上游分支'), e);
    return;
  }
  await runUpdate({ method: c.method });
}
setUpstreamChooser(chooseUpstream);
