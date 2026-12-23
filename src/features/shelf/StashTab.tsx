/** “贮藏”标签页；设置为合并显示时同时包含搁置。上方为条目，下方为所选条目的文件。 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { toRpcError } from '@/api/client';
import type { FileChange, ShelvedChange } from '@/api/contract';
import { useTabActive } from '@/app/toolWindowContext';
import { hasService } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { services } from '@/services';
import { useProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { Button, EmptyState, IconButton, Splitter, Toolbar, openExternal, type MenuEntry } from '@/ui';
import { ChangesTree, rootColors, useChangesTree, useSelectedItems, type ChangeItem, type ChangesGroup } from '@/ui/changes';
import { Tree, TreeState, useDropTarget, type TreeHandle } from '@/ui/tree';
import { applySelected, canApply, importMenu, popSelected, shelfMenu, showDiff, stashMenu, type SavedSource } from './actions';
import { partOf, revisionsOf, shelfRequest, stashRequest, type StashItemData } from './diff';
import { acceptsChanges, dropChanges, shelfPayload } from './dnd';
import { isActive } from './logic';
import { nodeView, shelfNode, shelvesOf, stashNodeId, useRenaming, type SavedNode } from './nodes';
import { WithPreview, menuAt, previewButton, selectedIn, treeButtons, usePreview, useRevealed, useSource, useWide } from './parts';
import { fileId, stashFiles, useShelves, useStashes, type StashFiles } from './store';
import { unshelve } from './shelfOps';
import { applyStashFiles } from './stashOps';
import './shelf.css';

const HELP = 'https://www.jetbrains.com/help/idea/shelving-and-unshelving-changes.html';
const state = new TreeState();
const KINDS = ['shelf', 'stash'] as const;

type Shown = { key: string; stash?: { files: StashFiles }; error?: string } | null;

export default function StashTab() {
  const combined = useSettings((s) => s.git.combinedStashesAndShelves);
  const stashes = useStashes((s) => s.entries);
  const lists = useShelves((s) => s.lists);
  const repos = useProject((s) => s.repos);
  const repoKey = repos.map((r) => `${r.root}\u0000${r.name}\u0000${r.branch ?? ''}`).join('\u0001');
  const renaming = useRenaming((s) => s.id);
  const version = useSyncExternalStore(state.subscribe, state.version);
  const handle = useRef<TreeHandle<SavedNode>>(null);
  const box = useRef<HTMLDivElement>(null);
  const [byDir, setByDir] = useUiState('stash.groupByDirectory', false);
  const [showApplied, setShowApplied] = useUiState('shelf.showRecycled', false);

  const roots = useMemo(() => {
    const colors = rootColors(repos);
    const stashNode = (e: NonNullable<typeof stashes>[number]): SavedNode => ({
      id: stashNodeId(e),
      type: 'stash',
      label: e.message,
      stash: e,
      onCurrentBranch: !!e.branch && repos.find((r) => r.root === e.root)?.branch === e.branch,
    });
    const all = stashes ?? [];
    const used = repos.filter((r) => all.some((e) => e.root === r.root));
    const stashNodes: SavedNode[] =
      used.length > 1
        ? used.map((r) => {
            const own = all.filter((e) => e.root === r.root);
            return { id: `repo:${r.root}`, type: 'repo', label: r.name, root: r.root, color: colors.get(r.root), count: own.length, children: own.map(stashNode) };
          })
        : all.map(stashNode);
    if (!combined) return stashNodes;
    const out: SavedNode[] = [];
    if (all.length) out.push({ id: 'stashes', type: 'group', label: tr('Stashes', '贮藏'), count: all.length, children: stashNodes });
    const live = (lists ?? []).filter((l) => isActive(l) || (showApplied && l.recycled && !l.deleted));
    const deleted = (lists ?? []).filter((l) => l.deleted);
    if (live.length) out.push({ id: 'shelves', type: 'group', label: tr('Shelves', '搁置'), count: live.length, children: live.map((l) => shelfNode(l)) });
    if (deleted.length) out.push({ id: 'deleted', type: 'group', label: tr('Recently Deleted', '最近删除'), count: deleted.length, children: deleted.map((l) => shelfNode(l)) });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stashes, lists, repoKey, combined, showApplied]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const selected = useMemo(() => selectedIn(roots, state), [roots, version]);
  const entry = selected.length === 1 ? (selected[0].stash ?? null) : null;
  const shelf = selected.length === 1 ? (selected[0].list ?? null) : null;

  // ── 所选条目的文件 ──
  const [shown, setShown] = useState<Shown>(null);
  const entryKey = entry ? stashNodeId(entry) : '';
  useEffect(() => {
    if (!entry) return setShown(null);
    let stale = false;
    stashFiles(entry).then(
      (files) => !stale && setShown({ key: entryKey, stash: { files } }),
      (e) => !stale && setShown({ key: entryKey, error: toRpcError(e).message }),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryKey]);
  const files = shown?.key === entryKey ? shown?.stash?.files : undefined;
  const error = shown?.key === entryKey ? shown?.error : undefined;

  const { items, groups } = useMemo(() => {
    if (shelf) return { items: shelf.changes.map((c): ChangeItem => ({ ...c, data: c })), groups: [] as ChangesGroup[] };
    if (!entry || !files) return { items: [] as ChangeItem[], groups: [] as ChangesGroup[] };
    const list = (part: StashItemData['part'], v: FileChange[]): ChangeItem[] => v.map((c) => ({ ...c, root: entry.root, key: `${part}\u0000${c.path}`, data: { part } satisfies StashItemData }));
    const groups: ChangesGroup[] = [];
    if (files.index.length) groups.push({ id: 'index', kind: 'custom', title: tr('Index', '索引'), items: list('index', files.index), expandByDefault: false });
    if (files.untracked.length) groups.push({ id: 'untracked', kind: 'custom', title: tr('Untracked files', '未跟踪的文件'), items: list('untracked', files.untracked) });
    return { items: list('changes', files.changes), groups };
  }, [shelf, entry, files]);

  const tree = useChangesTree('stash.files');
  const picked = useSelectedItems(tree);

  const latest = useRef({ entry, selected, tree, shelf });
  latest.current = { entry, selected, tree, shelf };
  const [src] = useState<SavedSource>(() => ({
    shelves: () => shelvesOf(latest.current.selected),
    stash: () => latest.current.entry,
    hasDiff: () => !!latest.current.entry || !!latest.current.shelf?.changes.length,
    file: () => latest.current.tree.selectedItems()[0] ?? null,
    request: async (mode, open) => {
      const { entry: e, shelf: l, tree: t } = latest.current;
      const chain = t.diffChain();
      if (l) return shelfRequest(l, chain.items.length ? chain.items.map((i) => i.data as ShelvedChange) : l.changes, chain.index, mode ?? 'local', open);
      if (!e) return null;
      const f = await stashFiles(e);
      const all = chain.items.length ? chain.items : f.changes.map((c): ChangeItem => ({ ...c, root: e.root, data: { part: 'changes' } satisfies StashItemData }));
      return stashRequest(e, f, all, chain.index, mode ?? 'local', open);
    },
  }));
  useSource(src);
  useRevealed(roots, handle, KINDS);
  const wide = useWide(box);
  const preview = usePreview('stash.preview', wide, src);
  useDropTarget(box, combined ? { accepts: acceptsChanges, onDrop: dropChanges } : null);

  // 首次显示时选中第一项，Apply / Pop 立即可用。
  const active = useTabActive();
  useEffect(() => {
    if (!active || state.selected.size || !roots.length) return;
    let n: SavedNode | undefined = roots[0];
    while (n && n.type !== 'stash' && n.type !== 'shelf') n = n.children?.[0];
    if (n) state.select([n.id]);
  }, [active, roots]);

  const view = useCallback((n: SavedNode) => nodeView(n, renaming), [renaming]);

  const fileMenu = (): MenuEntry[] => {
    const sel = tree.selectedItems();
    if (!sel.length) return [];
    const common: MenuEntry[] = [
      { action: 'shelf.files.showDiff' },
      { text: tr('Compare with Local', '与本地比较'), icon: 'diff', run: () => showDiff('local', 'tab') },
      { text: tr('Compare Before with Local', '将之前版本与本地比较'), run: () => showDiff('beforeLocal', 'tab') },
      '-',
      { action: 'shelf.files.editSource' },
    ];
    if (shelf) {
      const run = (remove: boolean) => void unshelve(shelf, { files: sel.map(fileId), remove });
      return [{ text: tr('Unshelve', '取消搁置'), icon: 'unshelve', disabled: shelf.deleted, run: () => run(false) }, { text: tr('Unshelve and Remove', '取消搁置并移除'), disabled: shelf.deleted, run: () => run(true) }, '-', ...common];
    }
    if (!entry || !files) return common;
    const part = partOf(sel[0]);
    const { hash, parent } = revisionsOf(entry, files, part);
    const same = sel.filter((i) => partOf(i) === part);
    const versions = sel.filter((i) => i.status !== 'deleted');
    return [
      ...common,
      {
        text: tr('Open Repository Version', '打开仓库版本'),
        disabled: !versions.length || !hasService('openFile'),
        run: () => versions.forEach((i) => services.openFile({ ref: { kind: 'revision', root: entry.root, rev: revisionsOf(entry, files, partOf(i)).hash, path: i.path } })),
      },
      '-',
      { text: tr('Cherry-Pick Selected Changes', '拣选所选更改'), icon: 'cherryPick', disabled: same.length !== sel.length, run: () => applyStashFiles(entry.root, hash, parent, same) },
    ];
  };

  const empty = stashes !== null && (!combined || lists !== null) && !roots.length;
  const help = () => void openExternal(HELP);
  const ready = selected.length > 0 && canApplyNodes(selected);
  return (
    <div className="shelf" ref={box}>
      <WithPreview src={src} state={preview} token={`${version}:${picked.map((i) => i.key ?? i.path).join()}:${files ? 1 : 0}`} storageKey="stash.previewSplit">
        <div className="shelf-main">
          <Splitter
            direction="vertical"
            defaultSize={0.5}
            minFirst={90}
            minSecond={70}
            storageKey="stash.split"
            first={
              <div className="shelf-main" data-context="shelf">
                <Toolbar
                  label={tr('Stash toolbar', '贮藏工具栏')}
                  items={[
                    'shelf.showDiff',
                    {
                      icon: 'viewOptions',
                      text: tr('View Options', '视图选项'),
                      menu: () => [
                        { header: tr('Group By', '分组依据') },
                        { text: tr('Directory', '目录'), checked: byDir, run: () => setByDir(!byDir) },
                        '-',
                        combined && { text: tr('Show Applied Shelved Changes', '显示已应用的搁置更改'), checked: showApplied, run: () => setShowApplied(!showApplied) },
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
                    defaultExpanded={expandedByDefault}
                    ariaLabel={combined ? tr('Stashes and shelves', '贮藏与搁置') : tr('Stashes', '贮藏')}
                    dataAttrs={{ 'data-tool-window-focus': true }}
                    onActivate={(n) => (n.stash || n.list ? void showDiff() : false)}
                    onContextMenu={(e) => {
                      if (e.node?.stash) menuAt(e, stashMenu(e.node.stash));
                      else if (e.node?.list) menuAt(e, shelfMenu(true));
                      else if (combined) menuAt(e, [importMenu()]);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return;
                      e.preventDefault();
                      void showDiff();
                    }}
                    getDragPayload={(nodes) => shelfPayload(shelvesOf(nodes))}
                    empty={
                      empty ? (
                        <EmptyState
                          lines={[
                            combined ? tr('No stashes or shelves added.', '未添加贮藏或搁置。') : tr('No stashes added.', '未添加贮藏。'),
                            [{ link: tr('Getting started with Stash and Shelf', '贮藏与搁置入门'), onClick: help }],
                          ]}
                        />
                      ) : (
                        tr('Loading…', '正在加载…')
                      )
                    }
                  />
                </div>
              </div>
            }
            second={
              <div className="shelf-main" data-context="shelf.files">
                {error && <div className="shelf-error selectable">{tr(`Could not load changes in the stash: ${error}`, `无法加载贮藏中的更改：${error}`)}</div>}
                <div className="shelf-tree">
                  <ChangesTree
                    controller={tree}
                    items={items}
                    groups={groups}
                    grouping={{ directory: byDir, repository: false }}
                    onOpen={() => void showDiff()}
                    onContextMenu={(e) => {
                      const m = e.node && fileMenu();
                      if (m) menuAt(e, m);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return;
                      e.preventDefault();
                      void showDiff();
                    }}
                    empty={entry || shelf ? (entry && !files && !error ? tr('Loading…', '正在加载…') : tr('No changes', '没有更改')) : tr('Select stash or shelf to view files', '选择贮藏或搁置以查看文件')}
                    ariaLabel={tr('Saved files', '已保存的文件')}
                  />
                </div>
              </div>
            }
          />
          <div className="shelf-buttons">
            <Button variant="primary" disabled={!ready} onClick={() => canApply() && void applySelected()}>
              {tr('Apply', '应用')}
            </Button>
            <Button disabled={!ready} onClick={() => canApply() && void popSelected()}>
              {tr('Pop', '弹出')}
            </Button>
            <IconButton icon="help" text={tr('Help', '帮助')} onClick={help} />
          </div>
        </div>
      </WithPreview>
    </div>
  );
}

const expandedByDefault = (n: SavedNode) => n.id !== 'deleted';
const canApplyNodes = (nodes: readonly SavedNode[]) => (nodes.length === 1 && !!nodes[0].stash) || (nodes.every((n) => n.list && !n.list.deleted) && nodes.length > 0);
