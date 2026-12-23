/** 删除分支与标签，以及删除后的恢复入口。 */
import { useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Hash, LogRow, RepoInfo, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationAction } from '@/state/notifications';
import { getRepo, reloadRepos, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { Checkbox, Dialog, Select, confirm } from '@/ui';
import './branches.css';
import { CommitTable } from './CommitTable';
import { errorText } from './execute';
import { rangeCommits } from './logView';
import { joinLimited } from './names';
import { branchOf, isProtected, localBranch, reposOf, rootsWith, shortRemoteName } from './refs';

interface Deleted {
  root: Root;
  name: string;
  hash: string;
  upstream?: string;
  merged: boolean;
  base?: string;
}
interface Unmerged {
  root: Root;
  base: string;
  commits: LogRow[];
}

async function restoreBranches(items: Deleted[]) {
  const names = [...new Set(items.map((i) => i.name))].join(', ');
  try {
    await runTask(tr(`Restoring Branch ${names}…`, `正在恢复分支 ${names}…`), () => rpc('branch.restore', { items: items.map(({ root, name, hash, upstream }) => ({ root, name, hash, upstream })) }), { cancellable: false });
    await reloadRepos();
    notify({ content: tr(`Restored branch ${names}`, `已恢复分支 ${names}`) });
  } catch (e) {
    notifyError(tr(`Could not Restore ${names}`, `无法恢复 ${names}`), e);
  }
}

function UnmergedDialog({ name, items, close }: { name: string; items: Unmerged[] } & DialogProps<'restore'>) {
  const [index, setIndex] = useState(0);
  const item = items[index];
  return (
    <Dialog
      title={tr('Branch Was Not Fully Merged', '分支未完全合并')}
      width={760}
      height={460}
      sizeKey="branches.unmerged"
      cancelText={tr('Cancel', '取消')}
      leftButtons={[{ text: tr('Restore', '恢复'), run: () => close('restore') }]}
    >
      <div className="br-form br-fill">
        <div className="selectable">
          {tr(`The branch ${name} was not fully merged to ${item.base}.`, `分支 ${name} 未完全合并到 ${item.base}。`)}
          <br />
          {tr('Below is the list of unmerged commits.', '以下是未合并的提交。')}
        </div>
        {items.length > 1 && (
          <div className="br-row">
            <span>{tr('Repository:', '仓库:')}</span>
            <Select value={index} onChange={setIndex} options={items.map((i, n) => ({ value: n, label: getRepo(i.root)?.name ?? i.root }))} aria-label={tr('Repository:', '仓库:')} />
          </div>
        )}
        <div className="br-box br-grow">
          <CommitTable
            key={index}
            source={item.commits}
            storageKey="branches.unmergedColumns"
            label={tr('Unmerged commits', '未合并的提交')}
            onActivate={(i) => hasService('showCommitDiff') && services.showCommitDiff(item.root, item.commits[i].hash)}
          />
        </div>
      </div>
    </Dialog>
  );
}

/** 删除后分支已不可达，未合并的提交必须在强制删除之前取出。 */
async function collectUnmerged(repos: RepoInfo[], name: string): Promise<Unmerged[]> {
  const out: Unmerged[] = [];
  for (const r of repos) {
    const t = localBranch(r, name)?.tracking;
    const base = t && !t.gone ? t.upstream : (branchOf(r) ?? 'HEAD');
    const commits = await rangeCommits(r.root, base, `refs/heads/${name}`);
    if (commits.length) out.push({ root: r.root, base, commits });
  }
  return out;
}

/** 有上游、没有别的本地分支跟踪它、且不受保护时，才提供删除跟踪分支。 */
function trackedToDelete(items: Deleted[]): string | null {
  const upstreams = new Set(items.map((i) => i.upstream));
  const [up] = upstreams;
  if (upstreams.size !== 1 || !up) return null;
  const repos = reposOf(items.map((i) => i.root));
  if (repos.some((r) => !r.remoteBranches.some((b) => b.name === up) || r.localBranches.some((b) => b.tracking?.upstream === up))) return null;
  return isProtected(shortRemoteName(repos.map((r) => r.root), up)) ? null : up;
}

/** 删除本地分支，未合并也直接删除，由通知中的“恢复”兜底。返回是否成功。 */
export async function deleteLocalBranch(roots: Root[], name: string): Promise<boolean> {
  const repos = reposOf(roots).filter((r) => localBranch(r, name) && branchOf(r) !== name);
  if (!repos.length) return false;
  const targets = repos.map((r) => r.root);
  const failure = tr(`Branch ${name} wasn't deleted`, `未删除分支 ${name}`);
  try {
    const { result, unmerged } = await runTask(
      tr(`Deleting branch ${name}…`, `正在删除分支 ${name}…`),
      async () => {
        try {
          return { result: await rpc('branch.delete', { roots: targets, name, force: false }), unmerged: [] };
        } catch (e) {
          if ((e as { code?: string }).code !== 'notFullyMerged') throw e;
        }
        // 取不到提交列表不应阻止删除，只是没有“查看提交”。
        const unmerged = await collectUnmerged(repos, name).catch(() => []);
        return { result: await rpc('branch.delete', { roots: targets, name, force: true }), unmerged };
      },
      { cancellable: false },
    );
    await reloadRepos();
    const deleted = result.deleted.map((d) => ({ ...d, name }));
    if (result.errors.length) {
      const message = errorText(result.errors);
      if (!deleted.length) {
        notify({ type: 'error', title: failure, content: message });
        return false;
      }
      const ok = await confirm({
        type: 'error',
        title: failure,
        message: [
          message,
          tr(`However, branch deletion has succeeded for the following ${deleted.length > 1 ? 'repositories' : 'repository'}:`, '但是，以下仓库中的分支已删除：'),
          deleted.map((d) => getRepo(d.root)?.name ?? d.root).join('\n'),
          tr(`You may rollback (recreate ${name} in these roots) not to let branches diverge.`, `你可以回滚（在这些根中重新创建 ${name}），避免各仓库的分支不一致。`),
        ].join('\n\n'),
        okText: tr('Rollback', '回滚'),
        cancelText: tr("Don't Rollback", '不回滚'),
      });
      if (ok) await restoreBranches(deleted);
      return false;
    }
    notifyDeleted(name, deleted, unmerged);
    return true;
  } catch (e) {
    notifyError(failure, e);
    return false;
  }
}

function notifyDeleted(name: string, deleted: Deleted[], unmerged: Unmerged[]) {
  const actions: NotificationAction[] = [{ text: tr('Restore', '恢复'), run: () => restoreBranches(deleted) }];
  if (unmerged.length)
    actions.push({
      text: tr('View Commits', '查看提交'),
      keepOpen: true,
      run: async () => {
        if (await openDialog(UnmergedDialog, { name, items: unmerged })) await restoreBranches(deleted);
      },
    });
  const tracked = trackedToDelete(deleted);
  if (tracked) actions.push({ text: tr('Delete Tracked Branch', '删除跟踪的分支'), keepOpen: true, run: async () => void (await deleteRemoteBranches(deleted.map((d) => d.root), [tracked])) });
  notify({
    title: tr(`Deleted Branch: ${name}`, `已删除分支: ${name}`),
    content: deleted.some((d) => !d.merged) ? tr('Unmerged commits were discarded', '未合并的提交已被丢弃') : undefined,
    actions,
  });
}

/** 批量清理后的汇总通知，可一次全部恢复。 */
export const announceDeleted = (deleted: Deleted[]) =>
  notify({
    title: deleted.length === 1 ? tr(`Deleted Branch: ${deleted[0].name}`, `已删除分支: ${deleted[0].name}`) : tr(`Deleted ${deleted.length} branches`, `已删除 ${deleted.length} 个分支`),
    content: joinLimited(deleted.map((d) => d.name), 10),
    actions: [{ text: tr('Restore', '恢复'), run: () => restoreBranches(deleted) }],
  });

function DeleteRemoteDialog({ names, tracking, close }: { names: string[]; tracking: string[] } & DialogProps<{ local: boolean }>) {
  const [local, setLocal] = useState(false);
  const many = names.length > 1;
  return (
    <Dialog
      title={many ? tr('Delete Remote Branches', '删除远程分支') : tr('Delete Remote Branch', '删除远程分支')}
      width={440}
      okText={many ? tr('Delete All', '全部删除') : tr('Delete', '删除')}
      onOk={() => close({ local })}
    >
      <div className="br-form">
        <div className="selectable br-wrap">
          {many ? tr('Delete remote branches', '删除远程分支') : tr('Delete remote branch', '删除远程分支')} {names.map((n, i) => <span key={n}>{i > 0 && ', '}<b>{n}</b></span>)}
          {tr('?', '？')}
        </div>
        {tracking.length > 0 && (
          <Checkbox checked={local} onChange={setLocal}>
            {tracking.length === 1 ? tr(`Delete tracking local branch ${tracking[0]} as well`, `同时删除跟踪的本地分支 ${tracking[0]}`) : tr('Delete tracking local branches:', '删除跟踪的本地分支:')}
          </Checkbox>
        )}
        {tracking.length > 1 && <div className="br-indent selectable">{tracking.map((t) => <div key={t}>{t}</div>)}</div>}
      </div>
    </Dialog>
  );
}

/** 确认后删除远程分支；勾选时一并删除跟踪它的本地分支（当前分支除外）。 */
export async function deleteRemoteBranches(roots: Root[], names: string[]): Promise<boolean> {
  const repos = reposOf(roots);
  const trackingOf = (name: string) => [...new Set(repos.flatMap((r) => r.localBranches.filter((b) => b.tracking?.upstream === name && b.name !== branchOf(r)).map((b) => b.name)))];
  const answer = await openDialog(DeleteRemoteDialog, { names, tracking: [...new Set(names.flatMap(trackingOf))] });
  if (!answer) return false;
  let ok = true;
  const local: Deleted[] = [];
  const deleted: string[] = [];
  for (const name of names) {
    const failure = tr(`Failed to delete remote branch ${name}`, `删除远程分支 ${name} 失败`);
    try {
      const r = await runTask(tr(`Deleting ${name}`, `正在删除 ${name}`), (taskId) =>
        rpc('branch.deleteRemote', { roots: rootsWith(roots, 'remote', name), remoteBranch: name, deleteTracking: answer.local ? trackingOf(name) : undefined, taskId }),
      );
      local.push(...(r.deletedLocal ?? []));
      if (r.errors.length) {
        ok = false;
        notify({ type: 'error', title: failure, content: errorText(r.errors) });
      } else deleted.push(name);
    } catch (e) {
      ok = false;
      notifyError(failure, e);
    }
  }
  await reloadRepos();
  if (deleted.length) {
    const locals = [...new Set(local.map((l) => l.name))].join(', ');
    notify({
      title: deleted.length === 1 ? tr(`Deleted remote branch ${deleted[0]}`, `已删除远程分支 ${deleted[0]}`) : tr(`Deleted remote branches: ${deleted.join(', ')}`, `已删除远程分支: ${deleted.join(', ')}`),
      content: locals ? tr(`Also deleted local ${local.length === 1 ? 'branch' : 'branches'}: ${locals}`, `同时删除了本地分支: ${locals}`) : undefined,
      actions: local.length ? [{ text: tr('Restore Local Branch', '恢复本地分支'), run: () => restoreBranches(local) }] : undefined,
    });
  }
  return ok;
}

// ── 标签 ──

async function restoreTag(name: string, items: { root: Root; hash: string }[]) {
  try {
    for (const i of items) await rpc('tag.create', { root: i.root, name, target: i.hash });
    await reloadRepos();
    notify({ content: tr(`Restored tag ${name}`, `已恢复标记 ${name}`) });
  } catch (e) {
    notifyError(tr(`Could not Restore ${name}`, `无法恢复 ${name}`), e);
  }
}

export async function deleteTag(roots: Root[], name: string): Promise<boolean> {
  const failure = tr(`Tag ${name} wasn't deleted`, `未删除标记 ${name}`);
  try {
    const r = await runTask(tr(`Deleting tag ${name}…`, `正在删除标记 ${name}…`), () => rpc('tag.delete', { roots: rootsWith(roots, 'tag', name), name }), { cancellable: false });
    await reloadRepos();
    if (r.errors.length) {
      if (!r.deleted.length) {
        notify({ type: 'error', title: failure, content: errorText(r.errors) });
        return false;
      }
      const ok = await confirm({
        type: 'error',
        title: failure,
        message: [
          errorText(r.errors),
          tr('However, tag deletion has succeeded for the following repositories:', '但是，以下仓库中的标记已删除：'),
          r.deleted.map((d) => getRepo(d.root)?.name ?? d.root).join('\n'),
          tr(`You may rollback (recreate ${name} in these roots) not to let tags diverge.`, `你可以回滚（在这些根中重新创建 ${name}），避免各仓库的标记不一致。`),
        ].join('\n\n'),
        okText: tr('Rollback', '回滚'),
        cancelText: tr("Don't Rollback", '不回滚'),
      });
      if (ok) await restoreTag(name, r.deleted);
      return false;
    }
    const remotes = r.deleted.flatMap((d) => (getRepo(d.root)?.remotes ?? []).map((m) => ({ root: d.root, remote: m.name, expected: d.hash })));
    const actions: NotificationAction[] = [{ text: tr('Restore', '恢复'), run: () => restoreTag(name, r.deleted) }];
    if (remotes.length) actions.push({ text: remotes.length > 1 ? tr('Delete on Remotes', '在远程上删除') : tr('Delete on Remote', '在远程上删除'), run: () => deleteRemoteTag(name, remotes) });
    notify({ title: tr(`Deleted Tag: ${name}`, `已删除标记: ${name}`), actions });
    return true;
  } catch (e) {
    notifyError(failure, e);
    return false;
  }
}

interface TagRemote {
  root: Root;
  remote: string;
}
const remoteLabel = (t: TagRemote) => (useProject.getState().repos.length > 1 ? `${t.remote} (${getRepo(t.root)?.name ?? t.root})` : t.remote);

async function deleteRemoteTag(name: string, remotes: (TagRemote & { expected: Hash })[]) {
  const deleted: TagRemote[] = [];
  const absent: TagRemote[] = [];
  for (const t of remotes) {
    try {
      await runTask(tr(`Deleting tag ${name} on ${t.remote}…`, `正在 ${t.remote} 上删除标记 ${name}…`), (taskId) => rpc('tag.push', { ...t, name, delete: true, taskId }));
      deleted.push(t);
    } catch (e) {
      const err = toRpcError(e);
      const title = tr(`Failed to delete tag ${name} on ${remoteLabel(t)}`, `在 ${remoteLabel(t)} 上删除标记 ${name} 失败`);
      if (err.code === 'tagNotOnRemote') absent.push(t);
      else if (err.code === 'rejected' && err.message === 'stale info')
        notify({ type: 'error', title, content: tr('The tag on the remote differs from the deleted local tag.', '远程上的标记与已删除的本地标记不同。') });
      else notifyError(title, e);
    }
  }
  const s = (n: TagRemote[]) => (n.length > 1 ? 's' : '');
  if (deleted.length) notify({ title: tr(`Deleted Tag on Remote${s(deleted)}: ${name}`, `已在远程上删除标记: ${name}`), content: deleted.map(remoteLabel).join(', ') });
  if (absent.length) notify({ title: tr(`Tag Doesn't Exist on Remote${s(absent)}: ${name}`, `远程上不存在标记: ${name}`), content: absent.map(remoteLabel).join(', ') });
}

export async function pushTag(t: TagRemote, name: string) {
  try {
    await runTask(tr(`Pushing tag ${name}…`, `正在推送标记 ${name}…`), (taskId) => rpc('tag.push', { ...t, name, taskId }));
    notify({ content: tr(`Pushed tag ${name} to ${remoteLabel(t)}`, `已将标记 ${name} 推送到 ${remoteLabel(t)}`) });
  } catch (e) {
    notifyError(tr(`Failed to push tag ${name} to ${remoteLabel(t)}`, `无法将标记 ${name} 推送到 ${remoteLabel(t)}`), e);
  }
}
