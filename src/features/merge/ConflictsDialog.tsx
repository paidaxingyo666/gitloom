/** 冲突文件列表（MultipleFileMergeDialog）：整体接受一侧或逐个打开三方合并。 */
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { ConflictFile, FileId, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { fileKey, useChanges } from '@/state/changes';
import type { DialogProps } from '@/state/dialogs';
import { currentProject, getRepo } from '@/state/project';
import { useUiState } from '@/state/settings';
import { Button, Checkbox, Dialog, FileIcon, Icon, openContextMenu } from '@/ui';
import { Highlight, type Column, type ListContextMenuEvent, type RowSelection, type SelectReason, type VirtualListHandle, VirtualTable, emptySelection, fromRows, selectRow, selectedRows } from '@/ui/list';
import type { TreeRow } from '@/ui/tree';
import { type Labels, acceptSide, failed, mergeConflict, nativePath } from './conflict';
import { type Titles, columnTitle, describe } from './titles';
import { type ConflictNode, conflictRows, conflictTree, dirName, filesUnder, isMergeable } from './tree';

interface Props extends DialogProps<void> {
  files: ConflictFile[];
  roots?: Root[];
  reversed?: boolean;
  labels?: Labels;
}

type Row = TreeRow<ConflictNode>;
const sideText = (s: ConflictFile['ours']) => (s === 'deleted' ? tr('Deleted', '已删除') : tr('Modified', '已修改'));

export function ConflictsDialog({ files: initial, roots, reversed, labels, close }: Props) {
  const [files, setFiles] = useState(initial);
  const [grouped, setGrouped] = useUiState('merge.groupByDirectory', false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [titles, setTitles] = useState<Titles[] | null>(null);
  const [description, setDescription] = useState<ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const table = useRef<VirtualListHandle>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  // 涉及的仓库在打开时确定；解决过程中左右来源不变。
  const [involved] = useState(() => [...new Set(initial.map((f) => f.root))]);
  useEffect(() => {
    Promise.all(involved.map((root) => rpc('conflict.titles', { root, reversed })))
      .then((list) => {
        if (!alive.current) return;
        setTitles(list);
        setDescription(describe(list));
      })
      // 说明只是辅助信息，读取失败时留空。
      .catch(() => alive.current && setDescription(''));
  }, [involved, reversed]);

  const multi = involved.length > 1;
  const nodes = useMemo(() => conflictTree(files, grouped, multi ? (r) => getRepo(r)?.name ?? r : undefined), [files, grouped, multi]);
  const rows = useMemo(() => conflictRows(nodes, collapsed), [nodes, collapsed]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // 选择按文件记忆，切换分组或刷新后保留；都不在了则停在原来的行号。
  const [picked, setPicked] = useState<{ ids: ReadonlySet<string>; lead: number }>(() => ({ ids: new Set(), lead: -1 }));
  const selection = useMemo<RowSelection>(() => {
    const hit = rows.flatMap((r, i) => (picked.ids.has(r.node.id) ? [i] : []));
    if (hit.length) return fromRows(hit, hit.includes(picked.lead) ? picked.lead : hit[0]);
    if (!rows.length) return emptySelection;
    if (picked.lead < 0) return selectRow(rows.findIndex((r) => r.node.file));
    return selectRow(Math.min(picked.lead, rows.length - 1));
  }, [rows, picked]);
  const onSelection = useCallback((s: RowSelection, _reason: SelectReason) => setPicked({ ids: new Set(selectedRows(s).map((i) => rowsRef.current[i].node.id)), lead: s.lead }), []);
  const selected = useMemo(() => {
    const seen = new Map<string, ConflictFile>();
    for (const i of selectedRows(selection)) for (const f of filesUnder(rows[i].node)) seen.set(fileKey(f), f);
    return [...seen.values()];
  }, [rows, selection]);
  const canMerge = selected.length > 0 && selected.every(isMergeable);

  const [project] = useState(() => currentProject().id);
  const refresh = useCallback(async () => {
    const list = await rpc('conflict.list', { project, roots, reversed });
    if (!alive.current) return list;
    if (list.length) setFiles((old) => (JSON.stringify(old) === JSON.stringify(list) ? old : list));
    return list;
  }, [project, roots, reversed]);

  const working = useRef(false);
  /** 正在写入时不能关闭；写完之后的刷新不必等，否则点“关闭”会没有反应。 */
  const writing = useRef(false);
  // 在外部（终端、提交窗口）解决后同步列表；全部解决即关闭。
  useEffect(() => {
    let seen = useChanges.getState().snapshot;
    return useChanges.subscribe((s) => {
      if (s.snapshot === seen) return;
      seen = s.snapshot;
      if (!working.current) refresh().then((l) => alive.current && !l.length && close(), () => {});
    });
  }, [refresh, close]);

  const work = async (f: () => Promise<void>) => {
    if (working.current) return;
    working.current = writing.current = true;
    setBusy(true);
    const lead = selection.lead;
    try {
      await f();
    } catch (e) {
      const err = toRpcError(e);
      if (!err.canceled) await failed(tr(`Error saving merged data: ${err.message}`, `保存合并结果时出错：${err.message}`));
    } finally {
      writing.current = false;
    }
    try {
      const left = await refresh();
      if (!alive.current) return;
      if (!left.length) return close();
      const keys = new Set(left.map(fileKey));
      setPicked((p) => (selected.some((x) => keys.has(fileKey(x))) ? p : { ids: new Set(), lead }));
    } catch (e) {
      const err = toRpcError(e);
      if (alive.current) await failed(tr(`Error loading revisions to merge: ${err.message}`, `载入待合并的版本时出错：${err.message}`));
    } finally {
      working.current = false;
      if (alive.current) {
        setBusy(false);
        requestAnimationFrame(() => table.current?.focus());
      }
    }
  };
  const accept = (side: 'left' | 'right') => selected.length && void work(() => acceptSide(selected, side, reversed));
  const merge = (list: readonly FileId[] = selected) =>
    void work(async () => {
      // 依次打开；用户取消其中一个即停下，与 IDEA 相同。
      for (const f of list) if ((await mergeConflict(f, reversed, labels)) === 'aborted') return;
    });

  const setExpanded = useCallback((id: string, expanded: boolean) => {
    setCollapsed((c) => {
      const next = new Set(c);
      if (expanded) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const activate = (index: number) => {
    const row = rows[index];
    if (!row) return;
    if (row.hasChildren) setExpanded(row.node.id, !row.expanded);
    else if (canMerge) merge();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[selection.lead];
    if (!row || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === 'ArrowRight' && row.hasChildren && !row.expanded) setExpanded(row.node.id, true);
    else if (e.key === 'ArrowLeft' && row.expanded) setExpanded(row.node.id, false);
    else if (e.key === 'ArrowLeft' && row.parent >= 0) setPicked({ ids: new Set([rows[row.parent].node.id]), lead: row.parent });
    else return;
    e.preventDefault();
  };

  const yours = titles ? columnTitle(titles, 'left') : tr('Yours', '你的');
  const theirs = titles ? columnTitle(titles, 'right') : tr('Theirs', '他们的');
  const columns = useMemo<Column<Row>[]>(
    () => [
      {
        id: 'name',
        title: tr('Name', '名称'),
        flex: true,
        minWidth: 160,
        text: (r) => (r.node.file ? nativePath(r.node.file.path) : r.node.name),
        render: (r, _i, s) => (
          <span className="mrg-name" style={{ paddingLeft: r.depth * 18 }}>
            {grouped && (
              <span className="mrg-arrow" onMouseDown={(e) => r.hasChildren && (e.preventDefault(), e.stopPropagation(), setExpanded(r.node.id, !r.expanded))}>
                {r.hasChildren && <Icon name={r.expanded ? 'chevronDown' : 'chevronRight'} />}
              </span>
            )}
            {r.node.file && !r.node.file.submodule ? <FileIcon path={r.node.file.path} /> : <Icon name="folder" />}
            <span className="mrg-file" data-conflict={!!r.node.file || undefined}>
              <Highlight text={r.node.name} ranges={s.matcher?.match(r.node.name)} />
            </span>
            {r.node.file && !grouped && <span className="mrg-muted ellipsis">{nativePath([multi && getRepo(r.node.file.root)?.name, dirName(r.node.file.path)].filter(Boolean).join('/'))}</span>}
          </span>
        ),
      },
      { id: 'yours', title: yours, width: 150, render: (r) => r.node.file && <span>{sideText(r.node.file.ours)}</span>, text: (r) => (r.node.file ? sideText(r.node.file.ours) : '') },
      { id: 'theirs', title: theirs, width: 150, render: (r) => r.node.file && <span>{sideText(r.node.file.theirs)}</span>, text: (r) => (r.node.file ? sideText(r.node.file.theirs) : '') },
    ],
    [grouped, multi, yours, theirs, setExpanded],
  );

  const menu = (e: ListContextMenuEvent) =>
    openContextMenu({ clientX: e.x, clientY: e.y } as MouseEvent, [
      { text: tr('Merge…', '合并…'), icon: 'merge', disabled: !canMerge, run: () => merge() },
      { text: tr('Accept Yours', '接受你的'), disabled: !selected.length, run: () => void accept('left') },
      { text: tr('Accept Theirs', '接受他们的'), disabled: !selected.length, run: () => void accept('right') },
    ]);

  return (
    <Dialog title={tr('Conflicts', '冲突')} className="mrg-conflicts" sizeKey="merge.conflicts" width={700} height={400} minWidth={460} minHeight={260} context="conflicts" busy={busy} cancelText={tr('Close', '关闭')} onCancel={() => !writing.current && close()}>
      <div className="mrg-description selectable">{labels?.description ?? description ?? tr('Loading merge details…', '正在载入合并详情…')}</div>
      <div className="mrg-conflicts-body">
        <div className="mrg-table">
          <VirtualTable<Row>
            source={rows}
            columns={columns}
            header="full"
            selection={selection}
            onSelectionChange={onSelection}
            onActivate={activate}
            onKeyDown={onKeyDown}
            onContextMenu={menu}
            speedSearchText={(i) => rowsRef.current[i]?.node.name}
            autoFocus
            ariaLabel={tr('Conflicted files', '冲突文件')}
            tableRef={table}
          />
        </div>
        <div className="mrg-buttons">
          <Button disabled={busy || !selected.length} onClick={() => accept('left')}>
            {tr('Accept Yours', '接受你的')}
          </Button>
          <Button disabled={busy || !selected.length} onClick={() => accept('right')}>
            {tr('Accept Theirs', '接受他们的')}
          </Button>
          <Button variant="primary" data-default disabled={busy || !canMerge} tooltip={selected.length && !canMerge ? tr('Submodules and files deleted on both sides cannot be merged', '子模块和两侧都已删除的文件无法合并') : undefined} onClick={() => merge()}>
            {tr('Merge…', '合并…')}
          </Button>
        </div>
      </div>
      <Checkbox checked={grouped} onChange={setGrouped}>
        {tr('Group files by directory', '按目录分组')}
      </Checkbox>
    </Dialog>
  );
}
