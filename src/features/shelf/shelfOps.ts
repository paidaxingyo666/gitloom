/** 搁置的各项操作。界面、快捷键、菜单与拖放共用。 */
import { rpc, toRpcError } from '@/api/client';
import type { Changelist, ChangesSnapshot, CommitItem, FileId, ShelvedChange, ShelvedList } from '@/api/contract';
import { baseName } from '@/app/paths';
import { pickDirectory, pickFiles } from '@/app/pickers';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import { activateToolWindow, setCommitTab, useLayout } from '@/state/layout';
import { notify, notifyError } from '@/state/notifications';
import type { NotificationInput } from '@/state/notifications';
import { useProject } from '@/state/project';
import { getSettings, setUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { confirm, messageBox } from '@/ui';
import { byDate, deletedText } from './logic';
import { errorLines, reportApplied, settle } from './settle';
import { fileId, isCombined, projectId, reloadShelves, shelfById, useReveal, useShelves } from './store';

export const REMOVE_KEY = 'shelf.removeApplied';
/** “从搁置中移除成功应用的文件”，静默取消搁置沿用上次的选择。 */
export const removeApplied = () => getSettings().ui[REMOVE_KEY] === true;
export const setRemoveApplied = (v: boolean) => setUiState(REMOVE_KEY, v);

export const shelfName = (l: Pick<ShelvedList, 'description'>) => l.description.trim() || tr('<empty name>', '<空名称>');

export function showSaved(kind: 'shelf' | 'stash') {
  setCommitTab(kind === 'stash' || isCombined() ? 'stash' : 'shelf');
}

const toItem = (c: { root: string; path: string; oldPath?: string }): CommitItem => ({ root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) });

// ── 搁置 ──

export function shelveError(e: unknown, title = tr('Shelving Failed', '搁置失败')) {
  const err = toRpcError(e);
  const text: NotificationInput = { type: 'error', title, content: err.message };
  if (err.canceled) return;
  if (err.code === 'nothingToShelve') Object.assign(text, { type: 'warning', content: tr('The selected changes affect only directories and no files, so they cannot be shelved', '所选更改仅涉及目录而没有文件，因此无法搁置') });
  else if (err.code === 'unmerged') text.content = tr('Resolve the conflicts before shelving the changes', '请先解决冲突，再搁置更改');
  else if (err.code === 'staleSelection' || err.code === 'fileChanged') text.content = tr('The files were changed in the meantime. Please try again.', '文件在此期间被修改，请重试。');
  else if (err.code === 'pathOccupied') text.content = `${tr('These files are in the place of a deleted or renamed one and would be lost. Select them as well, or move them away first:', '以下文件占用了已删除或重命名的文件的位置，继续会丢失它们。请一并选中，或先移到别处：')}\n${(err.details?.files ?? []).slice(0, 10).join('\n')}`;
  else if (err.code === 'rollbackFailed') {
    text.content = `${tr('The changes were shelved, but some files could not be rolled back:', '更改已搁置，但有些文件未能回滚：')}\n${errorLines(err.details?.errors ?? [])}`;
    text.actions = [{ text: tr('Show Shelf', '显示搁置'), run: () => showSaved('shelf') }];
  }
  notify(text);
}

export interface ShelfPart {
  /** null：不属于任何变更列表。 */
  list: Changelist | null;
  name: string;
  items: CommitItem[];
}

/** 按变更列表拆分；改动分散在多个列表中的文件会出现在每个列表里，由 ownPart 再取各自的块。 */
export function splitByList(items: readonly CommitItem[], snap: ChangesSnapshot | null, defaultName: string): ShelfPart[] {
  const lists = snap?.changelists ?? [];
  const owners = new Map<string, number[]>();
  lists.forEach((l, i) => l.changes.forEach((c) => owners.set(fileKey(c), [...(owners.get(fileKey(c)) ?? []), i])));
  const active = lists.findIndex((l) => l.active);
  const parts = new Map<number, CommitItem[]>();
  for (const i of items) {
    const own = owners.get(fileKey(i));
    // 未版本文件随活动列表走；带行选择的条目是调用方拆好的，不再按列表细分。
    for (const at of !own ? [active] : i.selection ? own.slice(0, 1) : own) parts.set(at, [...(parts.get(at) ?? []), i]);
  }
  return [...parts]
    .sort((a, b) => a[0] - b[0])
    .map(([i, items]) => {
      const list = lists[i] ?? null;
      const name = !list || list.name === 'Changes' ? list?.comment.split('\n')[0].trim() || defaultName : list.name;
      return { list, name, items };
    });
}

/** 部分变更列表：只取文件中属于该列表的块。前一份搁置回滚后行号会变，因此每份开始前重新读取。 */
async function ownPart(project: string, { list, items }: ShelfPart): Promise<CommitItem[]> {
  const partial = new Set(list?.changes.filter((c) => c.partial).map(fileKey));
  return Promise.all(
    items.map(async (i) => {
      if (i.selection || !partial.has(fileKey(i))) return i;
      const { hunks, workHash } = await rpc('changes.hunks', { project, file: fileId(i) });
      const own = hunks.filter((h) => h.changelistId === list!.id);
      if (!own.length || own.length === hunks.length) return i;
      return { ...i, selection: { base: own.map((h) => h.base), work: own.map((h) => h.work), workHash } };
    }),
  );
}

export async function createShelf(items: CommitItem[], description: string, keepLocal: boolean, project = projectId()): Promise<string> {
  const { id } = await runTask(tr('Shelving changes…', '正在搁置更改…'), (taskId) => rpc('shelf.create', { project, items, description, keepLocal, taskId }));
  return id;
}

/** 不弹窗：每个变更列表一份搁置。 */
export async function shelveSilently(items: CommitItem[], keepLocal = false): Promise<void> {
  if (!items.length) return;
  // 逐份搁置期间可能切换项目，始终存进发起时的项目。
  const project = projectId();
  const ids: string[] = [];
  try {
    for (const p of splitByList(items, useChanges.getState().snapshot, tr('Changes', '更改'))) ids.push(await createShelf(await ownPart(project, p), p.name, keepLocal, project));
  } catch (e) {
    shelveError(e);
  }
  await reloadShelves();
  if (!ids.length || project !== useProject.getState().project?.id) return;
  const visible = useLayout.getState().visible.commit && useLayout.getState().commitTab === (isCombined() ? 'stash' : 'shelf');
  notify({ key: 'shelf.shelved', content: tr('Changes shelved successfully', '更改已成功搁置'), actions: visible ? undefined : [{ text: tr('Show Shelf', '显示搁置'), run: () => showSaved('shelf') }], sticky: false });
  useReveal.setState({ target: { kind: 'shelf', id: ids[0], rename: ids.length === 1 && visible } });
}

// ── 取消搁置 ──

export interface UnshelveOptions {
  files?: FileId[];
  /** 缺省放回搁置前所在的列表。 */
  changelist?: string;
  remove: boolean;
}

/** 返回 false 表示用户中止或整体失败，后续的搁置不应继续。 */
export async function unshelve(list: ShelvedList, o: UnshelveOptions, project = projectId()): Promise<boolean> {
  try {
    // 用户可能在合并时整体撤回，所以全部处理完之后才从搁置中移除。
    const r = await runTask(tr('Unshelving changes…', '正在取消搁置更改…'), (taskId) => rpc('shelf.unshelve', { project, id: list.id, files: o.files, changelist: o.changelist, removeApplied: false, taskId }));
    const indexNote = tr('Staged content that differs from the working tree is kept in a separate shelf whose name ends with “(index)”.', '与工作树不同的暂存内容已另存为名称以“(index)”结尾的搁置。');
    const done = await settle(project, r, tr('Unshelve Changes', '取消搁置更改'), indexNote);
    if (done.aborted) return false;
    if (o.remove) {
      const files = done.left.size ? (o.files ?? list.changes.map(fileId)).filter((f) => !done.left.has(fileKey(f))) : o.files;
      if (!files || files.length) await rpc('shelf.markApplied', { project, id: list.id, files });
    }
    reportApplied(done);
    return true;
  } catch (e) {
    notifyError(tr('Unshelve Changes', '取消搁置更改'), e);
    return false;
  } finally {
    await reloadShelves();
  }
}

/** 选中的搁置：整份的 files 为空，只选了其中部分文件的给出文件。 */
export interface ShelfSelection {
  list: ShelvedList;
  files?: ShelvedChange[];
}

export async function unshelveAll(sel: readonly ShelfSelection[], remove: boolean, changelist?: string, project = projectId()): Promise<void> {
  for (const s of sel) if (!(await unshelve(s.list, { files: s.files?.map(fileId), changelist, remove }, project))) return;
}

// ── 删除、恢复 ──

export async function deleteShelves(sel: readonly ShelfSelection[]): Promise<void> {
  const project = projectId();
  await reloadShelves();
  const before = new Set(useShelves.getState().lists?.map((l) => l.id));
  /** 移入“最近删除”后可撤销的条目及其原来的时间。 */
  const undo = new Map<string, number>();
  let error: unknown;
  let done = 0;
  for (const { list, files } of sel) {
    try {
      await rpc('shelf.delete', { project, id: list.id, files: files?.map(fileId), permanent: list.deleted });
      done++;
    } catch (e) {
      error = e;
      break;
    }
    if (list.deleted) continue;
    await reloadShelves();
    // 只删部分文件时，后端把它们拆成一份新的“最近删除”。
    const made = files && useShelves.getState().lists?.find((l) => l.deleted && !before.has(l.id));
    const target = made || (shelfById(list.id)?.deleted ? list : undefined);
    if (target) {
      undo.set(target.id, list.time);
      before.add(target.id);
    }
  }
  await reloadShelves();
  if (error) notifyError(tr('Shelf Error', '搁置错误'), error);
  if (!undo.size) return;
  const ok = sel.slice(0, done);
  const text = deletedText(ok.reduce((n, s) => n + (s.files?.length ?? 0), 0), ok.filter((s) => !s.files).map((s) => shelfName(s.list)));
  notify({
    key: 'shelf.deleted',
    content: tr(`${text} deleted from shelf successfully`, `已从搁置中删除${text}`),
    actions: [{ text: tr('Undo', '撤销'), run: () => undoDelete(project, undo) }],
    sticky: false,
  });
}

async function undoDelete(project: string, items: ReadonlyMap<string, number>) {
  const deleted = new Set((await rpc('shelf.list', { project, includeDeleted: true })).filter((l) => l.deleted).map((l) => l.id));
  let lost = 0;
  for (const [id, time] of items) {
    if (!deleted.has(id)) lost++;
    else await rpc('shelf.restore', { project, id, time }).catch(() => lost++);
  }
  await reloadShelves();
  if (lost)
    notify({
      type: 'warning',
      title: tr('Undo Shelf Deletion', '撤销删除搁置'),
      content: tr(`Cannot fully restore ${lost === 1 ? 'shelved changelist' : `${lost} shelved changelists`} as some files were deleted permanently`, `部分文件已被永久删除，无法完整恢复 ${lost} 份搁置`),
    });
}

export async function restoreShelves(lists: readonly ShelvedList[]): Promise<void> {
  const project = projectId();
  try {
    for (const l of lists) await rpc('shelf.restore', { project, id: l.id });
  } catch (e) {
    notifyError(tr('Restore', '恢复'), e);
  }
  await reloadShelves();
}

export async function renameShelf(list: ShelvedList, description: string): Promise<void> {
  const text = description.trim();
  if (!text || text === list.description) return;
  // 先更新显示，避免提交后短暂闪回旧名称。
  useShelves.setState((s) => ({ lists: s.lists?.map((l) => (l.id === list.id ? { ...l, description: text } : l)) ?? null }));
  try {
    await rpc('shelf.rename', { project: projectId(), id: list.id, description: text });
  } catch (e) {
    notifyError(tr('Shelf Error', '搁置错误'), e);
  }
  await reloadShelves();
}

// ── 补丁 ──

export async function copyShelfAsPatch({ list, files }: ShelfSelection): Promise<void> {
  try {
    const { text } = await rpc('shelf.exportPatch', { project: projectId(), id: list.id, files: files?.map(fileId) });
    await services.copyToClipboard(text);
    notify({ content: tr('Patch copied to clipboard', '补丁已复制到剪贴板') });
  } catch (e) {
    notifyError(tr('Failed to copy the patch', '复制补丁失败'), e);
  }
}

export async function importPatches(from: 'files' | 'directory'): Promise<void> {
  const title = tr('Import Patches', '导入补丁');
  const project = projectId();
  const defaultPath = getSettings().ui['patch.lastApplyDir'] as string | undefined;
  // 系统对话框不能同时选文件和目录，因此分成两个入口。
  const dir = from === 'directory' ? await pickDirectory({ title, defaultPath }) : undefined;
  const chosen = from === 'directory' ? (dir ? [dir] : []) : await pickFiles({ title, defaultPath, filters: [{ name: tr('Patch files', '补丁文件'), extensions: ['patch', 'diff'] }] });
  if (!chosen.length) return;
  try {
    const found = await runTask(title, () => rpc('shelf.findPatches', { paths: chosen }));
    if (!found.length) return void (await messageBox({ title, message: tr('No patches found', '未找到补丁'), type: 'info' }));
    // 与所选完全一致时无需确认；选了目录才会不同。
    const same = found.length === chosen.length && found.every((f) => chosen.includes(f));
    if (!same) {
      const ok = await confirm({
        title,
        message: found.length === 1 ? tr(`Found one patch file (${baseName(found[0])}).\nContinue with import?`, `找到 1 个补丁文件（${baseName(found[0])}）。\n继续导入吗？`) : tr(`Found ${found.length} patch files.\nContinue with import?`, `找到 ${found.length} 个补丁文件。\n继续导入吗？`),
        okText: tr('Yes', '是'),
        cancelText: tr('No', '否'),
      });
      if (!ok) return;
    }
    const r = await runTask(title, (taskId) => rpc('shelf.import', { project, paths: found, taskId }));
    await reloadShelves();
    if (r.errors.length)
      notify({ type: 'error', title: tr('Failed to import some patches', '部分补丁导入失败'), content: r.errors.map((e) => `${baseName(e.path)}: ${e.message}`).join('\n') });
    else if (!r.ids.length) return void (await messageBox({ title, message: tr('No patches found', '未找到补丁'), type: 'info' }));
    if (r.ids.length) {
      const first = [...(useShelves.getState().lists ?? [])].sort(byDate).find((l) => r.ids.includes(l.id));
      useReveal.setState({ target: { kind: 'shelf', id: first?.id ?? r.ids[0] } });
      showSaved('shelf');
    }
  } catch (e) {
    notifyError(title, e);
  }
}

/** 本地改动树里拖来的条目：搁置并回滚；按住复制键则保留本地改动。 */
export function shelveDropped(items: readonly { root: string; path: string; oldPath?: string }[], keepLocal: boolean) {
  activateToolWindow('commit');
  return shelveSilently(items.map(toItem), keepLocal);
}
