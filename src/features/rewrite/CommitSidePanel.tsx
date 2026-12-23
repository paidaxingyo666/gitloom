/** 交互式变基对话框右侧：所选提交的合并改动与提交详情。 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { Hash, LogCommit, Root } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { cancelTask, runTask } from '@/state/tasks';
import { Dialog, Splitter } from '@/ui';
import { ChangesTree, useChangesTree } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import { DiffPreview } from '../diff/DiffPreview';
import { changeToDiffFile } from '../diff/request';
import { CommitDetailsPanel } from '../log/CommitDetailsPanel';
import { zipChanges } from './zipChanges';
import type { ZippedChange } from './zipChanges';

export interface CommitSideHandle {
  openDiff(): void;
}

export function DiffDialog({ request, close }: { request: DiffRequest } & DialogProps<void>) {
  return (
    <Dialog title={request.title} width={960} height={620} minWidth={500} minHeight={300} sizeKey="rewrite.diff" noPadding footer={null} onCancel={() => close()}>
      <DiffPreview request={request} />
    </Dialog>
  );
}

const EMPTY: ZippedChange[] = [];

export function CommitSidePanel({ root, hashes, order, ref }: { root: Root; hashes: Hash[]; /** 全部提交，由旧到新，用于合并多选的改动。 */ order: readonly LogCommit[]; ref?: Ref<CommitSideHandle> }) {
  const sorted = useMemo(() => {
    const set = new Set(hashes);
    return order.filter((c) => set.has(c.hash)).map((c) => c.hash);
  }, [hashes, order]);
  const key = sorted.join(' ');
  const [state, setState] = useState<{ key: string; changes: ZippedChange[]; error?: string } | null>(null);
  const cache = useRef(new Map<string, ZippedChange[]>());
  const tree = useChangesTree();

  useEffect(() => {
    if (!key) return setState({ key, changes: EMPTY });
    const hit = cache.current.get(key);
    if (hit) return setState({ key, changes: hit });
    let alive = true;
    let task: string | undefined;
    // 连续按方向键时不必逐个加载。
    const timer = setTimeout(() => {
      runTask(tr('Loading changes…', '正在加载更改…'), (taskId) => {
        task = taskId;
        return rpc('log.files', { commits: key.split(' ').map((hash) => ({ root, hash })), taskId });
      }).then(
        (files) => {
          const by = new Map(files.map((f) => [f.hash, f]));
          const changes = zipChanges(key.split(' ').flatMap((h) => by.get(h) ?? []));
          cache.current.set(key, changes);
          if (alive) setState({ key, changes });
        },
        (e) => alive && setState({ key, changes: EMPTY, error: toRpcError(e).message }),
      );
    }, 80);
    return () => {
      alive = false;
      clearTimeout(timer);
      if (task) cancelTask(task);
    };
  }, [key, root]);

  const current = state?.key === key ? state : null;
  const shown = state?.changes ?? EMPTY;
  const items = useMemo(() => shown.map((c): ChangeItem => ({ ...c, root, data: c })), [shown, root]);

  const openDiff = (item?: ChangeItem) => {
    if (!current?.changes.length) return;
    const chosen = item ?? tree.selectedItems()[0];
    const title = sorted.length === 1 ? (order.find((c) => c.hash === sorted[0])?.subject ?? sorted[0].slice(0, 8)) : tr(`${sorted.length} commits`, `${sorted.length} 个提交`);
    void openDialog(DiffDialog, {
      request: {
        key: `rewrite.diff:${key}`,
        title,
        files: current.changes.map((c) => changeToDiffFile(root, c, c.left ? { kind: 'revision', rev: c.left } : { kind: 'empty' }, { kind: 'revision', rev: c.right })),
        index: Math.max(0, current.changes.findIndex((c) => c.path === chosen?.path)),
      },
    });
  };
  useImperativeHandle(ref, () => ({ openDiff: () => openDiff() }));

  return (
    <Splitter
      direction="vertical"
      defaultSize={0.6}
      storageKey="rewrite.sideSplit"
      minFirst={80}
      minSecond={60}
      first={
        <ChangesTree
          controller={tree}
          items={items}
          onOpen={(i) => openDiff(i)}
          ariaLabel={tr('Changed files', '更改的文件')}
          empty={!key ? tr('No commits selected', '未选择提交') : !current ? tr('Loading…', '正在加载…') : (current.error ?? tr('No changed files', '没有更改的文件'))}
        />
      }
      second={<CommitDetailsPanel root={root} hashes={sorted} />}
    />
  );
}
