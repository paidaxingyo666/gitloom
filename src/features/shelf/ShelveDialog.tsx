/**
 * “Shelve Changes”：选择文件（可精确到块）、填写描述。
 *
 * 差异查看器的块复选框读写提交窗口共享的勾选状态，因此对话框打开期间借用它，关闭时还原。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '@/api/client';
import type { ChangesSnapshot, CommitItem } from '@/api/contract';
import { isDefaultName, listTitle } from '@/features/commit/common';
import { changeKey, freshItems, reconcileInclusion, setFileSelection, useInclusion } from '@/features/commit/inclusion';
import { collapse } from '@/features/commit/lines';
import { localDiffFile, unversionedDiffFile } from '@/features/diff/request';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { fileKey, reloadChanges, useChanges } from '@/state/changes';
import { openDialog, type DialogProps } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { useSettings, useUiState } from '@/state/settings';
import { Dialog, GroupHeader, Splitter, Toolbar } from '@/ui';
import { ChangesTree, useChangesTree, useSelectedItems, type ChangeItem, type ChangesGroup } from '@/ui/changes';
import { CommitMessageEditor } from '@/ui/editor';
import { filesText } from './logic';
import { Preview } from './Preview';
import { createShelf, shelveError, showSaved } from './shelfOps';
import { projectId, reloadShelves, useReveal } from './store';
import './shelf.css';

type Inclusion = ReturnType<typeof useInclusion.getState>;

/** 把传入的条目换成勾选状态；带行选择的条目还原为各列表中的部分勾选。 */
async function includeItems(project: string, items: readonly CommitItem[], snap: ChangesSnapshot) {
  const owners = new Map<string, string[]>();
  for (const l of snap.changelists) for (const c of l.changes) owners.set(fileKey(c), [...(owners.get(fileKey(c)) ?? []), l.id]);
  const included = new Set<string>();
  for (const i of items) if (!i.selection) for (const id of owners.get(fileKey(i)) ?? ['']) included.add(changeKey(id, i));
  useInclusion.setState({ included, partial: new Map() });
  for (const i of items) {
    if (!i.selection) continue;
    const file = { root: i.root, path: i.path };
    const [info, content] = await Promise.all([rpc('changes.hunks', { project, file }), rpc('content.load', { ref: { kind: 'worktree', ...file } })]);
    // 选择是对着旧内容算的：文件已变化时退回整个文件，由用户在对话框里重新挑选。
    const fresh = info.workHash === i.selection.workHash && content.hash === info.workHash;
    for (const id of owners.get(fileKey(i)) ?? []) {
      const own = info.hunks.filter((h) => h.changelistId === id);
      const lines = fresh ? clip(i.selection, own) : null;
      setFileSelection(id, file, lines ? collapse(lines, own) : 'all', { ...info, workText: content.text });
    }
  }
}

type Lines = Parameters<typeof collapse>[0];
/** 只留下落在 own 各块之内的行。 */
function clip(sel: Lines, own: Parameters<typeof collapse>[1]): Lines {
  const cut = (side: 'base' | 'work') =>
    own.flatMap((h) => sel[side].map(([s, e]): [number, number] => [Math.max(s, h[side][0]), Math.min(e, h[side][1])]).filter(([s, e]) => s < e));
  return { base: cut('base'), work: cut('work') };
}

function ShelveDialog({ initial, close }: DialogProps<string> & { initial: string }) {
  const snapshot = useChanges((s) => s.snapshot);
  const inclusion = useInclusion();
  const [description, setDescription] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [byDir, setByDir] = useUiState('shelf.dialog.groupByDirectory', false);
  const [details, setDetails] = useUiState('shelf.dialog.diff', false);
  const margin = useSettings((s) => s.commit.bodyLimit);
  const tree = useChangesTree();
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const groups = useMemo(() => {
    const out: ChangesGroup[] = [];
    for (const l of snapshot?.changelists ?? [])
      if (l.changes.length)
        out.push({ id: l.id, kind: l.active ? 'activeChangelist' : 'changelist', title: listTitle(l), items: l.changes.map((c): ChangeItem => ({ ...c, key: changeKey(l.id, c), data: l.id })) });
    if (snapshot?.unversioned.length)
      out.push({ id: 'unversioned', kind: 'unversioned', title: tr('Unversioned Files', '未跟踪的文件'), total: snapshot.unversionedTotal, items: snapshot.unversioned.map((f): ChangeItem => ({ ...f, status: 'unversioned', key: changeKey('', f), data: '' })) });
    return out;
  }, [snapshot]);

  const partial = useMemo(() => ({ included: inclusion.included, partial: new Set(inclusion.partial.keys()) }), [inclusion]);
  const count = useMemo(() => new Set([...inclusion.included, ...inclusion.partial.keys()].map((k) => k.slice(k.indexOf('\u0000') + 1))).size, [inclusion]);

  const selected = useSelectedItems(tree);
  const request = useMemo((): DiffRequest | null => {
    const { items, index } = tree.diffChain();
    const files = items.filter((i) => !i.path.endsWith('/'));
    if (!files.length || !details) return null;
    const at = items[index];
    return {
      key: 'shelf.dialog',
      title: '',
      place: 'commit',
      index: Math.max(0, files.indexOf(at)),
      files: files.map((i) => {
        const { key: _k, data, ...change } = i;
        return data ? localDiffFile(change, data as string) : unversionedDiffFile({ root: i.root, path: i.path });
      }),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, details, groups]);

  const run = async () => {
    if (busy || !count) return;
    setBusy(true);
    try {
      const id = await createShelf(await freshItems(), description.trim(), false);
      close(id);
    } catch (e) {
      shelveError(e);
      // 已经搁置、只是回滚不完整时，再次执行会重复搁置。
      if ((e as { code?: string }).code === 'rollbackFailed') close();
      else {
        void reloadChanges().catch(() => {});
        if (alive.current) setBusy(false);
      }
    }
  };

  const main = (
    <Splitter
      direction="vertical"
      defaultSize={0.68}
      minFirst={120}
      minSecond={80}
      storageKey="shelf.dialog.split"
      first={
        <div className="shelf-main">
          <Toolbar
            label={tr('Changes toolbar', '更改工具栏')}
            items={[
              { icon: 'previewDiffBottom', text: tr('Show Diff', '显示差异'), checked: details, run: () => setDetails(!details) },
              '-',
              { icon: 'viewOptions', text: tr('Group By', '分组依据'), menu: () => [{ text: tr('Directory', '目录'), checked: byDir, run: () => setByDir(!byDir) }] },
              { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
              { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
            ]}
          />
          <div className="shelf-tree">
            <ChangesTree
              controller={tree}
              groups={groups}
              grouping={{ directory: byDir, repository: true }}
              inclusion={partial}
              onInclusionChange={(included, { items }) => {
                const map = new Map(inclusion.partial);
                items.forEach((i) => map.delete(i.key!));
                useInclusion.setState({ included, partial: map });
              }}
              partialInfo={(i) => inclusion.partial.get(i.key!)}
              onOpen={() => setDetails(true)}
              autoFocus
            />
          </div>
        </div>
      }
      second={
        <div className="shelf-dialog-section">
          <div>{tr('Description:', '描述：')}</div>
          <div className="shelf-message">
            <CommitMessageEditor value={description} onChange={setDescription} onSubmit={() => void run()} margin={margin} showMargin={false} placeholder="" ariaLabel={tr('Shelf description', '搁置描述')} />
          </div>
        </div>
      }
    />
  );

  return (
    <Dialog
      title={tr('Shelve Changes', '搁置更改')}
      sizeKey="shelf.create"
      width={760}
      height={600}
      minWidth={420}
      minHeight={360}
      noPadding
      busy={busy}
      okText={tr('Shelve Changes', '搁置更改')}
      okDisabled={!count || busy}
      onOk={() => void run()}
      footerLeft={<span className="secondary">{count ? filesText(count) : tr('Select files to shelve', '选择要搁置的文件')}</span>}
    >
      <div className="shelf-dialog">
        <Splitter
          direction="vertical"
          defaultSize={0.55}
          minFirst={200}
          minSecond={120}
          storageKey="shelf.dialog.diffSplit"
          collapsed={details ? null : 'second'}
          first={
            <div className="shelf-main">
              {main}
              <div className="shelf-diff-header">
                <GroupHeader expanded={details} onToggle={() => setDetails(!details)}>{tr('Diff', '差异')}</GroupHeader>
              </div>
            </div>
          }
          second={details ? <Preview request={request} emptyText={tr('Select a file to preview the diff', '选择文件以预览差异')} /> : <div />}
        />
      </div>
    </Dialog>
  );
}

let open = false;

export async function openShelveDialog(items: CommitItem[]): Promise<void> {
  if (open) return;
  open = true;
  const project = projectId();
  const before: Inclusion = useInclusion.getState();
  let id: string | undefined;
  let snap: ChangesSnapshot | null = null;
  try {
    await reloadChanges();
    snap = useChanges.getState().snapshot;
    if (!snap) return;
    const all = snap.changelists.flatMap((l) => l.changes);
    const saved = useInclusion.getState();
    await includeItems(project, items.length ? items : all, snap);
    // 所选文件同属一个非默认列表时，用它的名字作为描述。
    const keys = new Set(items.map(fileKey));
    const owners = snap.changelists.filter((l) => l.changes.some((c) => keys.has(fileKey(c))));
    const only = owners.length === 1 ? owners[0] : null;
    const text = only ? only.comment.trim() || (isDefaultName(only.name) ? '' : only.name) : '';
    id = await openDialog(ShelveDialog, { initial: text });
    const now = useChanges.getState().snapshot;
    useInclusion.setState(now ? reconcileInclusion(saved, now, snap) : saved);
  } catch (e) {
    useInclusion.setState(before);
    notifyError(tr('Shelve Changes', '搁置更改'), e);
  } finally {
    open = false;
  }
  if (!id) return;
  await Promise.all([reloadShelves(), reloadChanges()]).catch(() => {});
  useReveal.setState({ target: { kind: 'shelf', id } });
  showSaved('shelf');
}
