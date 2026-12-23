/** 单个文件的历史：修订表、差异预览与提交详情。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerActions } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { on, toRpcError } from '@/api/client';
import type { FileId, FileRevision, Hash } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { useTabActive } from '@/app/toolWindowContext';
import { DiffPreview } from '@/features/diff/DiffPreview';
import { AuthorCell, DateCell, SubjectText, authorText, commitDateText, shortHash } from '@/features/log/CommitCells';
import { CommitDetailsPanel } from '@/features/log/CommitDetailsPanel';
import { tr } from '@/i18n';
import { services } from '@/services';
import { notify } from '@/state/notifications';
import { useProject, useRepo } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { cancelTask, runTask } from '@/state/tasks';
import { DropDownLink, EmptyState, IconButton, Spinner, Splitter, Toolbar, cx, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { VirtualTable, emptySelection, fromRows, isColumnVisible, selectedRows, setColumnVisible } from '@/ui/list';
import type { Column, ColumnState, RowSelection, VirtualListHandle } from '@/ui/list';
import { rootColors } from '@/ui/changes';
import { setShowCommitTime } from './annotateOptions';
import { fileName } from './format';
import { compareWithLocal, historyMenu, selectionDiff, showAllAffected, showDiff, showFileAt } from './historyMenu';
import { commitHostingButton } from './hosting';
import { requestOf } from './requests';
import { loadRevisions, openHistory } from './revisions';
import type { HistoryState } from './revisions';
import './history.css';

export interface FileHistoryProps {
  tabId: string;
  file: FileId;
  /** 从某个修订打开时，只看它及更早的历史。 */
  startRev?: string;
  /** 打开后选中的提交。 */
  select?: Hash;
}

/** get 返回 null 表示没有显示历史标签；此时动作仍登记着，供键位设置页列出。 */
export function historyActions(get: () => { file: FileId; selected: FileRevision[]; reload: () => void } | null): Action[] {
  const base = { context: 'fileHistory', hidden: true } as const;
  const one = () => {
    const c = get();
    return c?.selected.length === 1 ? { file: c.file, revision: c.selected[0] } : null;
  };
  return [
    { ...base, id: 'history.refresh', text: () => tr('Refresh File History', '刷新文件历史'), icon: 'refresh', shortcut: { mac: 'Mod+R', win: 'Ctrl+F5' }, isEnabled: () => !!get(), run: () => get()?.reload() },
    { ...base, id: 'history.showDiff', text: () => tr('Show Diff', '显示差异'), icon: 'diff', shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, isEnabled: () => !!get()?.selected.length, run: () => showDiff(get()!.selected) },
    { ...base, id: 'history.showAffected', text: () => tr('Show All Affected Files', '显示所有受影响的文件'), icon: 'listChanges', shortcut: { mac: 'Mod+Ctrl+A', win: 'Alt+Shift+A' }, isEnabled: () => !!one() && hasService('showCommitDiff'), run: () => showAllAffected(one()!.revision) },
    { ...base, id: 'history.editSource', text: () => tr('Edit Source', '编辑源文件'), shortcut: { mac: 'F4', win: 'F4' }, isEnabled: () => !!one() && one()!.revision.status !== 'deleted', run: () => showFileAt(one()!.revision) },
    { ...base, id: 'history.compareWithLocal', text: () => tr('Compare with Local', '与本地比较'), isEnabled: () => !!one(), run: () => compareWithLocal(one()!.file, one()!.revision) },
  ];
}

const HEAD = 'HEAD';
const ALL = '*';

export function FileHistoryTab({ tabId, file, startRev, select }: FileHistoryProps) {
  const repo = useRepo(file.root);
  const multiRoot = useProject((s) => s.repos.length > 1);
  const active = useTabActive();
  const commitTime = useSettings((s) => s.log.showCommitTimestamp);
  const [branch, setBranch] = useState(startRev ?? HEAD);
  const [columns, setColumns] = useUiState<ColumnState>('vcs.history.columns', {});
  const [preview, setPreview] = useUiState('vcs.history.showDiffPreview', true);
  const [details, setDetails] = useUiState('vcs.history.showDetails', false);
  const [previewBottom, setPreviewBottom] = useUiState('vcs.history.diffPreviewAtBottom', false);
  const [state, setState] = useState<HistoryState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<RowSelection>(emptySelection);
  /** “All branches” 时，属于当前分支的提交以底色区分。 */
  const [mine, setMine] = useState<ReadonlySet<Hash> | null>(null);
  const table = useRef<VirtualListHandle>(null);
  const request = useRef(0);
  const cancel = useRef<() => void>(() => {});
  const revisions = state?.revisions ?? NO_REVISIONS;
  const latest = useRef({ revisions, selection });
  latest.current = { revisions, selection };
  const wanted = useRef<Hash | undefined>(select);

  const reload = useCallback(() => {
    cancel.current();
    const id = ++request.current;
    setLoading(true);
    let close = () => {};
    let task: string | null = null;
    const all = branch === ALL;
    void runTask(tr(`Loading history of ${fileName(file.path)}`, `正在加载 ${fileName(file.path)} 的历史`), (taskId) => {
      task = taskId;
      return new Promise<void>((resolve) => {
        const finish = () => {
          task = null;
          resolve();
        };
        const closeRpc = openHistory(
          { ...file, startRev: branch === HEAD || all ? undefined : branch, allBranches: all },
          (s) => {
            if (s.complete) {
              setLoading(false);
              finish();
            }
            show(s);
          },
          (e) => {
            setLoading(false);
            finish();
            const err = toRpcError(e);
            if (!err.canceled) setError(err.message);
          },
          taskId,
        );
        close = () => {
          closeRpc();
          resolve();
        };
      });
    });
    cancel.current = () => {
      if (task) cancelTask(task);
      close();
    };
    setMine(null);
    if (all)
      loadRevisions(file).then(
        (r) => id === request.current && setMine(new Set(r.map((x) => x.hash))),
        () => {},
      );

    function show(s: HistoryState) {
      const { revisions: old, selection: sel } = latest.current;
      const keep = new Set(selectedRows(sel).map((i) => old[i]?.hash));
      let rows = s.revisions.flatMap((r, i) => (keep.has(r.hash) ? [i] : []));
      if (wanted.current) {
        const at = s.revisions.findIndex((r) => r.hash === wanted.current);
        if (at >= 0) {
          rows = [at];
          wanted.current = undefined;
        } else if (s.complete) {
          missing(wanted.current);
          wanted.current = undefined;
        }
      }
      if (!rows.length && s.revisions.length) rows = [0];
      setSelection(fromRows(rows));
      setError(s.error?.message ?? null);
      setState(s);
      if (s.truncated)
        notify({
          type: 'warning',
          key: `history.truncated:${tabId}`,
          content: tr(`File History: only ${s.revisions.length} revisions were loaded for ${fileName(file.path)}`, `文件历史：${fileName(file.path)} 只加载了 ${s.revisions.length} 个修订`),
        });
    }
    function missing(hash: Hash) {
      const h = shortHash(hash);
      notify({
        type: 'warning',
        content: tr(`${h} does not exist in history for ${fileName(file.path)} in selected branches`, `所选分支中 ${fileName(file.path)} 的历史里没有 ${h}`),
        actions: [
          { text: tr('View and show all branches', '显示所有分支并查看'), run: () => ((wanted.current = hash), setBranch(ALL)) },
          { text: tr('View in Log', '在日志中查看'), run: () => services.showInLog(file.root, hash) },
        ],
      });
    }
  }, [file.root, file.path, branch]);

  useEffect(() => {
    reload();
    return () => {
      request.current++;
      cancel.current();
    };
  }, [reload]);
  // 再次打开同一文件时只换选中的提交。
  useEffect(() => {
    if (!select) return;
    const at = latest.current.revisions.findIndex((r) => r.hash === select);
    if (at >= 0) {
      setSelection(fromRows([at]));
      table.current?.scrollToRow(at, 'center');
    } else wanted.current = select;
  }, [select]);

  // 提交、检出等之后刷新；不在屏幕上时等到显示出来。
  const stale = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = on('repo.changed', (e) => {
      if (e.root !== file.root || !e.kinds.some((k) => k === 'head' || k === 'refs')) return;
      if (!active) {
        stale.current = true;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(reload, 300);
    });
    if (active && stale.current) {
      stale.current = false;
      reload();
    }
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [active, reload]);

  const selected = useMemo(() => selectedRows(selection).map((i) => revisions[i]).filter((r) => !!r), [selection, revisions]);
  const diff = useMemo(() => {
    const f = selectionDiff(selected);
    return f && { ...requestOf([f], 0, { key: `history-preview:${tabId}` }), place: 'history' as const };
  }, [selected, tabId]);
  const hashes = useMemo(() => selected.map((r) => r.hash), [selected]);

  // 快捷键作用于当前显示的历史标签。
  const act = useRef({ file, selected, reload });
  act.current = { file, selected, reload };
  useEffect(() => {
    if (!active) return;
    return registerActions(...historyActions(() => act.current));
  }, [active]);

  const colors = useProject((s) => s.repos);
  const cols = useMemo<Column<FileRevision>[]>(() => {
    const color = rootColors(colors).get(file.root);
    const c: Column<FileRevision>[] = [
      { id: 'author', title: tr('Author', '作者'), text: authorText, render: (r) => <AuthorCell commit={r} />, resizable: true, reorderable: true, hideable: true },
      { id: 'date', title: tr('Date', '日期'), text: (r) => commitDateText(r, commitTime), render: (r) => <DateCell commit={r} commitTime={commitTime} />, resizable: true, reorderable: true, hideable: true },
      { id: 'subject', title: tr('Subject', '主题'), flex: true, text: (r) => r.subject, render: (r) => <SubjectText commit={r} />, reorderable: true },
      { id: 'hash', title: tr('Hash', '哈希'), text: (r) => shortHash(r.hash), render: (r) => <span className="mono">{shortHash(r.hash)}</span>, resizable: true, reorderable: true, hideable: true, hiddenByDefault: true },
    ];
    if (multiRoot) c.unshift({ id: 'root', title: tr('Root', '仓库'), width: 10, padding: 0, render: () => <span className="hist-root" style={{ background: color }} title={repo?.name} /> });
    return c;
  }, [commitTime, multiRoot, colors, repo?.name]);

  const columnItems = (): MenuEntry[] => cols.filter((c) => c.hideable).map((c) => ({ text: c.title, keepOpen: true, checked: isColumnVisible(c, columns), run: () => setColumns(setColumnVisible(c, columns, !isColumnVisible(c, columns))) }));
  const branchText = branch === HEAD ? HEAD : branch === ALL ? tr('All branches', '所有分支') : /^[0-9a-f]{40}/.test(branch) ? shortHash(branch) : branch;
  const branchItems = (): MenuEntry[] => {
    const item = (value: string, text = value): MenuEntry => ({ text, checked: branch === value, run: () => setBranch(value) });
    return [
      item(HEAD),
      item(ALL, tr('All branches', '所有分支')),
      '-',
      ...(repo?.localBranches ?? []).slice(0, 100).map((b) => item(b.name)),
      !!repo?.remoteBranches.length && { text: tr('Remote Branches', '远程分支'), submenu: () => repo!.remoteBranches.slice(0, 500).map((b) => item(b.name)) },
    ];
  };

  const empty = error ? (
    <EmptyState lines={[tr('Error calculating file history', '计算文件历史时出错'), error, [{ link: tr('Refresh', '刷新'), onClick: reload }]]} />
  ) : loading ? (
    <Spinner />
  ) : (
    <EmptyState lines={[tr('No revisions found', '没有找到修订'), [branch !== HEAD ? { link: tr('Reset filters', '重置过滤器'), onClick: () => setBranch(HEAD) } : { link: tr('Refresh', '刷新'), onClick: reload }]]} />
  );

  const list = (
    <VirtualTable
      source={revisions as FileRevision[]}
      columns={cols}
      columnState={columns}
      onColumnStateChange={setColumns}
      header="invisible"
      selection={selection}
      onSelectionChange={setSelection}
      tableRef={table}
      autoFocus
      ariaLabel={tr(`History: ${fileName(file.path)}`, `历史：${fileName(file.path)}`)}
      dataAttrs={{ 'data-tool-window-focus': active }}
      speedSearchText={(i) => (revisions[i] ? `${revisions[i].subject} ${authorText(revisions[i])}` : '')}
      rowClass={(r) => cx(r?.status === 'deleted' && 'hist-deleted', r && mine?.has(r.hash) && 'hist-mine')}
      onActivate={() => showDiff(act.current.selected)}
      onHeaderContextMenu={({ x, y }) => openMenuAt({ left: x, right: x, top: y, bottom: y }, columnItems)}
      onContextMenu={({ x, y }) => openMenuAt({ left: x, right: x, top: y, bottom: y }, () => historyMenu(file, act.current.selected))}
      empty={empty}
    />
  );

  return (
    <div className="hist-tab" data-context="fileHistory">
      <div className="hist-toolbar">
        <DropDownLink items={branchItems} className="hist-branch">
          {tr('Branch:', '分支：')} {branchText}
        </DropDownLink>
        <Toolbar
          label={tr('File History', '文件历史')}
          items={[
            '-',
            'history.refresh',
            'history.showDiff',
            'history.showAffected',
            '-',
            {
              icon: 'viewOptions',
              text: tr('View Options', '视图选项'),
              menu: () => [
                { header: tr('Show', '显示') },
                { text: tr('Commit Timestamp', '提交时间'), checked: commitTime, run: () => void setShowCommitTime(!commitTime) },
                { text: tr('Columns', '列'), submenu: columnItems },
                {
                  text: tr('Layout', '布局'),
                  submenu: () => [
                    { text: tr('Show Details', '显示详情'), checked: details, run: () => setDetails(!details) },
                    { text: tr('Show Diff Preview', '显示差异预览'), checked: preview, run: () => setPreview(!preview) },
                    { text: tr('Diff Preview Location', '差异预览位置'), submenu: () => [{ text: tr('Bottom', '底部'), checked: previewBottom, run: () => setPreviewBottom(true) }, { text: tr('Right', '右侧'), checked: !previewBottom, run: () => setPreviewBottom(false) }] },
                  ],
                },
              ],
            },
            '-',
            commitHostingButton(file.root, hashes.length === 1 ? hashes[0] : undefined),
          ]}
        />
        <span className="hist-spacer" />
        {loading && revisions.length > 0 && <Spinner size={16} />}
        <IconButton icon="branch" text={tr('Show in Git Log', '在 Git 日志中显示')} disabled={selected.length !== 1 || !hasService('showInLog')} onClick={() => services.showInLog(file.root, selected[0].hash)} />
      </div>
      {error && revisions.length > 0 && <div className="hist-error">{tr('Error calculating file history', '计算文件历史时出错')}: {error}</div>}
      <Splitter
        direction={previewBottom ? 'vertical' : 'horizontal'}
        storageKey={`vcs.history.diffPreview${previewBottom ? 'Bottom' : ''}`}
        defaultSize={previewBottom ? 0.5 : 0.55}
        collapsed={preview ? null : 'second'}
        first={
          <Splitter
            direction="vertical"
            storageKey="vcs.history.details"
            defaultSize={0.7}
            collapsed={details ? null : 'second'}
            first={list}
            second={details ? <CommitDetailsPanel root={file.root} hashes={hashes} /> : null}
          />
        }
        second={preview ? <DiffPreview request={diff} emptyText={tr('Select a revision to view the diff', '选择修订以查看差异')} /> : null}
      />
    </div>
  );
}

const NO_REVISIONS: FileRevision[] = [];
