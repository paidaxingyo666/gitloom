/** 执行 Pull 并处理结果，规则与合并相同；选择 --rebase 时走更新流程。 */
import { rpc } from '@/api/client';
import type { Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { openDialog } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { activeRepo, currentProject, reloadRepos } from '@/state/project';
import { getSettings } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { messageBox } from '@/ui';
import { allRepos, compact, errorLines, openConsoleAction, rememberNoCommit, resolveAction } from './common';
import { PullDialog } from './PullDialog';
import type { PullChoice } from './PullDialog';
import { finishConflicts, isUpdating, notifyUpdate, runUpdate, whileUpdating } from './update';
import { statusOf } from './updateTexts';

export async function openPull(root?: Root): Promise<void> {
  const initial = root ?? activeRepo()?.root ?? allRepos()[0]?.root;
  if (!initial || isUpdating()) return;
  const c = await openDialog(PullDialog, { root: initial });
  // 对话框关闭后拉取在后台进行。
  if (c) void executePull(c);
}

async function executePull(c: PullChoice) {
  if (c.options.includes('--rebase')) {
    await runUpdate({ roots: [c.root], method: 'rebase', explicit: { remote: c.remote, branch: c.branch } });
    return;
  }
  await whileUpdating(() => pullMerge(c));
}

async function pullMerge(c: PullChoice) {
  const failed = tr('Git pull failed', 'Git 拉取失败');
  const project = currentProject().id;
  try {
    const raw = await runTask(tr('Pulling…', '正在拉取…'), (taskId) => rpc('sync.pull', { root: c.root, remote: c.remote, branch: c.branch, options: c.options, taskId }));
    const stay = c.options.includes('--no-commit');
    if (raw.conflicts.length) await rememberNoCommit(c.root, stay);
    let result = raw;
    let resolved = false;
    if (raw.conflicts.length && stay) {
      // 只引导解决，不自动提交。
      if (hasService('resolveConflicts') && (await services.resolveConflicts([c.root]))) result = { ...raw, conflicts: [], updated: raw.conflictRanges ?? [], pendingCommit: [c.root] };
    } else ({ result, resolved } = await finishConflicts(project, raw, 'merge'));

    const [error] = result.errors;
    if (error?.reason === 'localChanges') {
      const save = getSettings().git.saveChangesPolicy === 'stash' ? 'stash' : 'shelve';
      notify({
        type: 'error',
        key: 'sync.update',
        title: tr('Git Pull Failed', 'Git 拉取失败'),
        content: tr(`Your local changes will be overwritten by pull.\nCommit, ${save}, or revert them to proceed.`, `本地更改将被拉取覆盖。\n请先提交、${save === 'stash' ? '贮藏' : '搁置'}或还原这些更改。`),
        actions: [{ text: tr('View them', '查看'), run: () => showFiles(tr('Local Changes', '本地更改'), error.files ?? []), keepOpen: true }],
      });
    } else if (error?.reason === 'untracked') {
      notify({
        type: 'error',
        key: 'sync.update',
        title: tr('Untracked Files Prevent Pull', '未跟踪的文件阻止了拉取'),
        content: tr('Move or commit them before pull', '请先移动或提交这些文件，再进行拉取'),
        actions: [{ text: tr('View them', '查看'), run: () => showFiles(tr('Untracked Files', '未跟踪的文件'), error.files ?? []), keepOpen: true }],
      });
    } else if (error && !result.updated.length) {
      notify({ type: 'error', key: 'sync.update', title: failed, content: errorLines(result.errors), actions: compact([openConsoleAction(), result.conflicts.length > 0 && resolveAction(result.conflicts)]) });
    } else {
      notifyUpdate(result, { status: statusOf(result, resolved), project });
      if (result.pendingCommit?.length && hasService('openCommit'))
        notify({
          key: 'sync.pendingCommit',
          title: tr('Pulled changes are waiting to be committed', '拉取的更改等待提交'),
          actions: [{ text: tr('Commit…', '提交…'), run: () => services.openCommit() }],
        });
    }
  } catch (e) {
    notifyError(failed, e, compact([openConsoleAction()]));
  } finally {
    void reloadRepos().catch(() => {});
  }
}

async function showFiles(title: string, files: string[]) {
  const shown = files.slice(0, 30);
  if (files.length > shown.length) shown.push('…');
  await messageBox({ title, message: shown.join('\n'), type: 'warning' });
}
