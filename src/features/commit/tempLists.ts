/**
 * 拣选、还原停在冲突处时的临时变更列表（设置“自动创建变更列表”）：
 * 以提交消息命名并设为活动，已干净合入的改动移入其中；操作结束后恢复原来的活动列表，空的临时列表随之删除。
 */
import { rpc, toRpcError } from '@/api/client';
import type { RepoInfo, Root } from '@/api/contract';
import { reloadChanges, useChanges } from '@/state/changes';
import { useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { notifyError } from '@/state/notifications';
import { tr } from '@/i18n';
import { activeList, changelistsOn, isCurrentProject, oneLine, uniqueName } from './common';

type Temp = { id: string; previous: string };

// 记在设置里：操作进行中重启应用后仍能恢复。
const keyOf = (root: Root) => `commit.tempList.${root}`;
const stored = (root: Root) => getSettings().ui[keyOf(root)] as Temp | null | undefined;
const picking = (r: RepoInfo | undefined) => r?.state === 'cherryPicking' || r?.state === 'reverting';

let queue: Promise<void> = Promise.resolve();
/** 等已排队的建立、收尾完成。 */
export const tempListsSettled = () => queue;
function enqueue(fn: () => Promise<void>) {
  queue = queue.then(fn).catch((e) => void notifyError(tr('Changelist Operation Failed', '变更列表操作失败'), e));
}

async function begin(project: string, root: Root) {
  if (!isCurrentProject(project) || !changelistsOn() || !getSettings().changes.createChangelistsAutomatically || stored(root)) return;
  await reloadChanges();
  const snap = useChanges.getState().snapshot;
  const active = activeList(snap);
  if (!snap || !active) return;
  const info = await rpc('commit.prepare', { project });
  const message = info.roots.find((r) => r.root === root)?.pendingMessage?.trim() ?? '';
  const name = uniqueName(oneLine(message.split('\n')[0], 100) || tr('Changes from conflict', '冲突产生的更改'), snap.changelists.map((l) => l.name));
  const { id } = await rpc('changes.createList', { project, name, comment: message, active: true });
  setUiState(keyOf(root), { id, previous: active.id } satisfies Temp);
  // 暂存区与 HEAD 不同就无法开始拣选，因此此时已暂存的都来自正在应用的提交。
  const items = (await rpc('stage.status', { project })).find((s) => s.root === root)?.staged.map((c) => ({ root, path: c.path })) ?? [];
  if (items.length) await rpc('changes.move', { project, items, to: id });
  await reloadChanges();
}

async function end(project: string, root: Root) {
  const t = stored(root);
  if (!t || !isCurrentProject(project)) return;
  setUiState(keyOf(root), null);
  await reloadChanges(true);
  const lists = useChanges.getState().snapshot?.changelists ?? [];
  const own = lists.find((l) => l.id === t.id);
  if (!own) return;
  const back = lists.find((l) => l.id === t.previous) ?? lists.find((l) => l !== own);
  if (own.active && back) await rpc('changes.setActiveList', { project, id: back.id });
  if (!own.changes.length && back)
    await rpc('changes.deleteList', { project, id: t.id }).catch((e) => {
      // 设置为自动移除空列表时后端已经删掉。
      if (toRpcError(e).code !== 'notFound') throw e;
    });
  await reloadChanges();
}

export function initTempLists() {
  useProject.subscribe((s, prev) => {
    if (!s.project || s.repos === prev.repos) return;
    const { id } = s.project;
    for (const r of s.repos) {
      const now = picking(r);
      // 首次载入时也核对：上次退出前的操作可能已在别处结束。
      const before = picking(prev.repos.find((x) => x.root === r.root));
      if (now && !before) enqueue(() => begin(id, r.root));
      else if (!now && (before || stored(r.root))) enqueue(() => end(id, r.root));
    }
  });
}
