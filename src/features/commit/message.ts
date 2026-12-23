/**
 * 提交消息框的状态：来源优先级、随 changelist 切换、MERGE_MSG 与 commit.template 的替换与恢复。
 * 规则见规格 5.5–5.7；编辑器只是它的视图。
 */
import { create } from 'zustand';
import { on, rpc } from '@/api/client';
import type { Changelist, ChangesSnapshot, CommitPreparation } from '@/api/contract';
import { tr } from '@/i18n';
import { useChanges } from '@/state/changes';
import { beforeLeave } from '@/state/leave';
import { notifyError } from '@/state/notifications';
import { coalesced, useProject } from '@/state/project';
import { getSettings, setUiState, useSettingsStore } from '@/state/settings';
import { changelistsOn, isCurrentProject, isDefaultName } from './common';
import { changeKey, isIncluded, useInclusion } from './inclusion';

/** 载入编辑器的消息。disposable：用户没有改动过就不写入历史与 changelist 注释（MERGE_MSG）。 */
export interface LoadedMessage {
  text: string;
  disposable: boolean;
}

interface State {
  text: string;
  loaded: LoadedMessage;
  /** 消息归属的 changelist；暂存区模式或关闭 changelist 时为 null。 */
  listId: string | null;
  pending: string | null;
  template: string | null;
  /** 首次载入完成；之前编辑器只读，避免覆盖用户输入。 */
  ready: boolean;
  /** 修正提交期间不随 changelist 切换。 */
  frozen: boolean;
}

const EMPTY: LoadedMessage = { text: '', disposable: false };
const initial: State = { text: '', loaded: EMPTY, listId: null, pending: null, template: null, ready: false, frozen: false };
export const useMessage = create<State>(() => initial);
export const useCommitInfo = create<{ info: CommitPreparation | null }>(() => ({ info: null }));

export function pickMessage(o: { pending: string | null; template: string | null; list: Pick<Changelist, 'name' | 'comment'> | null; stored?: string }): LoadedMessage {
  if (o.pending) return { text: o.pending, disposable: true };
  if (o.template) return { text: o.template, disposable: false };
  const comment = o.list ? o.list.comment : (o.stored ?? '');
  if (comment.trim()) return { text: comment, disposable: false };
  return { text: o.list && !isDefaultName(o.list.name) ? o.list.name : '', disposable: false };
}

/** 当前 changelist：第一个勾选改动所在的列表，没有则为活动列表。 */
export function currentList(snap: ChangesSnapshot | null, s: Pick<ReturnType<typeof useInclusion.getState>, 'included' | 'partial'> = useInclusion.getState()): Changelist | null {
  if (!snap) return null;
  return snap.changelists.find((l) => l.changes.some((c) => isIncluded(changeKey(l.id, c), s))) ?? snap.changelists.find((l) => l.active) ?? null;
}

const untouched = (s: State) => s.loaded.disposable && s.loaded.text.trim() === s.text.trim();
const storeKey = () => `commit.lastMessage.${useProject.getState().project?.path ?? ''}`;
const storedMessage = () => (getSettings().ui[storeKey()] as string | undefined) ?? '';

/** 已交给后端、但快照可能还没跟上的注释；切回该列表时以它为准，否则会取到旧草稿并把它存回去。 */
const drafts = new Map<string, string>();
const commentOf = (l: Changelist) => drafts.get(l.id) ?? l.comment;

/** 把草稿存到所属 changelist 的注释（或工程级存储）。 */
export async function saveDraft(listId: string | null, text: string): Promise<void> {
  if (listId === null) {
    if (storedMessage() !== text) setUiState(storeKey(), text);
    return;
  }
  const project = useProject.getState().project;
  const list = useChanges.getState().snapshot?.changelists.find((l) => l.id === listId);
  if (!project || !list || commentOf(list) === text || !changelistsOn()) return;
  drafts.set(listId, text);
  try {
    await rpc('changes.editList', { project: project.id, id: listId, name: list.name, comment: text });
  } catch (e) {
    if (drafts.get(listId) === text) drafts.delete(listId);
    throw e;
  }
}

let draftTimer: ReturnType<typeof setTimeout> | undefined;
/** 列表切换、离开项目等之前先写完上一份草稿。 */
export async function flushDraft(): Promise<void> {
  clearTimeout(draftTimer);
  const s = useMessage.getState();
  if (s.ready && !s.frozen && !untouched(s)) await saveDraft(s.listId, s.text).catch((e) => notifyError(tr('Failed to save the commit message', '保存提交消息失败'), e));
}

/** 用户输入。 */
export function typeMessage(text: string) {
  useMessage.setState({ text });
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => void flushDraft(), 1500);
}

export const loadMessage = (m: LoadedMessage) => useMessage.setState({ text: m.text, loaded: m });

export function saveToHistory(text: string): Promise<unknown> {
  const project = useProject.getState().project;
  if (!project || !text.trim()) return Promise.resolve();
  return rpc('commit.saveMessage', { project: project.id, message: text }).then(reloadHistory);
}

/** 历史消息，最新的在前；为空时历史按钮置灰。 */
export const useHistory = create<{ messages: string[] }>(() => ({ messages: [] }));
export async function reloadHistory(): Promise<void> {
  const project = useProject.getState().project;
  if (!project) return;
  const messages = await rpc('commit.messages', { project: project.id });
  if (isCurrentProject(project.id)) useHistory.setState({ messages });
}

function sources() {
  const info = useCommitInfo.getState().info!;
  const lists = changelistsOn();
  const list = lists ? currentList(useChanges.getState().snapshot) : null;
  return {
    pending: info.roots.length === 1 ? info.roots[0].pendingMessage : null,
    template: info.roots.map((r) => r.template).find(Boolean) ?? null,
    list: list && { ...list, comment: commentOf(list) },
    stored: lists ? undefined : storedMessage(),
  };
}

/** 依据最新的仓库信息、改动与勾选更新消息框。 */
export function syncMessage() {
  if (!useCommitInfo.getState().info || !useChanges.getState().snapshot) return;
  const src = sources();
  const listId = src.list?.id ?? null;
  const s = useMessage.getState();
  const base = { pending: src.pending, template: src.template };
  if (!s.ready) {
    const m = pickMessage(src);
    useMessage.setState({ ...base, listId, ready: true, text: m.text, loaded: m });
    return;
  }
  if (s.frozen) return;
  if (listId !== s.listId) {
    void flushDraft();
    const m = pickMessage(src);
    useMessage.setState({ ...base, listId, text: m.text, loaded: m });
    return;
  }
  if (src.pending !== s.pending) {
    if (src.pending) {
      void flushDraft();
      useMessage.setState({ ...base, text: src.pending, loaded: { text: src.pending, disposable: true } });
    } else {
      const m = untouched(s) ? pickMessage({ ...src, template: null }) : null;
      useMessage.setState({ ...base, ...(m ? { text: m.text, loaded: m } : null) });
    }
    return;
  }
  if (src.template !== s.template) {
    useMessage.setState(base);
    if (src.template && !src.pending && !getSettings().commit.clearInitialMessage) {
      if (s.text.trim() !== src.template.trim()) void saveToHistory(s.text).catch(() => {});
      loadMessage({ text: src.template, disposable: false });
    }
  }
}

/** 提交成功后：按设置清空，或重新按来源载入（上一次的消息因此会留下）。调用前须已刷新快照与仓库信息。 */
export function messageAfterCommit(message: string) {
  clearTimeout(draftTimer);
  const s = useMessage.getState();
  const clear = getSettings().commit.clearInitialMessage;
  // 后端已更新 changelist 注释；暂存区模式的消息由前端保存。
  drafts.clear();
  if (s.listId === null && (clear || !untouched(s))) void saveDraft(null, clear ? '' : message).catch(() => {});
  const src = sources();
  const listId = src.list?.id ?? null;
  const same = listId === s.listId;
  if (clear && same) void saveDraft(listId, '').catch(() => {});
  const m = clear && same ? EMPTY : pickMessage(src);
  useMessage.setState({ frozen: false, pending: src.pending, template: src.template, listId, text: m.text, loaded: m });
}

/** 提交、修正期间冻结：快照变化不再切换消息。解冻后按最新状态核对一次。 */
export function freezeMessage(frozen: boolean) {
  useMessage.setState({ frozen });
  if (!frozen) syncMessage();
}

/** 在别处编辑了某个 changelist 的注释：若它正显示在消息框里则同步。 */
export function commentEdited(listId: string, comment: string) {
  drafts.delete(listId);
  const s = useMessage.getState();
  if (s.listId !== listId || s.frozen || comment === s.text) return;
  clearTimeout(draftTimer);
  loadMessage({ text: comment, disposable: false });
}

/** 重新读取身份、模板、MERGE_MSG 等。 */
export const reloadCommitInfo = coalesced(async (project) => {
  const [info] = await Promise.all([rpc('commit.prepare', { project }), reloadHistory()]);
  if (isCurrentProject(project)) useCommitInfo.setState({ info });
});

const refreshInfo = () => void reloadCommitInfo().catch((e) => notifyError(tr('Failed to read repository information', '读取仓库信息失败'), e));

export function initMessage() {
  const reset = () => {
    clearTimeout(draftTimer);
    drafts.clear();
    useMessage.setState(initial);
    useCommitInfo.setState({ info: null });
    useHistory.setState({ messages: [] });
  };
  useProject.subscribe((s, prev) => {
    if (s.project?.id === prev.project?.id) {
      if (s.project && s.project.roots !== prev.project?.roots) refreshInfo();
      return;
    }
    reset();
    if (s.project) refreshInfo();
  });
  on('repo.changed', (e) => {
    if (isCurrentProject(e.project) && e.kinds.some((k) => k === 'head' || k === 'state' || k === 'config')) refreshInfo();
  });
  // 模板文件通常在仓库之外，不在监听范围内，窗口重新激活时核对。
  window.addEventListener('focus', refreshInfo);
  window.addEventListener('pagehide', () => void flushDraft());
  beforeLeave(async () => {
    await flushDraft();
    return true;
  });
  useCommitInfo.subscribe(syncMessage);
  useChanges.subscribe((s, prev) => {
    if (s.snapshot === prev.snapshot) return;
    for (const l of s.snapshot?.changelists ?? []) if (drafts.get(l.id) === l.comment) drafts.delete(l.id);
    syncMessage();
  });
  useInclusion.subscribe(syncMessage);
  useSettingsStore.subscribe((s, prev) => {
    if (s.settings?.git.stagingAreaEnabled !== prev.settings?.git.stagingAreaEnabled || s.settings?.changes.changelistsEnabled !== prev.settings?.changes.changelistsEnabled) syncMessage();
  });
}
