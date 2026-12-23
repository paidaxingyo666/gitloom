/** 暂存区模式的树与工具栏（规格 12.1）。 */
import { useEffect, useMemo } from 'react';
import type { Root } from '@/api/contract';
import { tr } from '@/i18n';
import { useChanges } from '@/state/changes';
import { useLayout } from '@/state/layout';
import { useSettings, useUiState } from '@/state/settings';
import { EmptyState, Toolbar, openMenuAt, type ToolbarItem } from '@/ui';
import { ChangesTree, groupNodeId, itemsUnder, type ChangeItem, type ChangesGroup, type ChangesNode } from '@/ui/changes';
import type { DragPayload, NodeAction } from '@/ui/tree';
import { DOUBLE_CLICK, TREE_ATTRS, dragPayload, mergeAction, openItem, pointAnchor, previewItem } from '../ChangesView';
import { useAmend } from '../amend';
import { contextMenu, viewOptionsMenu } from '../actions';
import { isBusy } from '../commitFlow';
import { dataOf } from '../common';
import { addToIgnore, browseFiles } from '../files';
import { amendGroup } from '../groups';
import { openConflicts, previewTab, stageTree, updatePreview } from '../view';
import { STAGE_GROUP, buildStageGroups, conflictText } from './groups';
import { stageFiles, unstageFiles } from './ops';
import { useStage } from './store';

const kindsOf = (items: readonly ChangeItem[], ...kinds: string[]) => items.filter((i) => kinds.includes(dataOf(i).kind));
const STAGEABLE = ['unstaged', 'untracked'];

/** 组、目录、文件都可以直接暂存或取消暂存。 */
const rowActions = (n: ChangesNode): NodeAction[] | undefined => {
  if (n.item && dataOf(n.item).kind === 'conflict') return [mergeAction(n.item)];
  if (n.group?.id === STAGE_GROUP.staged && n.fileCount + n.dirCount)
    return [{ id: 'unstage', title: tr('Unstage', '取消暂存'), icon: 'remove', onClick: () => void (isBusy() || unstageFiles(kindsOf(itemsUnder([n]), 'staged'))) }];
  if ((n.group?.id === STAGE_GROUP.unstaged || n.group?.id === STAGE_GROUP.untracked) && n.fileCount + n.dirCount)
    return [{ id: 'stage', title: tr('Stage', '暂存'), icon: 'add', onClick: () => void (isBusy() || stageFiles(kindsOf(itemsUnder([n]), ...STAGEABLE))) }];
};

const dropped = (p: DragPayload, g: ChangesGroup) => {
  if (p.kind !== 'changes') return [];
  const items = p.data as ChangeItem[];
  if (g.id === STAGE_GROUP.staged) return kindsOf(items, ...STAGEABLE);
  if (g.id === STAGE_GROUP.unstaged) return kindsOf(items, 'staged');
  if (g.id === STAGE_GROUP.ignored) return kindsOf(items, 'untracked');
  return [];
};
const onDrop = (p: DragPayload, g: ChangesGroup) => {
  const items = dropped(p, g);
  if (g.id === STAGE_GROUP.staged) void stageFiles(items);
  else if (g.id === STAGE_GROUP.unstaged) void unstageFiles(items);
  else void addToIgnore(items);
};
const isRepo = (n: ChangesNode) => n.type === 'repo';

export function StageView() {
  const statuses = useStage((s) => s.statuses);
  const excluded = useStage((s) => s.excluded);
  const ignored = useChanges((s) => s.snapshot?.ignored ?? null);
  const showIgnored = useSettings((s) => s.changes.showIgnored);
  const amend = useAmend((s) => s.commit);
  const [byDirectory] = useUiState('stage.groupByDirectory', true);
  const [byRepository] = useUiState('stage.groupByRepository', true);
  const [doubleClick] = useUiState(DOUBLE_CLICK, 'diff');
  const previewOpen = useLayout((s) => !!previewTab(s));
  const grouping = useMemo(() => ({ directory: byDirectory, repository: byRepository }), [byDirectory, byRepository]);

  const groups = useMemo(
    () => [
      ...buildStageGroups({ statuses: statuses ?? [], ignored: showIgnored ? ignored : null, onResolve: () => void openConflicts((statuses ?? []).flatMap((s) => s.conflicts)), onBrowse: browseFiles }),
      ...(amend ? [amendGroup(amend)] : []),
    ],
    [statuses, ignored, showIgnored, amend],
  );
  const conflicts = useMemo(() => new Map((statuses ?? []).flatMap((s) => s.conflicts.map((c) => [`${c.root}\u0000${c.path}`, conflictText(c)] as const))), [statuses]);
  const decorate = useMemo(() => (i: ChangeItem) => (dataOf(i).kind === 'conflict' ? [{ text: `  ${conflicts.get(`${i.root}\u0000${i.path}`) ?? ''}`, gray: true }] : undefined), [conflicts]);

  // 两个以上仓库有暂存内容时，由仓库节点的复选框决定哪些参与提交。
  const chooseRoots = byRepository && (statuses ?? []).filter((s) => s.staged.length).length > 1;
  const inclusion = useMemo(() => {
    if (!chooseRoots) return undefined;
    const items = groups.find((g) => g.id === STAGE_GROUP.staged)?.items ?? [];
    return { included: new Set(items.filter((i) => !excluded.has(i.root)).map((i) => i.key!)) };
  }, [chooseRoots, groups, excluded]);
  const setRoots = (roots: ReadonlySet<Root>, include: boolean) =>
    useStage.setState((s) => {
      const next = new Set(s.excluded);
      for (const r of roots) {
        if (include) next.delete(r);
        else next.add(r);
      }
      return { excluded: next };
    });

  const hasContent = groups.length > 0;
  useEffect(() => {
    if (hasContent && !stageTree.state.selected.size) stageTree.state.select([groupNodeId(groups[0].id)]);
  }, [hasContent]);
  useEffect(updatePreview, [groups]);

  const toolbar: ToolbarItem[] = [
    'changes.showDiff',
    'changes.refresh',
    'stage.addAllTracked',
    'stage.stashAll',
    '-',
    { icon: 'viewOptions', text: tr('View Options', '视图选项'), menu: viewOptionsMenu },
    previewItem(previewOpen),
    'changes.expandAll',
    'changes.collapseAll',
  ];
  return (
    <div className="cmt-changes">
      <div className="cmt-toolbar">
        <Toolbar label={tr('Staging Area', '暂存区')} items={toolbar} />
      </div>
      <div className="cmt-tree">
        <ChangesTree
          controller={stageTree}
          groups={groups}
          grouping={grouping}
          showBranches
          inclusion={inclusion}
          isCheckable={isRepo}
          onInclusionChange={(_all, { items, include }) => setRoots(new Set(items.map((i) => i.root)), include)}
          rowActions={rowActions}
          decorate={decorate}
          onOpen={(i) => openItem(i, doubleClick)}
          onSelectionChange={updatePreview}
          onContextMenu={(e) => void openMenuAt(pointAnchor(e), contextMenu())}
          getDragPayload={dragPayload}
          canDrop={(p, g) => dropped(p, g).length > 0}
          onDrop={onDrop}
          dataAttrs={TREE_ATTRS}
          empty={<EmptyState lines={[statuses ? tr('Nothing to commit, working tree is clean', '无可提交内容，工作树干净') : tr('Loading changes…', '正在加载更改…')]} />}
        />
      </div>
    </div>
  );
}
