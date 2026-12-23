/** 变更树与工具栏（changelist 模式）。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { tr } from '@/i18n';
import { reloadChanges, useChanges } from '@/state/changes';
import { useLayout } from '@/state/layout';
import { useProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { EmptyState, Toolbar, openMenuAt, type ToolbarItem } from '@/ui';
import { ChangesTree, groupNodeId, type ChangeItem, type ChangesGroup, type ChangesNode } from '@/ui/changes';
import type { DragPayload } from '@/ui/tree';
import { acceptsShelved, dropShelved } from '@/features/shelf/dnd';
import { TREE, contextMenu, jumpToSource, viewOptionsMenu } from './actions';
import { useAmend } from './amend';
import { moveItems } from './changelists';
import { activeList, changelistsOn, dataOf, stagingOn, useChangelistsOn } from './common';
import { addToIgnore, browseFiles, revertResolved } from './files';
import { GROUP, buildGroups, listGroupId, listOfGroup } from './groups';
import { partialInfo, setIncluded, useHunksVersion, useInclusion } from './inclusion';
import { listTree, openConflicts, openMergeFor, previewTab, showDiff, togglePreview, updatePreview } from './view';
import { useOptions, dateText } from './options';

export const DOUBLE_CLICK = 'commit.doubleClick';
export const pointAnchor = (e: { x: number; y: number }) => ({ left: e.x, top: e.y, right: e.x, bottom: e.y });

/** 状态持续一段时间才为真，避免一闪而过。 */
export function useDelayed(on: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) return setShown(false);
    const t = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return shown;
}

export const TREE_ATTRS = { 'data-context': TREE, 'data-tool-window-focus': '' } as const;

export function previewItem(open: boolean): ToolbarItem {
  return { icon: 'previewDiffRight', text: tr('Preview Diff', '预览差异'), checked: open, run: togglePreview };
}

/** 双击或回车：冲突进入合并，否则按设置打开差异或源文件。 */
export function openItem(item: ChangeItem, doubleClick: string) {
  if (dataOf(item).kind === 'conflict') void openMergeFor([item]);
  else if (doubleClick === 'source') jumpToSource([item]);
  else showDiff();
}

export const dragPayload = (items: ChangeItem[]): DragPayload | null =>
  items.length ? { kind: 'changes', data: items, label: items.length === 1 ? items[0].path : tr(`${items.length} files`, `${items.length} 个文件`) } : null;

export const mergeAction = (item: ChangeItem) => ({ id: 'merge', title: tr('Merge', '合并'), icon: 'merge', onClick: () => void openMergeFor([item]) });

const rowActions = (n: ChangesNode) => {
  if (!n.item) return;
  const { kind } = dataOf(n.item);
  if (kind === 'conflict') return [mergeAction(n.item)];
  if (kind === 'resolved') return [{ id: 'restore', title: tr('Rollback', '回滚'), icon: 'rollback', onClick: () => void revertResolved([n.item!]) }];
};

const movable = (p: DragPayload) => (p.kind === 'changes' && !stagingOn() ? (p.data as ChangeItem[]).filter((i) => ['change', 'unversioned', 'resolved'].includes(dataOf(i).kind)) : []);

const canDrop = (p: DragPayload, g: ChangesGroup) => {
  if (acceptsShelved(p)) return listOfGroup(g) !== null;
  const items = movable(p);
  if (!items.length) return false;
  if (g.kind === 'ignored') return items.every((i) => dataOf(i).kind === 'unversioned');
  const to = listOfGroup(g);
  return to !== null && items.some((i) => dataOf(i).listId !== to);
};

const onDrop = (p: DragPayload, g: ChangesGroup) => {
  if (acceptsShelved(p)) void dropShelved(p, listOfGroup(g));
  else if (g.kind === 'ignored') void addToIgnore(movable(p));
  else void moveItems(movable(p), listOfGroup(g)!);
};

/** 搁置放在空白处：以搁置名新建列表；关闭变更列表时直接取消搁置。 */
const onDropOutside = (p: DragPayload) => void dropShelved(p, changelistsOn() ? null : (activeList(useChanges.getState().snapshot)?.id ?? null));

const onContextMenu = (e: { x: number; y: number }) => void openMenuAt(pointAnchor(e), contextMenu());

export function ChangesView() {
  const snapshot = useChanges((s) => s.snapshot);
  const loading = useDelayed(useChanges((s) => s.loading), 500);
  const lists = useChangelistsOn();
  const changes = useSettings((s) => s.changes);
  const amend = useAmend((s) => s.commit);
  const amendLoading = useDelayed(useAmend((s) => s.on && s.loading), 300);
  const authors = useOptions((s) => s.authors);
  const multi = useProject((s) => s.repos.length > 1);
  const previewOpen = useLayout((s) => !!previewTab(s));
  const [doubleClick] = useUiState(DOUBLE_CLICK, 'diff');

  const { groups, items } = useMemo(() => {
    if (!snapshot) return { groups: [], items: [] };
    const r = buildGroups({
      snapshot,
      lists,
      showIgnored: changes.showIgnored,
      amend,
      amendLoading,
      onResolve: () => void openConflicts(snapshot.conflicts),
      onBrowse: browseFiles,
    });
    for (const g of r.groups) {
      const id = listOfGroup(g);
      if (id === null) continue;
      const a = authors[id];
      if (a && (a.author || a.date !== null)) {
        g.suffix = '(i)';
        g.tooltip = [g.tooltip, a.author && tr(`Author: ${a.author}`, `作者：${a.author}`), a.date !== null && tr(`Date: ${dateText(a.date)}`, `日期：${dateText(a.date)}`)].filter(Boolean).join('\n');
      } else if (loading) g.suffix = tr('updating…', '正在更新…');
    }
    return r;
  }, [snapshot, lists, changes.showIgnored, amend, amendLoading, authors, loading]);

  const included = useInclusion((s) => s.included);
  const partial = useInclusion((s) => s.partial);
  const inclusion = useMemo(() => ({ included, partial: new Set(partial.keys()) }), [included, partial]);
  const version = useHunksVersion((s) => s.version);
  // 引用变化才会重渲可见行。
  const info = useCallback((i: ChangeItem) => (dataOf(i).kind === 'change' ? partialInfo(dataOf(i).listId, i) : undefined), [included, partial, version]);
  const grouping = useMemo(() => ({ directory: changes.groupByDirectory, repository: changes.groupByRepository }), [changes.groupByDirectory, changes.groupByRepository]);

  // 首次出现内容：有冲突选中冲突，否则选中默认列表。
  const ready = !!snapshot;
  const conflicts = !!snapshot?.conflicts.length;
  const first = conflicts ? GROUP.conflicts : snapshot?.resolved?.length ? GROUP.resolved : lists ? listGroupId(snapshot?.changelists.find((l) => l.active)?.id ?? '') : null;
  useEffect(() => {
    if (ready && first && !listTree.state.selected.size) listTree.state.select([groupNodeId(first)]);
  }, [ready, first]);

  // 树内容变化后预览里的文件可能已不存在。
  useEffect(updatePreview, [groups, items]);

  // 合并进入冲突时把新出现的冲突节点展示出来。
  useEffect(() => {
    if (conflicts) listTree.state.setExpanded([groupNodeId(GROUP.conflicts)], true);
  }, [conflicts]);

  const toolbar: ToolbarItem[] = [
    'changes.refresh',
    'git.rollback',
    'changes.showDiff',
    lists && {
      icon: 'changelist',
      text: tr('Changelists', '变更列表'),
      menu: ['changes.newList', 'changes.editList', { action: 'changes.deleteList' }, 'changes.setActiveList', '-', 'changes.move'],
    },
    'changes.shelveSilently',
    '-',
    { icon: 'viewOptions', text: tr('View Options', '视图选项'), menu: viewOptionsMenu },
    previewItem(previewOpen),
    'changes.expandAll',
    'changes.collapseAll',
  ];

  return (
    <div className="cmt-changes">
      <div className="cmt-toolbar">
        <Toolbar label={tr('Changes', '更改')} items={toolbar} />
      </div>
      <div className="cmt-tree">
        <ChangesTree
          controller={listTree}
          groups={groups}
          items={items}
          grouping={grouping}
          showBranches={multi}
          inclusion={inclusion}
          onInclusionChange={(keys, { items: changed }) => {
            const touched = new Set(changed.map((i) => i.key));
            setIncluded(keys, (k) => !touched.has(k));
          }}
          partialInfo={info}
          rowActions={rowActions}
          onOpen={(i) => openItem(i, doubleClick)}
          onSelectionChange={updatePreview}
          onContextMenu={onContextMenu}
          getDragPayload={dragPayload}
          canDrop={canDrop}
          onDrop={onDrop}
          canDropOutside={acceptsShelved}
          onDropOutside={onDropOutside}
          dataAttrs={TREE_ATTRS}
          empty={
            <EmptyState
              lines={snapshot ? [tr('No changes', '没有更改'), { link: tr('Refresh', '刷新'), onClick: () => void reloadChanges(true) }] : [tr('Loading changes…', '正在加载更改…')]}
            />
          }
        />
      </div>
    </div>
  );
}

