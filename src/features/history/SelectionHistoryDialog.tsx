/** 选中内容的历史：上半为该片段的差异，下半为修订表与提交消息。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { registerActions, shortcutText } from '@/actions/registry';
import type { Action } from '@/actions/registry';
import { rpc, toRpcError } from '@/api/client';
import type { ContentRef, FileId, FileRevision, LineRange } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { DiffPreview } from '@/features/diff/DiffPreview';
import { AuthorCell, DateCell, authorText, commitDateText, shortHash } from '@/features/log/CommitCells';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { DiffRequest, DiffSide } from '@/services';
import type { DialogProps } from '@/state/dialogs';
import { openDialog } from '@/state/dialogs';
import { notifyError } from '@/state/notifications';
import { useSettings, useUiState } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { Checkbox, Dialog, EmptyState, Spinner, Splitter, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { VirtualTable, emptySelection, fromRows, selectedRows } from '@/ui/list';
import type { Column, RowSelection } from '@/ui/list';
import { fileName } from './format';
import { openCommitOnHosting } from './hosting';
import { showAllAffected } from './historyMenu';

/** run 缺省时只用于在键位设置页列出。 */
export const diffAction = (run?: () => void): Action => ({ id: 'selectionHistory.showDiff', text: () => tr('Show Diff', '显示差异'), shortcut: { mac: 'Mod+D', win: 'Ctrl+D' }, context: 'selectionHistory', hidden: true, isEnabled: () => !!run, run: () => run?.() });

type Revision = FileRevision & { lines: LineRange; changed: boolean };
/** 表中的一行；revision 为 null 是工作区中的 “Local Changes”。 */
interface Row {
  revision: Revision | null;
  lines: LineRange;
}

export const openSelectionHistory = (file: FileId, lines: LineRange, startRev?: string) => {
  void openDialog(SelectionHistoryDialog, { file, lines, startRev });
};

const refOf = (file: FileId, r: Row): ContentRef => (r.revision ? { kind: 'revision', root: file.root, rev: r.revision.hash, path: r.revision.path } : { kind: 'worktree', ...file });
const titleOf = (r: Row) => (r.revision ? shortHash(r.revision.hash) : tr('Local Changes', '本地更改'));

function SelectionHistoryDialog({ file, lines, startRev, close }: { file: FileId; lines: LineRange; startRev?: string } & DialogProps<void>) {
  const [revisions, setRevisions] = useState<Revision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changesOnly, setChangesOnly] = useUiState('vcs.selectionHistory.changesOnly', true);
  const [selection, setSelection] = useState<RowSelection>(emptySelection);
  const [request, setRequest] = useState<DiffRequest | null>(null);
  const commitTime = useSettings((s) => s.log.showCommitTimestamp);

  useEffect(() => {
    let live = true;
    let task = '';
    runTask(tr('Loading selection history', '正在加载选中内容的历史'), (taskId) => ((task = taskId), rpc('history.selection', { ...file, lines, startRev, taskId }))).then(
      (r) => live && setRevisions(r),
      (e) => live && setError(toRpcError(e).message),
    );
    return () => {
      live = false;
      if (task) void rpc('app.cancelTask', { taskId: task }).catch(() => {});
    };
  }, []);

  /** 完整序列，新在前；差异总是与序列中的下一项比较。 */
  const all = useMemo<Row[]>(() => (revisions ? [...(startRev ? [] : [{ revision: null, lines }]), ...revisions.map((r) => ({ revision: r, lines: r.lines }))] : []), [revisions]);
  const texts = useRef(new Map<string, Promise<string>>());
  const slice = async (r: Row): Promise<string> => {
    const key = r.revision?.hash ?? '';
    let p = texts.current.get(key);
    if (!p) texts.current.set(key, (p = rpc('content.load', { ref: refOf(file, r) }).then((c) => c.text)));
    return (await p).split('\n').slice(...r.lines).join('\n');
  };

  const [localChanged, setLocalChanged] = useState(false);
  useEffect(() => {
    if (startRev || all.length < 2) return;
    void Promise.all([slice(all[0]), slice(all[1])]).then(([a, b]) => setLocalChanged(a !== b), () => {});
  }, [all]);
  const rows = useMemo(() => (changesOnly ? all.filter((r) => (r.revision ? r.revision.changed : localChanged)) : all), [all, changesOnly, localChanged]);
  const selected = selectedRows(selection).map((i) => rows[i]).filter((r) => !!r);
  const pair = useMemo<[Row | null, Row] | null>(() => {
    if (!selected.length) return null;
    const last = selected[selected.length - 1];
    return selected.length > 1 ? [last, selected[0]] : [all[all.indexOf(last) + 1] ?? null, last];
  }, [selection, rows]);
  useEffect(() => {
    if (rows.length) setSelection(fromRows([0]));
  }, [rows]);

  const side = async (r: Row | null): Promise<DiffSide> => (r ? { ref: { kind: 'text', text: await slice(r), name: fileName(file.path) }, title: titleOf(r) } : { ref: { kind: 'empty' }, title: '' });
  const makeRequest = async ([a, b]: [Row | null, Row]): Promise<DiffRequest> => {
    const [left, right] = await Promise.all([side(a), side(b)]);
    return { key: `selection-diff:${file.root}:${file.path}`, title: fileName(file.path), index: 0, place: 'history', files: [{ ...file, status: a ? 'modified' : 'added', left, right }] };
  };
  useEffect(() => {
    if (!pair) return setRequest(null);
    let live = true;
    makeRequest(pair).then((r) => live && setRequest(r), (e) => live && notifyError(tr('Show Diff', '显示差异'), e));
    return () => {
      live = false;
    };
  }, [pair]);

  const columns = useMemo<Column<Row>[]>(
    () => [
      { id: 'revision', title: tr('Revision', '修订'), text: titleOf, render: (r) => titleOf(r), resizable: true },
      { id: 'date', title: tr('Date', '日期'), text: (r) => (r.revision ? commitDateText(r.revision, commitTime) : ''), render: (r) => r.revision && <DateCell commit={r.revision} commitTime={commitTime} />, resizable: true },
      { id: 'author', title: tr('Author', '作者'), text: (r) => (r.revision ? authorText(r.revision) : ''), render: (r) => r.revision && <AuthorCell commit={r.revision} />, resizable: true },
      { id: 'message', title: tr('Commit Message', '提交消息'), flex: true, text: (r) => r.revision?.subject ?? '', render: (r) => <span className="ellipsis">{r.revision?.subject}</span> },
    ],
    [commitTime],
  );

  /** 这些动作会打开主窗口里的标签，对话框先让开。 */
  const leave = (fn: () => unknown) => () => {
    close();
    void (async () => {
      try {
        await fn();
      } catch (e) {
        notifyError(tr('Operation Failed', '操作失败'), e);
      }
    })();
  };
  const one = selected.length === 1 ? selected[0].revision : null;
  const showDiff = () => {
    if (pair) leave(async () => services.openDiff(await makeRequest(pair)))();
  };
  const act = useRef(showDiff);
  act.current = showDiff;
  useEffect(
    () => registerActions(diffAction(() => act.current())),
    [],
  );
  const menu = (): MenuEntry[] => [
    { text: tr('Show Diff', '显示差异'), icon: 'diff', shortcut: shortcutText('selectionHistory.showDiff'), disabled: !pair, run: showDiff },
    { text: tr('Compare with Local', '与本地比较'), disabled: !one || !!startRev, run: leave(async () => services.openDiff(await makeRequest([selected[0], all[0]]))) },
    { text: tr('Show All Affected Files', '显示所有受影响的文件'), icon: 'listChanges', disabled: !one || !hasService('showCommitDiff'), run: leave(() => showAllAffected(one!)) },
    { text: tr('Copy Revision Number', '复制修订号'), icon: 'copy', disabled: !one, run: () => void services.copyToClipboard(one!.hash) },
    { text: tr('Show in Git Log', '在 Git 日志中显示'), icon: 'branch', disabled: !one || !hasService('showInLog'), run: leave(() => services.showInLog(one!.root, one!.hash)) },
    '-',
    openCommitOnHosting(file.root, one?.hash),
  ];

  return (
    <Dialog title={tr(`History for Selection: ${fileName(file.path)}`, `选中内容的历史：${fileName(file.path)}`)} sizeKey="selectionHistory" width={960} height={680} minWidth={560} minHeight={400} noPadding footer={null} context="selectionHistory">
      <div className="hist-tab">
        <Splitter
          direction="vertical"
          storageKey="vcs.selectionHistory.main"
          defaultSize={0.55}
          first={<DiffPreview request={request} emptyText={error || !revisions || rows.length ? '' : tr('No changes in the selection', '选中内容没有变化')} />}
          second={
            <>
              <div className="hist-toolbar">
                <Checkbox checked={changesOnly} onChange={setChangesOnly}>{tr('Changes only', '仅显示变化')}</Checkbox>
              </div>
              <Splitter
                direction="horizontal"
                storageKey="vcs.selectionHistory.message"
                defaultSize={0.66}
                first={
                  <VirtualTable
                    source={rows}
                    columns={columns}
                    selection={selection}
                    onSelectionChange={setSelection}
                    autoFocus
                    ariaLabel={tr('Revisions', '修订')}
                    speedSearchText={(i) => `${titleOf(rows[i])} ${rows[i].revision?.subject ?? ''}`}
                    onActivate={showDiff}
                    onContextMenu={({ x, y }) => openMenuAt({ left: x, right: x, top: y, bottom: y }, menu)}
                    empty={error ? <EmptyState lines={[tr('Cannot load the history', '无法加载历史'), error]} /> : revisions ? <EmptyState lines={[tr('No changes in the selection', '选中内容没有变化')]} /> : <Spinner />}
                  />
                }
                second={
                  <div className="hist-message">
                    <div className="hist-message-title">{tr('Commit Message:', '提交消息：')}</div>
                    <div className="hist-message-text selectable" tabIndex={0}>{one?.message}</div>
                  </div>
                }
              />
            </>
          }
        />
      </div>
    </Dialog>
  );
}
