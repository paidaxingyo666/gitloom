/** 搁置与贮藏列表。标签内容要等显示过才挂载，因此数据与标签显隐放在组件之外。 */
import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { FileId, Root, ShelvedList, StashEntry } from '@/api/contract';
import { setCommitTabVisible } from '@/app/slots';
import { tr } from '@/i18n';
import { notifyError } from '@/state/notifications';
import { coalesced, currentProject, useProject } from '@/state/project';
import { useSettingsStore } from '@/state/settings';
import { byDate } from './logic';

/** 含已取消搁置与最近删除的，按时间降序。null 表示尚未载入。 */
export const useShelves = create<{ lists: ShelvedList[] | null }>(() => ({ lists: null }));
export const useStashes = create<{ entries: StashEntry[] | null }>(() => ({ entries: null }));

export const shelfById = (id: string) => useShelves.getState().lists?.find((l) => l.id === id);
export const projectId = () => currentProject().id;
export const isCombined = () => useSettingsStore.getState().settings?.git.combinedStashesAndShelves ?? false;

const isCurrent = (project: string) => useProject.getState().project?.id === project;

export const reloadShelves = coalesced(async (project) => {
  const lists = await rpc('shelf.list', { project, includeDeleted: true });
  if (isCurrent(project)) useShelves.setState({ lists: lists.sort(byDate) });
});

/** stash@{n} 是位置性的，任何贮藏操作后都要重新读取。 */
export const reloadStashes = coalesced(async (project) => {
  const entries = await rpc('stash.list', { project });
  if (isCurrent(project)) useStashes.setState({ entries });
});

const loadShelves = () => void reloadShelves().catch((e) => notifyError(tr('Cannot Load Shelves', '无法读取搁置'), e));
const loadStashes = () => void reloadStashes().catch((e) => notifyError(tr('Cannot Load Stashes', '无法读取贮藏'), e));

function updateTabs() {
  const shelves = useShelves.getState().lists;
  const stashes = useStashes.getState().entries;
  // 载入前不改动显隐，避免启动时标签闪现。
  setCommitTabVisible('shelf', !!shelves?.length);
  setCommitTabVisible('stash', isCombined() || !!stashes?.length);
}

export function initStores() {
  updateTabs();
  useShelves.subscribe(updateTabs);
  useStashes.subscribe(updateTabs);
  let combined = isCombined();
  useSettingsStore.subscribe(() => {
    if (combined === isCombined()) return;
    combined = isCombined();
    updateTabs();
  });
  useProject.subscribe((s, prev) => {
    if (s.project?.id !== prev.project?.id) {
      useShelves.setState({ lists: null });
      useStashes.setState({ entries: null });
      files.clear();
      if (s.project) {
        loadShelves();
        loadStashes();
      }
    } else if (s.project && s.project !== prev.project) loadStashes();
  });
  if (useProject.getState().project) {
    loadShelves();
    loadStashes();
  }
  on('shelf.changed', (e) => isCurrent(e.project) && loadShelves());
  let timer: ReturnType<typeof setTimeout> | undefined;
  on('repo.changed', (e) => {
    if (!isCurrent(e.project) || !e.kinds.includes('stash')) return;
    clearTimeout(timer);
    timer = setTimeout(loadStashes, 300);
  });
}

// ── 贮藏中的文件 ──

export type StashFiles = Awaited<ReturnType<typeof readFiles>>;
const readFiles = (root: Root, hash: string) => rpc('stash.files', { root, hash });
const files = new Map<string, Promise<StashFiles>>();
const CACHE = 50;

/** 内容由哈希决定，可以缓存；失败的不留下。 */
export function stashFiles(e: Pick<StashEntry, 'root' | 'hash'>): Promise<StashFiles> {
  const key = `${e.root}\u0000${e.hash}`;
  let p = files.get(key);
  if (!p) {
    p = readFiles(e.root, e.hash);
    files.set(key, p);
    p.catch(() => files.get(key) === p && files.delete(key));
    if (files.size > CACHE) files.delete(files.keys().next().value!);
  }
  return p;
}

export const fileId = (f: FileId): FileId => ({ root: f.root, path: f.path });

/** 待新条目出现在树上后由标签页选中；rename 时随即进入行内重命名。 */
export const useReveal = create<{ target: { kind: 'shelf' | 'stash'; id: string; rename?: boolean } | null }>(() => ({ target: null }));
