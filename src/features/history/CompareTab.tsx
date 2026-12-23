/** 目录与某个修订/分支的比较：变更文件树与差异预览。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { on, rpc, toRpcError } from '@/api/client';
import type { FileChange, FileId } from '@/api/contract';
import { useTabActive } from '@/app/toolWindowContext';
import { DiffPreview } from '@/features/diff/DiffPreview';
import { changeToDiffFile } from '@/features/diff/request';
import { tr } from '@/i18n';
import { services } from '@/services';
import type { DiffRequest } from '@/services';
import { runTask } from '@/state/tasks';
import { EmptyState, IconButton, Spinner, Splitter, openMenuAt } from '@/ui';
import { ChangesTree, useChangesTree, useSelectedItems } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import { getRevision } from './getRevision';
import { fileKey } from '@/state/changes';
import { localTitle } from './requests';

export function CompareTab({ file, rev, title }: { file: FileId; rev: string; title: string }) {
  const [files, setFiles] = useState<FileChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const active = useTabActive();
  const tree = useChangesTree();
  const selected = useSelectedItems(tree);

  useEffect(() => {
    if (!active) return;
    let live = true;
    runTask(tr('Comparing…', '正在比较…'), (taskId) => rpc('diff.files', { root: file.root, from: rev, to: null, paths: file.path ? [file.path] : undefined, taskId })).then(
      (r) => live && (setFiles(r), setError(null)),
      (e) => live && setError(toRpcError(e).message),
    );
    return () => {
      live = false;
    };
  }, [version, active]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = on('repo.changed', (e) => {
      if (e.root !== file.root || !e.kinds.some((k) => k === 'worktree' || k === 'head')) return;
      clearTimeout(timer);
      timer = setTimeout(() => setVersion((v) => v + 1), 500);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, []);

  const items = useMemo<ChangeItem[]>(() => (files ?? []).map((c) => ({ ...c, root: file.root })), [files]);
  // 载入后直接显示第一个文件，不必再点一次。
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || !items.length) return;
    picked.current = true;
    const [first] = tree.allItems();
    if (first) tree.selectItem(first);
  }, [items]);
  const requestFor = useCallback(
    (all: readonly ChangeItem[], index: number): DiffRequest => ({
      key: `compare:${fileKey(file)}:${rev}`,
      title: `${title} – ${localTitle()}`,
      index: Math.max(0, index),
      files: all.map((c) => changeToDiffFile(file.root, c, { kind: 'revision', rev, title }, { kind: 'worktree', title: localTitle() })),
      onNavigate: (i) => all[i] && tree.selectItem(all[i]),
    }),
    [rev, title, tree],
  );
  const preview = useMemo(() => (selected.length ? { ...requestFor([selected[0]], 0), key: `compare-preview:${fileKey(file)}:${rev}` } : null), [selected, requestFor]);
  const open = () => {
    const c = tree.diffChain();
    if (c.items.length) services.openDiff(requestFor(c.items, c.index));
  };

  return (
    <div className="hist-tab">
      <div className="hist-toolbar">
        <IconButton icon="refresh" text={tr('Refresh', '刷新')} onClick={() => setVersion(version + 1)} />
        <IconButton icon="diff" text={tr('Show Diff', '显示差异')} disabled={!selected.length} onClick={open} />
        <IconButton icon="expandAll" text={tr('Expand All', '全部展开')} onClick={() => tree.tree?.expandAll()} />
        <IconButton icon="collapseAll" text={tr('Collapse All', '全部折叠')} onClick={() => tree.tree?.collapseAll()} />
        <span className="hist-spacer" />
        <span className="secondary ellipsis">{tr(`Difference between ${title} and the local files`, `${title} 与本地文件之间的差异`)}</span>
      </div>
      <Splitter
        direction="horizontal"
        storageKey="vcs.compareDirectory"
        defaultSize={0.35}
        first={
          <ChangesTree
            controller={tree}
            items={items}
            onOpen={open}
            ariaLabel={tr('Changes', '更改')}
            onContextMenu={({ x, y }) => {
              const picked = tree.selectedItems();
              if (!picked.length) return;
              const [c] = picked;
              openMenuAt({ left: x, right: x, top: y, bottom: y }, [
                { text: tr('Show Diff', '显示差异'), icon: 'diff', run: open },
                { text: tr('Edit Source', '编辑源文件'), icon: 'edit', disabled: picked.length !== 1 || c.status === 'deleted', run: () => services.openFile({ ref: { kind: 'worktree', root: c.root, path: c.path } }) },
                { text: tr('Get', '获取'), icon: 'down', disabled: picked.length !== 1, run: () => void getRevision({ root: c.root, path: c.path }, rev, c.oldPath ?? c.path) },
              ]);
            }}
            empty={
              error ? <EmptyState lines={[tr('Cannot compare', '无法比较'), error, [{ link: tr('Refresh', '刷新'), onClick: () => setVersion(version + 1) }]]} /> : files ? <EmptyState lines={[tr('No changes', '没有差异')]} /> : <Spinner />
            }
          />
        }
        second={<DiffPreview request={preview} emptyText={tr('Select a file to view the diff', '选择文件以查看差异')} />}
      />
    </div>
  );
}
