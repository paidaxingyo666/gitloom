/** Push 对话框右侧：所选提交的改动文件与单个提交的详情。 */
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { eventShortcut, formatShortcut } from '@/actions/registry';
import { rpc, toRpcError } from '@/api/client';
import type { LogCommit } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { changeToDiffFile } from '@/features/diff/request';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { services } from '@/services';
import type { DiffRequest } from '@/services';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { useUiState } from '@/state/settings';
import { Dialog, EmptyState, openMenuAt, Spinner, Splitter, Toolbar } from '@/ui';
import { ChangesTree, useChangesTree, useSelectedItems } from '@/ui/changes';
import type { ChangeItem, Grouping } from '@/ui/changes';
import { CommitDetailsPanel, DiffPreview } from './panels';

function DiffDialog({ request }: DialogProps<void> & { request: DiffRequest }) {
  return (
    <Dialog title={request.title} sizeKey="push.diff" width={1000} height={640} minWidth={480} minHeight={300} noPadding cancelText={tr('Close', '关闭')} context="push.diff">
      <Suspense fallback={null}><DiffPreview request={request} /></Suspense>
    </Dialog>
  );
}

/** 等待稍久才显示转圈，快速切换选择时不闪烁。 */
function useLater(active: boolean): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!active) return setOn(false);
    const t = setTimeout(() => setOn(true), 300);
    return () => clearTimeout(t);
  }, [active]);
  return active && on;
}

const SHOW_DIFF = 'Mod+D';
const EDIT_SOURCE = isMac ? 'Mod+Down' : 'F4';

export interface PushChangesProps {
  /** 新 → 旧。 */
  commits: LogCommit[];
  /** 恰好选中一个提交（而非仓库）时才能显示详情。 */
  single: LogCommit | null;
  keyRef: RefObject<((e: KeyboardEvent) => void) | null>;
}

export function PushChanges({ commits, single, keyRef }: PushChangesProps) {
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);
  const [grouping, setGrouping] = useUiState<Grouping>('push.grouping', { directory: true, repository: true });
  const [details, setDetails] = useUiState('push.showDetails', true);
  const [data, setData] = useState<{ items: ChangeItem[]; error?: string }>({ items: [] });
  const [loading, setLoading] = useState(false);
  const spinning = useLater(loading);
  const key = commits.map((c) => c.root + c.hash).join();
  const latest = useRef(commits);
  latest.current = commits;

  useEffect(() => {
    if (!key) {
      setLoading(false);
      setData({ items: [] });
      return;
    }
    let alive = true;
    setLoading(true);
    // 按住方向键连续移动时只为最后停留的提交请求。
    const t = setTimeout(() => {
      rpc('sync.pushFiles', { commits: latest.current.map((c) => ({ root: c.root, hash: c.hash })) })
        .then((r) => alive && setData({ items: r.flatMap((x) => x.changes.map((c) => ({ ...c, root: x.root }))) }))
        .catch((e) => alive && setData({ items: [], error: toRpcError(e).message }))
        .finally(() => alive && setLoading(false));
    }, 60);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key]);

  /** 多个提交合并显示：左侧为最早提交之前，右侧为最新提交。 */
  const request = (): DiffRequest | null => {
    const { items, index } = tree.diffChain();
    if (!items.length) return null;
    return {
      key: 'push.diff',
      title: tr('Changes to Push', '待推送的更改'),
      index: Math.max(0, index),
      files: items.map((i) => {
        const own = commits.filter((c) => c.root === i.root);
        const parent = own[own.length - 1].parents[0];
        return changeToDiffFile(i.root, i, parent ? { kind: 'revision', rev: parent } : { kind: 'empty' }, { kind: 'revision', rev: own[0].hash });
      }),
    };
  };
  const showDiff = () => {
    const r = request();
    if (r) void openDialog(DiffDialog, { request: r });
  };
  const editable = hasService('editSource') && selected.length > 0 && selected.some((i) => i.status !== 'deleted');
  const editSource = () => selected.filter((i) => i.status !== 'deleted').slice(0, 10).forEach((i) => services.editSource({ root: i.root, path: i.path }));

  keyRef.current = (e) => {
    const s = eventShortcut(e.nativeEvent);
    if (s === SHOW_DIFF) showDiff();
    else if (s === EDIT_SOURCE || s === 'F4') editable && editSource();
    else return;
    e.preventDefault();
  };

  const setGroup = (k: keyof Grouping) => setGrouping({ ...grouping, [k]: !grouping[k] });
  const toolbar = (
    <Toolbar
      label={tr('Changes', '更改')}
      className="push-toolbar"
      items={[
        { icon: 'diff', text: tr('Show Diff', '显示差异'), shortcut: formatShortcut(SHOW_DIFF), disabled: !data.items.length, run: showDiff },
        { icon: 'edit', text: tr('Edit Source', '编辑源文件'), shortcut: formatShortcut(EDIT_SOURCE), disabled: !editable, run: editSource },
        '-',
        {
          icon: 'viewOptions',
          text: tr('Group By', '分组依据'),
          menu: () => [
            { header: tr('Group By', '分组依据') },
            { text: tr('Directory', '目录'), checked: grouping.directory, keepOpen: true, run: () => setGroup('directory') },
            { text: tr('Repository', '仓库'), checked: grouping.repository, keepOpen: true, run: () => setGroup('repository') },
          ],
        },
        { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
        { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
        '-',
        {
          icon: 'previewDiffBottom',
          text: tr('Show Details', '显示详情'),
          checked: details && !!single,
          disabled: !single,
          description: single ? undefined : tr('Select to show commit details', '选中提交以显示提交详情'),
          run: () => setDetails(!details),
        },
      ]}
    />
  );
  const files = (
    <div className="push-changes">
      {toolbar}
      <div className="push-files">
        <ChangesTree
          controller={tree}
          items={data.items}
          grouping={grouping}
          onOpen={showDiff}
          onContextMenu={({ x, y, node }) =>
            node &&
            openMenuAt(new DOMRect(x, y, 0, 0), [
              { text: tr('Show Diff', '显示差异'), icon: 'diff', shortcut: formatShortcut(SHOW_DIFF), run: showDiff },
              { text: tr('Edit Source', '编辑源文件'), icon: 'edit', shortcut: formatShortcut(EDIT_SOURCE), disabled: !editable, run: editSource },
            ])
          }
          ariaLabel={tr('Changed files', '更改的文件')}
          empty={loading ? <span /> : <EmptyState lines={[data.error ?? (commits.length ? tr('No differences', '没有差异') : tr('No commits selected', '未选择提交'))]} />}
        />
        {spinning && <div className="push-loading"><Spinner /></div>}
      </div>
    </div>
  );
  const hashes = useMemo(() => (single ? [single.hash] : []), [single]);
  return (
    <Splitter
      direction="vertical"
      defaultSize={0.67}
      storageKey="push.detailsSplit"
      collapsed={single && details ? null : 'second'}
      first={files}
      second={single ? <Suspense fallback={null}><CommitDetailsPanel root={single.root} hashes={hashes} /></Suspense> : null}
    />
  );
}
