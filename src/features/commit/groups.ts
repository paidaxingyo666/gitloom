/** 由快照生成变更树的分组。 */
import type { ChangesSnapshot, FileId, Hash, LocalChange, Root, FileChange } from '@/api/contract';
import { tr } from '@/i18n';
import { fileKey } from '@/state/changes';
import type { ChangeItem, ChangesGroup } from '@/ui/changes';
import { listTitle, type ItemData } from './common';
import { changeKey } from './inclusion';

export const GROUP = { conflicts: 'conflicts', resolved: 'resolved', unversioned: 'unversioned', ignored: 'ignored', amend: 'amend' };
export const listGroupId = (id: string) => `list:${id}`;
export const listOfGroup = (g: ChangesGroup | null | undefined) => (g?.id.startsWith('list:') ? g.id.slice(5) : null);

const data = (kind: ItemData['kind'], listId = ''): ItemData => ({ kind, listId });
export const changeItem = (c: LocalChange, listId: string, kind: 'change' | 'resolved' = 'change'): ChangeItem => ({ ...c, key: changeKey(listId, c), data: data(kind, listId) });

export interface GroupInput {
  snapshot: ChangesSnapshot;
  /** 关闭 changelist 时改动直接列在顶层。 */
  lists: boolean;
  showIgnored: boolean;
  amend: { root: Root; hash: Hash; subject: string; files: FileChange[]; otherCommitter: boolean } | null;
  amendLoading: boolean;
  onResolve: () => void;
  onBrowse: (kind: 'unversioned' | 'ignored') => void;
}

export function buildGroups(o: GroupInput): { groups: ChangesGroup[]; items: ChangeItem[] } {
  const { snapshot: s } = o;
  const groups: ChangesGroup[] = [];
  let items: ChangeItem[] = [];
  if (s.conflicts.length)
    groups.push({
      id: GROUP.conflicts,
      kind: 'conflicts',
      title: tr('Merge Conflicts', '合并冲突'),
      items: s.conflicts.map((c) => ({ root: c.root, path: c.path, status: 'conflict', submodule: c.submodule, key: `conflict\u0000${fileKey(c)}`, data: data('conflict') })),
      link: { text: tr('Resolve', '解决'), onClick: o.onResolve },
    });
  const resolved = new Set((s.resolved ?? []).map(fileKey));
  const resolvedItems: ChangeItem[] = [];
  for (const l of s.changelists) {
    const own: ChangeItem[] = [];
    for (const c of l.changes) {
      if (resolved.has(fileKey(c))) resolvedItems.push(changeItem(c, l.id, 'resolved'));
      else own.push(changeItem(c, l.id));
    }
    if (o.lists) groups.push({ id: listGroupId(l.id), kind: l.active ? 'activeChangelist' : 'changelist', title: listTitle(l), items: own, tooltip: l.comment.trim() || undefined, data: l });
    else items = own;
  }
  if (resolved.size) {
    // 结果与 HEAD 相同的已解决文件不算改动，但仍可恢复冲突。
    const shown = new Set(resolvedItems.map(fileKey));
    for (const f of s.resolved ?? []) if (!shown.has(fileKey(f))) resolvedItems.push({ root: f.root, path: f.path, status: 'modified', key: `resolved\u0000${fileKey(f)}`, data: data('resolved') });
    groups.push({ id: GROUP.resolved, kind: 'resolved', title: tr('Resolved Conflicts', '已解决的冲突'), items: resolvedItems, checkable: false });
  }
  if (s.unversioned.length)
    groups.push({
      id: GROUP.unversioned,
      kind: 'unversioned',
      title: tr('Unversioned Files', '未跟踪的文件'),
      items: s.unversioned.map((f) => ({ root: f.root, path: f.path, status: 'unversioned', key: changeKey('', f), data: data('unversioned') })),
      total: s.unversionedTotal,
      expandByDefault: false,
      onBrowse: () => o.onBrowse('unversioned'),
    });
  if (o.amendLoading) groups.push({ id: 'amendLoading', kind: 'custom', title: tr('Loading amended commit…', '正在加载要修正的提交…'), gray: true, items: [], checkable: false });
  else if (o.amend) groups.push(amendGroup(o.amend));
  if (o.showIgnored && s.ignored.length) groups.push(ignoredGroup(s.ignored, () => o.onBrowse('ignored')));
  return { groups, items };
}

/** 被修正的提交：只读，列出它自身的改动。 */
export const amendGroup = (a: NonNullable<GroupInput['amend']>): ChangesGroup => ({
  id: `${GROUP.amend}:${a.hash}`,
  kind: 'custom',
  title: a.subject,
  icon: a.otherCommitter ? 'statusWarning' : 'commit',
  checkable: false,
  items: a.files.map((f) => ({ ...f, root: a.root, key: `amend\u0000${a.root}\u0000${f.path}`, data: data('amend') })),
  tooltip: a.otherCommitter ? tr('Committer of the amended commit differs from default', '被修正提交的提交者与默认值不同') : undefined,
});

export const ignoredGroup = (files: readonly FileId[], onBrowse: () => void): ChangesGroup => ({
  id: GROUP.ignored,
  kind: 'ignored',
  title: tr('Ignored Files', '忽略的文件'),
  items: files.map((f) => ({ root: f.root, path: f.path, status: 'ignored', key: `ignored\u0000${fileKey(f)}`, data: data('ignored') })),
  expandByDefault: false,
  onBrowse,
});

/** 图例：只统计勾选的文件；移动计入修改，未版本单列。 */
export function countLegend(s: ChangesSnapshot | null, isOn: (key: string) => boolean) {
  const n = { added: 0, unversioned: 0, modified: 0, deleted: 0 };
  if (!s) return n;
  const seen = new Set<string>();
  for (const l of s.changelists)
    for (const c of l.changes) {
      const k = fileKey(c);
      if (seen.has(k) || !isOn(changeKey(l.id, c))) continue;
      seen.add(k);
      n[c.status === 'added' || c.status === 'copied' ? 'added' : c.status === 'deleted' ? 'deleted' : 'modified']++;
    }
  for (const f of s.unversioned) if (isOn(changeKey('', f))) n.unversioned++;
  return n;
}
