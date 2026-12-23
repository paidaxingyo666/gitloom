/** 执行推送并通知结果。对话框关闭后在后台进行。 */
import { create } from 'zustand';
import { rpc } from '@/api/client';
import type { PushResult, PushSpec } from '@/api/contract';
import { plural, tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { currentProject, reloadRepos, useProject } from '@/state/project';
import { getSettings, patchSettings } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm, messageBox, openExternal, refreshActions } from '@/ui';
import { allRepos, compact, isMulti, openConsoleAction, repoName } from '../common';
import { runUpdate, viewCommitsAction } from '../update';
import { countMatching } from '../updatePaths';
import { pushLoop } from './loop';
import { RejectedDialog } from './RejectedDialog';
import { remoteLinks, summarize, targetName } from './texts';
import type { PushOutcome } from './texts';
import { emptyResult } from '../updateTexts';

export interface PushRequest {
  specs: PushSpec[];
  force: boolean;
  noLease?: boolean;
  tags: 'none' | 'all' | 'followTags';
  noVerify: boolean;
}

const usePushing = create<{ running: boolean }>(() => ({ running: false }));
export const isPushing = () => usePushing.getState().running;

export async function confirmForcePush(specs: PushSpec[]): Promise<boolean> {
  const targets = [...new Set(specs.map((s) => targetName(s.target)))];
  const only = targets.length === 1 ? targets[0] : null;
  const r = await confirm({
    title: tr('Force Push', '强制推送'),
    message: only
      ? tr(`You're going to force push to '${only}'. It may overwrite commits at the remote. Are you sure you want to proceed?`, `即将强制推送到“${only}”，可能会覆盖远程上的提交。确定要继续吗？`)
      : tr("You're going to force push. It may overwrite commits at the remote. Are you sure you want to proceed?", '即将强制推送，可能会覆盖远程上的提交。确定要继续吗？'),
    okText: tr('Force Push', '强制推送'),
    type: 'warning',
    doNotAsk: only ? { key: `forcePush.${specs.map((s) => s.root).join('|')}.${only}`, text: tr("Don't warn about this target", '不再对此目标发出警告'), onlyOk: true } : undefined,
  });
  return !!r;
}

export async function executePush(req: PushRequest): Promise<void> {
  if (isPushing()) return;
  usePushing.setState({ running: true });
  refreshActions();
  try {
    // 推送期间可能换了项目：更新只能针对发起推送的那些仓库，换走之后只报告被拒。
    const project = currentProject().id;
    const roots = allRepos().map((r) => r.root);
    const here = () => useProject.getState().project?.id === project;
    const outcome = await pushLoop(req.specs, req.force, {
      push: (specs) =>
        runTask(tr('Pushing…', '正在推送…'), (taskId) => rpc('sync.push', { specs, force: req.force, noLease: req.noLease, tags: req.tags, noVerify: req.noVerify, taskId })),
      autoUpdate: () => here() && getSettings().git.autoUpdateIfPushRejected,
      ask: async (rejected) => (here() ? askRejected(rejected) : null),
      defaultMethod: () => getSettings().git.updateMethod,
      update: async (method, asked) => {
        if (!here()) return { status: 'canceled', result: emptyResult() };
        const u = await runUpdate({ roots, method, mergeCommitsChecked: asked, quiet: true });
        return here() ? u : { ...u, status: 'canceled' };
      },
    });
    await notifyOutcome(req, outcome);
  } catch (e) {
    notifyError(tr('Push failed', '推送失败'), e, compact([openConsoleAction()]));
  } finally {
    usePushing.setState({ running: false });
    refreshActions();
    void reloadRepos().catch(() => {});
  }
}

async function askRejected(rejected: PushResult[]): Promise<{ method: 'merge' | 'rebase' } | null> {
  // 检查失败不阻断流程，只是少了“强烈建议合并”的提示。
  const risky = await rpc('sync.rebaseCheck', { roots: allRepos().filter((r) => r.branch).map((r) => r.root) }).then((r) => r.mergeCommits.length > 0, () => false);
  const c = await openDialog(RejectedDialog, { rejected, risky });
  if (!c) return null;
  // 因合并提交而临时改选的方式不写回，以免覆盖用户的偏好。
  const updateMethod = risky ? undefined : c.method;
  if (updateMethod || c.remember)
    await patchSettings({ git: { ...(updateMethod && { updateMethod }), ...(c.remember && { autoUpdateIfPushRejected: true }) } }).catch((e) => notifyError(tr('Could not save settings', '无法保存设置'), e));
  return c;
}

async function notifyOutcome(req: PushRequest, o: PushOutcome) {
  const s = summarize(o, (root) => (isMulti() ? repoName(root) : null));
  if (!s) return;
  const stale = req.specs.filter((x) => o.results.some((r) => r.root === x.root && r.status === 'rejectedStale'));
  const received = o.received.reduce((n, u) => n + u.commits, 0);
  const view = received > 0 && viewCommitsAction(o.received);
  const matching = view ? await countMatching(o.received.filter((u) => u.commits > 0)) : null;
  const actions: (NotificationAction | false)[] = [
    stale.length > 0 && { text: tr('Force push anyway', '仍然强制推送'), run: () => void executePush({ ...req, specs: stale, force: true, noLease: true }) },
    stale.length > 0 && { text: tr('What Is Force-with-Lease?', '什么是 Force-with-Lease？'), run: explainLease, keepOpen: true },
    view && { ...view, text: matching === null ? tr(`View received ${plural(received, 'commit', 'commits')}`, '查看收到的提交') : tr(`View ${matching} ${plural(matching, 'commit', 'commits')} matching the filter`, `查看符合过滤条件的 ${matching} 个提交`) },
    ...remoteLinks(o.output).map((l) => ({ text: l.text, run: () => openExternal(l.url), keepOpen: true })),
    s.type === 'error' && openConsoleAction(),
  ];
  notify({ key: 'sync.push', ...s, actions: compact(actions), sticky: s.type !== 'info' });
}

const explainLease = async () =>
  void (await messageBox({
    title: tr('What Is Force-with-Lease?', '什么是 Force-with-Lease？'),
    message: tr(
      "Force-with-lease push prevents overriding remote changes that haven't been fetched to the local repository.\n\nFetch recent changes to verify that they can be discarded safely and repeat the push operation.",
      'Force-with-lease 推送可以避免覆盖尚未获取到本地仓库的远程更改。\n\n请先获取最近的更改，确认可以安全丢弃后，再次推送。',
    ),
    type: 'info',
  }));
