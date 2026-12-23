/** 对文件的操作：加入版本控制、删除、忽略、冲突取舍、还原已解决、浏览过多的未跟踪文件。 */
import { useMemo } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { FileId, RootError } from '@/api/contract';
import { rootErrorMessage } from '@/api/errorMessage';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey, reloadChanges, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getRepo, useProject } from '@/state/project';
import { runTask } from '@/state/tasks';
import { Dialog, confirm, openMenuAt, type MenuEntry } from '@/ui';
import { ChangesTree, useChangesTree, useSelectedItems, type ChangeItem, type ChangesNode } from '@/ui/changes';
import { fileId, nameOf, projectId, type ItemData } from './common';

/** 多仓库结果中的错误：标明仓库。 */
export const errorText = (errors: readonly RootError[]) =>
  errors.map((e) => `${errors.length > 1 || useProject.getState().repos.length > 1 ? `${getRepo(e.root)?.name ?? e.root}: ` : ''}${e.reason === 'wouldOverwrite' ? rootErrorMessage(e) : `${e.message}${e.files?.length ? `\n${e.files.join('\n')}` : ''}`}`).join('\n');

const listFiles = (files: readonly FileId[], max = 10) => files.slice(0, max).map((f) => f.path).join('\n') + (files.length > max ? `\n${tr(`and ${files.length - max} more`, `以及另外 ${files.length - max} 个`)}` : '');

export async function addToVcs(files: readonly FileId[], o: { to?: string; ignored?: boolean } = {}): Promise<boolean> {
  if (!files.length) return false;
  const project = projectId();
  if (o.ignored) {
    const ok = await confirm({
      title: tr('Add Ignored Files', '添加已忽略的文件'),
      message: tr(`The following files are ignored by Git:\n${listFiles(files)}\n\nDo you want to add them anyway?`, `以下文件已被 Git 忽略：\n${listFiles(files)}\n\n仍要添加吗？`),
      okText: tr('Add', '添加'),
      type: 'warning',
    });
    if (!ok) return false;
  }
  try {
    await runTask(tr('Adding Files to VCS…', '正在将文件添加到 VCS…'), () => rpc('changes.addToVcs', { project, files: files.map(fileId), to: o.to, force: o.ignored }), { cancellable: false });
    await reloadChanges();
    return true;
  } catch (e) {
    const err = toRpcError(e);
    if (!err.canceled)
      notify({ type: 'error', title: tr('Failed to add files', '无法添加文件'), content: `${tr('The following problems have occurred when adding the files:', '添加文件时出现以下问题：')}\n${err.message}` });
    return false;
  }
}

/** 删除磁盘文件（移到废纸篓/回收站）。 */
export async function deleteFiles(files: readonly FileId[]): Promise<void> {
  if (!files.length) return;
  const ok = await confirm({
    title: tr('Delete', '删除'),
    message:
      files.length === 1
        ? tr(`Delete file "${nameOf(files[0].path)}"?\nIt will be moved to the trash.`, `删除文件“${nameOf(files[0].path)}”？\n文件将移到废纸篓。`)
        : tr(`Delete ${files.length} files?\n${listFiles(files)}\n\nThey will be moved to the trash.`, `删除 ${files.length} 个文件？\n${listFiles(files)}\n\n这些文件将移到废纸篓。`),
    okText: tr('Delete', '删除'),
    type: 'warning',
  });
  if (!ok) return;
  try {
    await rpc('changes.deleteFiles', { files: files.map(fileId) });
    await reloadChanges();
  } catch (e) {
    notifyError(tr('Failed to delete files', '删除文件失败'), e);
  }
}

// ── 忽略 ──

type Target = { label: string; path: string; exists: boolean; kind: 'gitignore' | 'exclude' };

async function writeIgnore(files: readonly FileId[], t: Target) {
  if (!t.exists && t.kind === 'gitignore') {
    const ok = await confirm({
      title: tr('Create .gitignore', '创建 .gitignore'),
      message: tr(`Create .gitignore file in ${files[0].root}?`, `在 ${files[0].root} 中创建 .gitignore 文件？`),
      okText: tr('Create', '创建'),
    });
    if (!ok) return;
  }
  try {
    await rpc('changes.ignore', { files: files.map(fileId), target: t.path });
    await reloadChanges(true);
    if (t.kind === 'gitignore') services.openFile({ ref: { kind: 'worktree', root: files[0].root, path: t.label } });
  } catch (e) {
    notifyError(tr('Failed to update the ignore file', '更新忽略文件失败'), e);
  }
}

const titleOf = (t: Target) => (t.kind === 'exclude' ? tr('Add to .git/info/exclude', '添加到 .git/info/exclude') : tr('Add to .gitignore', '添加到 .gitignore'));

/** 右键菜单中的“添加到 .gitignore”：候选只有一个时直接执行，多个时为子菜单。跨仓库时没有候选。 */
export function ignoreMenu(files: readonly FileId[]): MenuEntry {
  if (!files.length || files.some((f) => f.root !== files[0].root)) return null;
  return {
    text: tr('Add to .gitignore', '添加到 .gitignore'),
    submenu: async () => {
      const targets = await rpc('changes.ignoreTargets', { files: files.map(fileId) });
      return targets.map((t) => ({ text: t.exists || t.kind === 'exclude' ? t.label : titleOf(t), icon: 'ft_gitignore', run: () => writeIgnore(files, t) }));
    },
  };
}

export async function addToIgnore(files: readonly FileId[]): Promise<void> {
  if (!files.length) return;
  if (files.some((f) => f.root !== files[0].root)) return void notify({ type: 'warning', content: tr('Select files from a single repository', '请选择同一仓库中的文件') });
  try {
    const targets = await rpc('changes.ignoreTargets', { files: files.map(fileId) });
    if (targets.length === 1) return await writeIgnore(files, targets[0]);
    openMenuAt(null, [{ header: tr('Add to .gitignore', '添加到 .gitignore') }, ...targets.map((t) => ({ text: t.label, icon: 'ft_gitignore', run: () => writeIgnore(files, t) }))]);
  } catch (e) {
    notifyError(tr('Failed to update the ignore file', '更新忽略文件失败'), e);
  }
}

// ── 冲突 ──

export async function acceptSide(files: readonly FileId[], side: 'yours' | 'theirs'): Promise<void> {
  if (!files.length) return;
  try {
    const r = await runTask(tr('Resolving Conflicts…', '正在解决冲突…'), (taskId) => rpc('conflict.accept', { files: files.map(fileId), side, taskId }));
    const errors = r.errors.filter((e) => e.reason !== 'notConflicted');
    if (errors.length) notify({ type: 'error', title: tr('Failed to resolve conflicts', '解决冲突失败'), content: errorText(errors) });
    await reloadChanges();
  } catch (e) {
    notifyError(tr('Failed to resolve conflicts', '解决冲突失败'), e);
  }
}

export async function revertResolved(files: readonly FileId[]): Promise<void> {
  if (!files.length) return;
  const r = await confirm({
    title: tr('Revert Resolved Files', '还原已解决的文件'),
    message: tr(`Do you want to revert resolved ${files.length === 1 ? 'file' : 'files'}: ${listFiles(files)}?`, `要还原已解决的文件吗：${listFiles(files)}？`),
    // 默认按钮为“否”。
    okText: tr('No', '否'),
    extra: { id: 'yes', text: tr('Yes', '是') },
  });
  if (r !== 'yes') return;
  try {
    const { errors } = await rpc('conflict.restore', { files: files.map(fileId) });
    if (errors.length) notify({ type: 'error', title: tr('Failed to revert resolved files', '还原已解决的文件失败'), content: errorText(errors) });
    await reloadChanges();
  } catch (e) {
    notifyError(tr('Failed to revert resolved files', '还原已解决的文件失败'), e);
  }
}

// ── 浏览全部未跟踪 / 忽略的文件 ──

function BrowseDialog({ kind, close }: DialogProps<void> & { kind: 'unversioned' | 'ignored' }) {
  const files = useChanges((s) => s.snapshot?.[kind]);
  const total = useChanges((s) => (kind === 'unversioned' ? (s.snapshot?.unversionedTotal ?? 0) : (s.snapshot?.ignored.length ?? 0)));
  const items = useMemo<ChangeItem[]>(() => (files ?? []).map((f) => ({ root: f.root, path: f.path, status: kind, data: { kind, listId: '' } satisfies ItemData })), [files, kind]);
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);
  const menu = (e: { x: number; y: number; node: ChangesNode | null }) => {
    const sel = tree.selectedItems();
    if (!sel.length) return;
    openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y, width: 0, height: 0 } as DOMRect, [
      { text: tr('Add to VCS', '添加到 VCS'), icon: 'add', run: () => void addToVcs(sel, { ignored: kind === 'ignored' }) },
      kind === 'unversioned' && ignoreMenu(sel),
      '-',
      { text: tr('Delete…', '删除…'), run: () => deleteFiles(sel) },
    ]);
  };
  return (
    <Dialog
      title={kind === 'ignored' ? tr('Ignored Files', '忽略的文件') : tr('Unversioned Files', '未跟踪的文件')}
      width={700}
      height={500}
      sizeKey="commit.browse"
      noPadding
      cancelText={tr('Close', '关闭')}
      onCancel={() => close()}
      extraButtons={[
        { text: tr('Delete…', '删除…'), disabled: !selected.length, run: () => void deleteFiles(selected) },
        { text: tr('Add to VCS', '添加到 VCS'), disabled: !selected.length, run: () => void addToVcs(selected, { ignored: kind === 'ignored' }) },
      ]}
      footerLeft={total > items.length ? <span className="secondary">{tr(`Showing ${items.length} of ${total} files`, `显示 ${total} 个文件中的 ${items.length} 个`)}</span> : undefined}
    >
      <div className="cmt-browse">
        <ChangesTree controller={tree} items={items} autoFocus onContextMenu={menu} empty={tr('Nothing to show', '没有可显示的内容')} />
      </div>
    </Dialog>
  );
}

export const browseFiles = (kind: 'unversioned' | 'ignored') => void openDialog(BrowseDialog, { kind });

export const uniqueFiles = (files: readonly FileId[]): FileId[] => [...new Map(files.map((f) => [fileKey(f), fileId(f)])).values()];
