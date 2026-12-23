/** 回滚更改：预勾选所选文件，可连同已添加文件的磁盘副本一起删除。 */
import { useEffect, useMemo, useState } from 'react';
import { rpc } from '@/api/client';
import type { ChangesSnapshot, CommitItem, FileId, RootError } from '@/api/contract';
import { tr } from '@/i18n';
import { fileKey, reloadChanges, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { useUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { Checkbox, Dialog } from '@/ui';
import { ChangesTree, useChangesTree, type ChangesGroup } from '@/ui/changes';
import { askRemoveEmpty } from './changelists';
import { changelistsOn, listTitle, projectId, useChangelistsOn } from './common';
import { errorText } from './files';
import { changeItem, countLegend, listGroupId } from './groups';
import { changeKey } from './inclusion';
import { Legend } from './Legend';
import { linesOf, toSelection } from './lines';

interface Result {
  keys: Set<string>;
  deleteAdded: boolean;
}

function RollbackDialog({ preselected, listIds, close }: DialogProps<Result> & { preselected: ReadonlySet<string>; listIds: readonly string[] }) {
  const snapshot = useChanges((s) => s.snapshot);
  const withLists = useChangelistsOn();
  const [included, setIncluded] = useState<ReadonlySet<string>>(preselected);
  const [deleteAdded, setDeleteAdded] = useUiState('commit.rollbackDeleteAdded', false);
  const tree = useChangesTree();
  const shown = useMemo(() => snapshot?.changelists.filter((l) => listIds.includes(l.id) && l.changes.length) ?? [], [snapshot, listIds]);
  const groups = useMemo<ChangesGroup[]>(
    () => (withLists ? shown.map((l) => ({ id: listGroupId(l.id), kind: l.active ? 'activeChangelist' : 'changelist', title: listTitle(l), items: l.changes.map((c) => changeItem(c, l.id)) })) : []),
    [shown, withLists],
  );
  const items = useMemo(() => (withLists ? undefined : shown.flatMap((l) => l.changes.map((c) => changeItem(c, l.id)))), [shown, withLists]);
  // 对话框打开期间改动可能消失。
  const alive = useMemo(() => new Set(shown.flatMap((l) => l.changes.map((c) => changeKey(l.id, c)))), [shown]);
  const picked = useMemo(() => new Set([...included].filter((k) => alive.has(k))), [included, alive]);
  const inclusion = useMemo(() => ({ included: picked }), [picked]);
  const hasAdded = shown.some((l) => l.changes.some((c) => c.status === 'added' && picked.has(changeKey(l.id, c))));
  useEffect(() => tree.reset({ included: preselected }), [tree, preselected]);
  return (
    <Dialog
      title={tr('Rollback Changes', '回滚更改')}
      width={600}
      height={460}
      sizeKey="commit.rollback"
      noPadding
      okText={tr('Rollback', '回滚')}
      cancelText={tr('Close', '关闭')}
      okDisabled={!picked.size}
      onOk={() => close({ keys: picked, deleteAdded: deleteAdded && hasAdded })}
      context="rollback"
    >
      <div className="cmt-rollback">
        <div className="cmt-rollback-tree">
          <ChangesTree controller={tree} groups={groups} items={items} inclusion={inclusion} onInclusionChange={setIncluded} autoFocus />
        </div>
        <div className="cmt-rollback-bottom">
          <Checkbox checked={deleteAdded && hasAdded} disabled={!hasAdded} onChange={setDeleteAdded}>
            {tr('Delete local copies of added files', '删除已添加文件的本地副本')}
          </Checkbox>
          <Legend counts={countLegend(snapshot, (k) => picked.has(k))} />
        </div>
      </div>
    </Dialog>
  );
}

/** keys 为预勾选的改动键（changeKey）；空集时展示活动列表且不预勾选。 */
export async function rollbackKeys(keys: ReadonlySet<string>): Promise<void> {
  const snap = useChanges.getState().snapshot;
  if (!snap) return;
  const has = (l: ChangesSnapshot['changelists'][number]) => l.changes.some((c) => keys.has(changeKey(l.id, c)));
  const active = snap.changelists.find((l) => l.active);
  const lists = keys.size ? snap.changelists.filter(has) : active?.changes.length ? [active] : snap.changelists.filter((l) => l.changes.length);
  if (!lists.length) return void notify({ content: tr('No changes to rollback', '没有可回滚的更改') });
  const project = projectId();
  const r = await openDialog(RollbackDialog, { preselected: keys, listIds: lists.map((l) => l.id) });
  if (!r) return;
  try {
    const { items, listIds } = await rollbackItems(project, r.keys);
    await performRollback(project, items, r.deleteAdded, listIds);
  } catch (e) {
    notifyError(tr('Rollback Failed', '回滚失败'), e);
  }
}

/** 同一文件的块分属多个列表而只选了其中一部分时，只回滚所选列表的块。 */
async function rollbackItems(project: string, keys: ReadonlySet<string>): Promise<{ items: CommitItem[]; listIds: string[] }> {
  const snap = useChanges.getState().snapshot!;
  const files = new Map<string, { item: CommitItem; picked: string[]; total: number }>();
  const listIds = new Set<string>();
  for (const l of snap.changelists)
    for (const c of l.changes) {
      const fk = fileKey(c);
      const e = files.get(fk) ?? { item: { root: c.root, path: c.path, ...(c.oldPath ? { oldPath: c.oldPath } : null) }, picked: [], total: 0 };
      e.total++;
      if (keys.has(changeKey(l.id, c))) {
        e.picked.push(l.id);
        listIds.add(l.id);
      }
      files.set(fk, e);
    }
  const items: CommitItem[] = [];
  for (const { item, picked, total } of files.values()) {
    if (!picked.length) continue;
    if (picked.length < total) {
      const { hunks, workHash } = await rpc('changes.hunks', { project, file: { root: item.root, path: item.path } });
      items.push({ ...item, selection: toSelection(linesOf(hunks.filter((h) => picked.includes(h.changelistId))), workHash) });
    } else items.push(item);
  }
  return { items, listIds: [...listIds] };
}

/** 气泡只露出前两行，文件名放在最前。 */
function explain(e: RootError): RootError {
  if (e.reason !== 'wouldOverwrite' || !e.files) return e;
  const n = e.files.length - 10;
  const names = e.files.slice(0, 10).join(', ') + (n > 0 ? tr(` and ${n} more`, ` 以及另外 ${n} 个`) : '');
  const message = tr(`Would overwrite ${names}\nNothing was rolled back in this repository. Move, delete or commit these files first.`, `会覆盖 ${names}\n此仓库未做任何回滚，请先移走、删除或提交这些文件。`);
  return { ...e, message, files: undefined };
}

async function performRollback(project: string, items: CommitItem[], deleteAdded: boolean, listIds: string[] = []): Promise<void> {
  const added = new Set(useChanges.getState().snapshot?.changelists.flatMap((l) => l.changes.filter((c) => c.status === 'added').map(fileKey)));
  const kept: FileId[] = deleteAdded ? [] : items.filter((i) => added.has(fileKey(i))).map((i) => ({ root: i.root, path: i.path }));
  const lost = items.filter((i) => deleteAdded || !added.has(fileKey(i)));
  // IDEA 靠 Local History 兜底；这里先留一份补丁供撤销。补丁生成失败不阻止回滚，只是没有撤销入口。
  const patch = lost.length ? await rpc('patch.create', { project, source: { kind: 'local', items: lost } }).catch(() => null) : null;
  const { errors } = await runTask(tr('Reverting…', '正在回滚…'), () => rpc('changes.rollback', { project, items, deleteAdded }), { cancellable: false });
  await reloadChanges();
  if (errors.length) notify({ type: 'error', title: tr('Rollback Failed', '回滚失败'), content: errorText(errors.map(explain)) });
  else if (patch || kept.length)
    notify({
      title: items.length === 1 ? tr('Rolled back 1 file', '已回滚 1 个文件') : tr(`Rolled back ${items.length} files`, `已回滚 ${items.length} 个文件`),
      key: 'commit.rollback',
      sticky: false,
      actions: [{ text: tr('Undo', '撤销'), run: () => undoRollback(project, patch?.text, kept) }],
    });
  if (listIds.length && changelistsOn()) await askRemoveEmpty(listIds, project);
}

async function undoRollback(project: string, patch: string | undefined, added: FileId[]): Promise<void> {
  try {
    if (added.length) await rpc('changes.addToVcs', { project, files: added, force: true });
    if (patch) {
      const files = await rpc('patch.parse', { project, text: patch });
      const ready = files.filter((f) => f.target).map((f) => ({ index: f.index, target: f.target!, strip: f.strip }));
      const r = await rpc('patch.apply', { project, text: patch, files: ready });
      const failed = files.length - ready.length + r.conflicts.length;
      if (r.errors.length || failed) notify({ type: 'error', title: tr('Some changes could not be restored', '部分更改无法恢复'), content: errorText(r.errors) || r.conflicts.map((c) => c.path).join('\n') });
    }
    await reloadChanges();
  } catch (e) {
    notifyError(tr('Failed to undo rollback', '撤销回滚失败'), e);
  }
}

/** 供其他功能调用。带行选择的条目（差异中的“回滚行”）直接执行，整文件则先弹对话框确认。 */
export async function rollback(items: CommitItem[]): Promise<void> {
  const lines = items.filter((i) => i.selection);
  const whole = new Set(items.filter((i) => !i.selection).map(fileKey));
  try {
    if (lines.length) await performRollback(projectId(), lines, false);
  } catch (e) {
    notifyError(tr('Rollback Failed', '回滚失败'), e);
  }
  if (!whole.size && lines.length) return;
  const snap = useChanges.getState().snapshot;
  await rollbackKeys(new Set(snap?.changelists.flatMap((l) => l.changes.filter((c) => whole.has(fileKey(c))).map((c) => changeKey(l.id, c)))));
}
