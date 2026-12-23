/** changelist 的新建、编辑、删除、设为活动、移动与选择。 */
import { useMemo, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Changelist, FileId } from '@/api/contract';
import { tr } from '@/i18n';
import { reloadChanges, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { getSettings, patchSettings, setUiState } from '@/state/settings';
import { Badge, Checkbox, ComboBox, Dialog, TextArea, TextField, choose, confirm } from '@/ui';
import { itemNodeId, type ChangeItem } from '@/ui/changes';
import { activeList, dataOf, fileId, isCurrentProject, isDefaultName, listTitle, projectId, uniqueName } from './common';
import { listGroupId } from './groups';
import { changeKey } from './inclusion';
import { commentEdited } from './message';
import { listTree } from './view';

const lists = () => useChanges.getState().snapshot?.changelists ?? [];
const nonEmpty = (l: Changelist) => l.changes.length > 0;
const LAST_ACTIVE = 'commit.newListActive';

interface ListForm {
  name: string;
  comment: string;
  active: boolean;
}

function EditListDialog({ title, initial, list, close }: DialogProps<ListForm> & { title: string; initial: ListForm; list?: Changelist }) {
  const [name, setName] = useState(initial.name);
  const [comment, setComment] = useState(initial.comment);
  const [active, setActive] = useState(initial.active);
  const taken = lists().some((l) => l.id !== list?.id && (l.name === name.trim() || listTitle(l) === name.trim()));
  const error = !name.trim()
    ? tr('Cannot create new changelist with empty name', '变更列表名称不能为空')
    : taken
      ? list
        ? tr(`A changelist named '${name.trim()}' already exists`, `已存在名为“${name.trim()}”的变更列表`)
        : tr('A changelist with that name already exists', '已存在同名的变更列表')
      : undefined;
  return (
    <Dialog title={title} width={500} sizeKey="commit.changelist" minHeight={230} okDisabled={!!error} okTooltip={error} onOk={() => close({ name: name.trim(), comment, active })}>
      <div className="cmt-form">
        <label>
          <span>{tr('Name:', '名称：')}</span>
          <TextField value={name} onChange={setName} error={error} autoFocus selectOnFocus />
        </label>
        <label className="cmt-form-top">
          <span>{tr('Comment:', '注释：')}</span>
          <TextArea value={comment} onChange={setComment} rows={4} />
        </label>
        <Checkbox checked={active} onChange={setActive} disabled={list?.active}>
          {tr('Set active', '设为活动列表')}
        </Checkbox>
      </div>
    </Dialog>
  );
}

const fail = (e: unknown) => {
  const err = toRpcError(e);
  if (err.code === 'duplicateName') notify({ type: 'error', title: tr('A changelist with that name already exists', '已存在同名的变更列表') });
  else notifyError(tr('Changelist Operation Failed', '变更列表操作失败'), e);
};

/** 新建并返回 id；取消返回 undefined。 */
export async function newChangelist(defaultName = tr('New changelist', '新变更列表')): Promise<string | undefined> {
  const project = projectId();
  const r = await openDialog(EditListDialog, {
    title: tr('New Changelist', '新建变更列表'),
    initial: { name: uniqueName(defaultName, lists().map((l) => l.name)), comment: '', active: getSettings().ui[LAST_ACTIVE] === true },
  });
  if (!r) return;
  setUiState(LAST_ACTIVE, r.active);
  return createList(project, r);
}

async function createList(project: string, r: ListForm): Promise<string | undefined> {
  const old = activeList(useChanges.getState().snapshot);
  try {
    const { id } = await rpc('changes.createList', { project, name: r.name, comment: r.comment, active: r.active });
    await reloadChanges();
    if (r.active && old) await askRemoveEmpty([old.id], project);
    return id;
  } catch (e) {
    fail(e);
  }
}

export async function editChangelist(id: string): Promise<void> {
  const l = lists().find((x) => x.id === id);
  if (!l) return;
  const project = projectId();
  const r = await openDialog(EditListDialog, { title: tr('Edit Changelist', '编辑变更列表'), list: l, initial: { name: listTitle(l), comment: l.comment, active: l.active } });
  if (!r) return;
  // 没有改名时保留存储的英文默认名。
  const name = r.name === listTitle(l) ? l.name : r.name;
  try {
    await rpc('changes.editList', { project, id, name, comment: r.comment });
    if (r.comment !== l.comment) commentEdited(id, r.comment);
    await reloadChanges();
    if (r.active && !l.active) await setActiveList(id, project);
  } catch (e) {
    fail(e);
  }
}

export async function setActiveList(id: string, project = projectId()): Promise<void> {
  const old = activeList(useChanges.getState().snapshot);
  if (old?.id === id) return;
  try {
    await rpc('changes.setActiveList', { project, id });
    await reloadChanges();
    if (old) await askRemoveEmpty([old.id], project);
  } catch (e) {
    fail(e);
  }
}

/** 空且不再活动的列表：按设置询问是否移除。设置为自动移除时后端已处理。 */
export async function askRemoveEmpty(ids: readonly string[], project = projectId()): Promise<void> {
  // 列表取自当前项目的快照，换了项目就不能再按 id 对应。
  if (getSettings().changes.deleteEmptyInactiveList !== 'ask' || !isCurrentProject(project)) return;
  const empty = lists().filter((l) => ids.includes(l.id) && !l.active && !nonEmpty(l) && !isDefaultName(l.name));
  if (!empty.length) return;
  const names = empty.map((l) => `'${l.name.length > 30 ? `${l.name.slice(0, 29)}…` : l.name}'`).join(', ');
  const setPolicy = (v: 'yes' | 'no') => void patchSettings({ changes: { deleteEmptyInactiveList: v } }).catch(fail);
  const r = await confirm({
    title: tr('Remove Empty Changelist', '移除空变更列表'),
    message:
      empty.length === 1
        ? tr(`The empty changelist ${names} is no longer active.\nDo you want to remove it?`, `空变更列表 ${names} 已不再是活动列表。\n要移除它吗？`)
        : tr(`Empty changelists\n${names} are no longer active.\nDo you want to remove them?`, `空变更列表\n${names} 已不再是活动列表。\n要移除它们吗？`),
    okText: tr('Remove', '移除'),
    cancelText: tr('Cancel', '取消'),
    doNotAsk: { text: tr('Remember my choice', '记住我的选择'), onRemember: () => setPolicy('yes') },
  });
  if (!r) return;
  try {
    for (const l of empty) await rpc('changes.deleteList', { project, id: l.id });
    await reloadChanges();
  } catch (e) {
    fail(e);
  }
}

export async function deleteChangelists(ids: readonly string[]): Promise<void> {
  const project = projectId();
  const all = lists();
  const gone = all.filter((l) => ids.includes(l.id));
  if (!gone.length) return;
  const rest = all.filter((l) => !ids.includes(l.id));
  const active = gone.find((l) => l.active);
  if (gone.some(nonEmpty)) {
    const where = rest.length ? tr('the active changelist', '活动变更列表') : tr('the new default changelist', '新的默认变更列表');
    const ok = await confirm({
      title: tr('Delete Changelist', '删除变更列表'),
      message:
        gone.length === 1
          ? tr(`Are you sure want to remove changelist '${listTitle(gone[0])}'?\nAll changes will be moved to ${where}.`, `确定要移除变更列表“${listTitle(gone[0])}”吗？\n所有更改将移到${where}。`)
          : tr(`Are you sure want to remove ${gone.length} changelists?\nAll changes will be moved to ${where}.`, `确定要移除 ${gone.length} 个变更列表吗？\n所有更改将移到${where}。`),
      okText: tr('Yes', '是'),
      cancelText: tr('No', '否'),
    });
    if (!ok) return;
  }
  try {
    let removable = gone;
    if (active) {
      let next: string | undefined;
      if (!rest.length) {
        // 全部删除时留下名为 Changes 的默认列表。
        const keep = gone.find((l) => l.name === 'Changes');
        next = keep?.id ?? (await rpc('changes.createList', { project, name: 'Changes' })).id;
        if (keep) await rpc('changes.editList', { project, id: keep.id, name: 'Changes', comment: '' });
        commentEdited(next, '');
        removable = gone.filter((l) => l.id !== next);
      } else if (rest.length === 1 && !nonEmpty(rest[0])) next = rest[0].id;
      else
        next = await choose({
          title: tr('Delete Active Changelist', '删除活动变更列表'),
          ad: nonEmpty(active) ? tr('Select the changelist to which the changes should be moved:', '选择要将更改移到的变更列表：') : tr('Select the changelist to make active:', '选择要设为活动的变更列表：'),
          items: rest.map((l) => ({ value: l.id, text: listTitle(l), icon: 'changelist' })),
        });
      if (!next) return;
      await rpc('changes.setActiveList', { project, id: next });
    }
    // 设置为自动移除空列表时，切换活动列表可能已经顺带删掉了它。
    for (const l of removable)
      await rpc('changes.deleteList', { project, id: l.id }).catch((e) => {
        if (toRpcError(e).code !== 'notFound') throw e;
      });
  } catch (e) {
    fail(e);
  }
  await reloadChanges().catch(fail);
}

// ── 选择与移动 ──

interface Chosen {
  id?: string;
  name: string;
  comment: string;
  active: boolean;
}

function ChooseListDialog({ title, options, initial, close }: DialogProps<Chosen> & { title: string; options: Changelist[]; initial: { name: string; comment: string } }) {
  const [name, setName] = useState(initial.name);
  const find = (n: string) => options.find((l) => listTitle(l) === n.trim() || l.name === n.trim());
  const existing = find(name);
  const [comment, setComment] = useState(existing?.comment ?? initial.comment);
  const [active, setActive] = useState(existing?.active ?? false);
  // 被排除的列表（改动本来就在其中）也不能重名新建。
  const taken = !existing && lists().some((l) => l.name === name.trim() || listTitle(l) === name.trim());
  const error = !name.trim() ? tr('Cannot create new changelist with empty name', '变更列表名称不能为空') : taken ? tr('A changelist with that name already exists', '已存在同名的变更列表') : undefined;
  const pick = (n: string) => {
    const l = find(n);
    if (l) {
      setComment(l.comment);
      setActive(l.active);
    } else if (existing) {
      setComment('');
      setActive(false);
    }
    setName(n);
  };
  const items = useMemo(() => options.map((l) => ({ value: listTitle(l), icon: 'changelist', bold: l.active })), [options]);
  return (
    <Dialog title={title} width={500} sizeKey="commit.chooseList" minHeight={230} okDisabled={!!error} okTooltip={error} onOk={() => close({ id: existing?.id, name: name.trim(), comment, active })}>
      <div className="cmt-form">
        <label>
          <span>{tr('Name:', '名称：')}</span>
          <span className="cmt-choose-name">
            <ComboBox value={name} onChange={pick} options={items} error={error} autoFocus selectOnFocus />
            {!existing && !error && <Badge color="green">{tr('New', '新')}</Badge>}
          </span>
        </label>
        <label className="cmt-form-top">
          <span>{tr('Comment:', '注释：')}</span>
          <TextArea value={comment} onChange={setComment} rows={4} />
        </label>
        <Checkbox checked={active} onChange={setActive} disabled={existing?.active}>
          {tr('Set active', '设为活动列表')}
        </Checkbox>
      </div>
    </Dialog>
  );
}

const byName = (a: Changelist, b: Changelist) => listTitle(a).localeCompare(listTitle(b));

/** 让用户选择或新建 changelist，返回 id。 */
export async function chooseChangelist(title: string, defaultName?: string, o: { exclude?: string; preferred?: string } = {}): Promise<string | undefined> {
  const project = projectId();
  const options = lists()
    .filter((l) => l.id !== o.exclude)
    .sort((a, b) => Number(b.active) - Number(a.active) || byName(a, b));
  const best = options.find((l) => l.id === o.preferred) ?? options.find((l) => l.active) ?? options.find((l) => !nonEmpty(l)) ?? options[0];
  const name = defaultName ? defaultName : best ? listTitle(best) : uniqueName(tr('New changelist', '新变更列表'), lists().map((l) => l.name));
  const r = await openDialog(ChooseListDialog, { title, options, initial: { name, comment: '' } });
  if (!r) return;
  if (!r.id) return createList(project, r);
  const l = options.find((x) => x.id === r.id)!;
  if (r.comment !== l.comment) {
    try {
      await rpc('changes.editList', { project, id: l.id, name: l.name, comment: r.comment });
      commentEdited(l.id, r.comment);
    } catch (e) {
      fail(e);
    }
  }
  if (r.active && !l.active) await setActiveList(l.id, project);
  return l.id;
}

/** 移动改动；未跟踪文件先加入版本控制。 */
export async function moveItems(items: readonly ChangeItem[], to: string, project = projectId()): Promise<void> {
  const byList = new Map<string, FileId[]>();
  const fresh: FileId[] = [];
  const wasSelected = new Set(listTree.selectedItems());
  const follow = items.some((i) => wasSelected.has(i));
  for (const i of items) {
    const d = dataOf(i);
    if (d.kind === 'unversioned') fresh.push(fileId(i));
    else if ((d.kind === 'change' || d.kind === 'resolved') && d.listId && d.listId !== to) byList.set(d.listId, [...(byList.get(d.listId) ?? []), fileId(i)]);
  }
  try {
    if (fresh.length) await rpc('changes.addToVcs', { project, files: fresh, to });
    for (const [from, files] of byList) await rpc('changes.move', { project, items: files, to, from });
    await reloadChanges();
    // 节点 id 含所属列表，移动后重新选中同一批文件。
    if (follow) {
      const group = listGroupId(to);
      listTree.state.select(items.filter((i) => dataOf(i).kind !== 'resolved').map((i) => itemNodeId(group, { ...fileId(i), key: changeKey(to, i) })));
    }
    await askRemoveEmpty([...byList.keys()], project);
  } catch (e) {
    notifyError(tr('Failed to move changes', '移动更改失败'), e);
  }
}

export async function moveToAnotherList(items: readonly ChangeItem[]): Promise<void> {
  const movable = items.filter((i) => ['change', 'unversioned', 'resolved'].includes(dataOf(i).kind));
  if (!movable.length) return void notify({ content: tr('Nothing is selected that can be moved', '所选内容无法移动') });
  const from = new Set(movable.map((i) => dataOf(i).listId));
  const keys = new Set(movable.map((i) => `${i.root}\u0000${i.path}`));
  // 同一文件已有部分行在别的列表时优先选它。
  const project = projectId();
  const partner = lists().find((l) => !from.has(l.id) && l.changes.some((c) => keys.has(`${c.root}\u0000${c.path}`)));
  const to = await chooseChangelist(tr('Move to Another Changelist', '移到另一变更列表'), undefined, { exclude: from.size === 1 ? [...from][0] : undefined, preferred: partner?.id });
  if (to) await moveItems(movable, to, project);
}
