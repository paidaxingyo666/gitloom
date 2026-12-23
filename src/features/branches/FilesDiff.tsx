/** 分支与工作树、或两个分支之间的文件列表，附差异预览。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { on, rpc, toRpcError } from '@/api/client';
import type { Root } from '@/api/contract';
import { ToolWindowActions, useTabActive } from '@/app/toolWindowContext';
import { hasService } from '@/app/serviceUtil';
import { DiffPreview } from '@/features/diff/DiffPreview';
import { changeToDiffFile } from '@/features/diff/request';
import type { VersionSpec } from '@/features/diff/request';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { DiffRequest } from '@/services';
import { notifyError } from '@/state/notifications';
import { useUiState } from '@/state/settings';
import { ActionLink, EmptyState, IconButton, Spinner, Splitter, Toolbar, openMenuAt } from '@/ui';
import type { MenuEntry } from '@/ui';
import { ChangesTree, useChangesTree, useSelectedItems } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import './branches.css';

interface Side {
  rev: string;
  label: string;
}

export interface FilesDiffProps {
  roots: Root[];
  a: Side;
  /** null 为当前工作树。 */
  b: Side | null;
  /** 工作树所在分支，仅用于说明文字。 */
  current: string;
}

const REVERSE = { added: 'deleted', deleted: 'added' } as const;

/** 交换左右后增删对调，重命名的新旧路径对调。 */
export function reverseChange(c: ChangeItem): ChangeItem {
  const status = REVERSE[c.status as keyof typeof REVERSE] ?? c.status;
  const swapped = { ...c, status, additions: c.deletions, deletions: c.additions };
  return c.status === 'renamed' && c.oldPath ? { ...swapped, path: c.oldPath, oldPath: c.path } : swapped;
}

export function FilesDiff({ roots, a, b, current }: FilesDiffProps) {
  const [items, setItems] = useState<ChangeItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [swapSetting, setSwap] = useUiState('branches.swapSidesInCompare', false);
  const [preview, setPreview] = useUiState('branches.compareFilesPreview', true);
  const active = useTabActive();
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);
  const seq = useRef(0);
  const stale = useRef(true);
  const rootsKey = roots.join('\0');

  const load = useCallback(async () => {
    const id = ++seq.current;
    stale.current = false;
    try {
      // 后端给出“从 a 到 b”的变化。
      const lists = await Promise.all(rootsKey.split('\0').map(async (root) => (await rpc('diff.files', { root, from: a.rev, to: b?.rev ?? null })).map((c) => ({ ...c, root }))));
      if (id !== seq.current) return;
      setItems(lists.flat());
      setError(null);
    } catch (e) {
      const err = toRpcError(e);
      if (id === seq.current && !err.canceled) setError(tr(`Could not load diff with ${a.label}: ${err.message}`, `无法加载与 ${a.label} 的差异：${err.message}`));
    }
  }, [rootsKey, a.rev, a.label, b?.rev]);

  useEffect(() => {
    stale.current = true;
    return () => void seq.current++;
  }, [load]);
  useEffect(() => {
    if (active && stale.current) void load();
  }, [active, load]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const off = on('repo.changed', (e) => {
      if (!rootsKey.split('\0').includes(e.root)) return;
      stale.current = true;
      clearTimeout(timer);
      if (active) timer = setTimeout(() => void load(), 400);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [rootsKey, load, active]);

  // 与工作树比较时默认工作树在左，与 git diff -R 一致；两个分支比较时按选择次序。
  const reversed = b === null ? !swapSetting : false;
  const shown = useMemo(() => (items && reversed ? items.map(reverseChange) : items), [items, reversed]);
  const left: VersionSpec = { kind: 'revision', rev: a.rev, title: a.label };
  const right: VersionSpec = b ? { kind: 'revision', rev: b.rev, title: b.label } : { kind: 'worktree', title: tr('Current Working Tree', '当前工作树') };
  const [l, r] = reversed ? [right, left] : [left, right];

  const request = (at?: ChangeItem): DiffRequest | null => {
    const chain = tree.diffChain();
    const list = chain.items.length ? chain.items : (shown ?? []);
    const index = at ? Math.max(0, list.indexOf(at)) : chain.index;
    if (!list.length) return null;
    return { key: `branches-diff:${rootsKey}:${a.rev}..${b?.rev ?? ''}`, title: list[index].path.split('/').pop()!, files: list.map((i) => changeToDiffFile(i.root, i, l, r)), index };
  };
  const open = (i?: ChangeItem) => {
    const req = request(i);
    if (req && hasService('openDiff')) services.openDiff(req);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const previewRequest = useMemo(() => (preview && selected.length ? request() : null), [preview, selected, shown]);

  /** 用分支中的版本覆盖工作树中的所选文件；确认与结果提示由历史改写功能负责。 */
  const getFromBranch = async () => {
    const files = selected.map((s) => (reversed ? reverseChange(s) : s));
    try {
      for (const root of new Set(files.map((f) => f.root))) {
        const commit = await rpc('repo.resolve', { root, rev: a.rev });
        if (commit) await services.commitChangesAction('getFromRevision', root, commit, files.filter((f) => f.root === root));
      }
    } catch (e) {
      notifyError(tr('Cannot Copy Changes', '无法复制更改'), e);
    }
  };
  const canGet = selected.length > 0 && hasService('commitChangesAction');
  const menu = (): MenuEntry[] => [
    { text: tr('Show Diff', '显示差异'), icon: 'diff', disabled: !selected.length, run: () => open() },
    !b && { text: tr('Get from Branch', '从分支获取'), icon: 'download', disabled: !canGet, run: getFromBranch },
    { text: tr('Edit Source', '编辑源文件'), icon: 'edit', disabled: selected.length !== 1 || !hasService('openFile'), run: () => services.openFile({ ref: { kind: 'worktree', root: selected[0].root, path: selected[0].path } }) },
  ];

  const list = (
    <div className="br-grow">
      <ChangesTree
        controller={tree}
        items={shown ?? undefined}
        onOpen={open}
        onContextMenu={(e) => openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, menu)}
        dataAttrs={{ 'data-tool-window-focus': true }}
        empty={error ? <EmptyState lines={[error, { link: tr('Retry', '重试'), onClick: () => void load() }]} /> : shown ? tr('No differences', '没有差异') : <Spinner />}
        ariaLabel={tr('Changed files', '更改的文件')}
      />
    </div>
  );
  return (
    <div className="br-panel">
      <ToolWindowActions>
        <IconButton icon="refresh" text={tr('Refresh', '刷新')} onClick={() => void load()} />
      </ToolWindowActions>
      {!b && (
        <div className="br-compare-note selectable">
          {reversed ? (
            <span>{tr('Difference between current working tree on ', '当前工作树（')}<b>{current}</b>{tr(' and files in ', '）与 ')}<b>{a.label}</b>{tr(':', ' 中文件的差异：')}</span>
          ) : (
            <span>{tr('Difference between files in ', '')}<b>{a.label}</b>{tr(' and current working tree on ', ' 中的文件与当前工作树（')}<b>{current}</b>{tr(':', '）的差异：')}</span>
          )}
          <ActionLink onClick={() => setSwap(!swapSetting)}>{tr('Swap branches', '交换两侧')}</ActionLink>
        </div>
      )}
      <Toolbar
        label={tr('Changes', '更改')}
        items={[
          { icon: 'diff', text: tr('Show Diff', '显示差异'), disabled: !selected.length, run: () => open() },
          !b && { icon: 'download', text: tr('Get from Branch', '从分支获取'), description: tr(`Replace file content with its version from branch ${a.label}`, `用分支 ${a.label} 中的版本替换文件内容`), disabled: !canGet, run: () => void getFromBranch() },
          '-',
          { icon: 'expandAll', text: tr('Expand All', '全部展开'), run: () => tree.tree?.expandAll() },
          { icon: 'collapseAll', text: tr('Collapse All', '全部折叠'), run: () => tree.tree?.collapseAll() },
          '-',
          { icon: 'previewDiffRight', text: tr('Show Diff Preview', '显示差异预览'), checked: preview, run: () => setPreview(!preview) },
        ]}
      />
      <Splitter direction="horizontal" defaultSize={0.35} storageKey="branches.compareFilesSplit" className="br-fill" collapsed={preview ? null : 'second'} first={list} second={<DiffPreview request={previewRequest} />} />
    </div>
  );
}
