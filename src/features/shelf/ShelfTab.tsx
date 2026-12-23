/** “搁置”标签页：搁置及其中文件组成的一棵树。 */
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { tr } from '@/i18n';
import { useProject } from '@/state/project';
import { useUiState } from '@/state/settings';
import { EmptyState, Toolbar } from '@/ui';
import { Tree, TreeState, useDropTarget, type TreeHandle } from '@/ui/tree';
import { shelfMenu, showDiff, type SavedSource } from './actions';
import { shelfRequest } from './diff';
import { acceptsChanges, dropChanges, shelfPayload } from './dnd';
import { nodeView, shelfNode, shelvesOf, useRenaming, type SavedNode } from './nodes';
import { WithPreview, menuAt, previewButton, selectedIn, treeButtons, usePreview, useRevealed, useSource, useWide } from './parts';
import { useShelves } from './store';
import './shelf.css';

/** 切换标签、隐藏窗口后仍保留展开与选择。 */
const state = new TreeState();

export default function ShelfTab() {
  const lists = useShelves((s) => s.lists);
  const repos = useProject((s) => s.repos);
  const names = repos.map((r) => `${r.root}\u0000${r.name}`).join('\u0001');
  const [byDir, setByDir] = useUiState('shelf.groupByDirectory', false);
  const [byRepo, setByRepo] = useUiState('shelf.groupByRepository', true);
  const [showApplied, setShowApplied] = useUiState('shelf.showRecycled', false);
  const renaming = useRenaming((s) => s.id);
  const version = useSyncExternalStore(state.subscribe, state.version);
  const handle = useRef<TreeHandle<SavedNode>>(null);
  const box = useRef<HTMLDivElement>(null);

  const roots = useMemo(() => {
    const files = { grouping: { directory: byDir, repository: byRepo }, repos };
    const all = lists ?? [];
    const out = all.filter((l) => !l.deleted && (showApplied || !l.recycled)).map((l) => shelfNode(l, files));
    const deleted = all.filter((l) => l.deleted);
    if (deleted.length) out.push({ id: 'deleted', type: 'group', label: tr('Recently Deleted', '最近删除'), count: deleted.length, children: deleted.map((l) => shelfNode(l, files)) });
    return out;
    // 仓库信息频繁刷新，只有名称变化才影响这棵树。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lists, names, byDir, byRepo, showApplied]);

  const latest = useRef(roots);
  latest.current = roots;
  const [src] = useState<SavedSource>(() => {
    const selected = () => selectedIn(latest.current, state);
    const shelves = () => shelvesOf(selected());
    return {
      shelves,
      stash: () => null,
      hasDiff: () => shelves().some((s) => s.list.changes.length),
      file: () => selected().find((n) => n.change?.item)?.change!.item ?? null,
      request: async (mode, open) => {
        const [first] = shelves();
        if (!first) return null;
        // 只选中一个文件时仍可在差异中翻看整份搁置。
        const files = first.files && first.files.length > 1 ? first.files : first.list.changes;
        return shelfRequest(first.list, files, first.files ? files.indexOf(first.files[0]) : 0, mode ?? 'parent', open);
      },
    };
  });
  useSource(src);
  useRevealed(roots, handle, ['shelf']);
  const wide = useWide(box);
  const preview = usePreview('shelf.preview', wide, src);
  useDropTarget(box, { accepts: acceptsChanges, onDrop: dropChanges });

  const view = useCallback((n: SavedNode) => nodeView(n, renaming), [renaming]);

  if (lists && !lists.length) return <EmptyState style={{ height: '100%' }} lines={[tr('No shelved changes', '没有搁置的更改')]} />;
  return (
    <div className="shelf" ref={box}>
      <WithPreview src={src} state={preview} token={version} storageKey="shelf.previewSplit">
        <div className="shelf-main" data-context="shelf">
          <Toolbar
            label={tr('Shelf toolbar', '搁置工具栏')}
            items={[
              'shelf.unshelveSilently',
              'shelf.showDiff',
              {
                icon: 'viewOptions',
                text: tr('View Options', '视图选项'),
                menu: () => [
                  { header: tr('Group By', '分组依据') },
                  { text: tr('Directory', '目录'), checked: byDir, run: () => setByDir(!byDir) },
                  repos.length > 1 && { text: tr('Repository', '仓库'), checked: byRepo, run: () => setByRepo(!byRepo) },
                  '-',
                  { text: tr('Show Applied Shelved Changes', '显示已应用的搁置更改'), checked: showApplied, run: () => setShowApplied(!showApplied) },
                ],
              },
              ...treeButtons(handle),
              '-',
              previewButton(preview),
            ]}
          />
          <div className="shelf-tree">
            <Tree<SavedNode>
              roots={roots}
              view={view}
              state={state}
              handleRef={handle}
              ariaLabel={tr('Shelves', '搁置')}
              dataAttrs={{ 'data-tool-window-focus': true }}
              onActivate={(n) => (n.change?.item ? void showDiff() : false)}
              onContextMenu={(e) => menuAt(e, shelfMenu(false))}
              onKeyDown={(e) => {
                if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return;
                e.preventDefault();
                void showDiff();
              }}
              getDragPayload={(nodes) => shelfPayload(shelvesOf(nodes))}
              empty={lists ? tr('No shelved changes', '没有搁置的更改') : tr('Loading…', '正在加载…')}
            />
          </div>
        </div>
      </WithPreview>
    </div>
  );
}

