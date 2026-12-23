/** 分支清理：按前缀筛选，计算是否已合并到目标分支，批量删除。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '@/api/client';
import type { LocalBranch, RepoInfo, Root } from '@/api/contract';
import { formatDate } from '@/features/log/format';
import { plural, tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import { notify, notifyError } from '@/state/notifications';
import { reloadRepos, useRepo } from '@/state/project';
import { runTask } from '@/state/tasks';
import { Button, Checkbox, ComboBox, Dialog, TextField, confirm } from '@/ui';
import { VirtualTable, emptySelection, naturalCompare, selectedRows } from '@/ui/list';
import type { Column } from '@/ui/list';
import './branches.css';
import { errorText } from './execute';
import { branchOf, isProtected } from './refs';
import { announceDeleted } from './remove';

type Merged = 'merged' | 'notMerged' | 'unknown';
const PARALLEL = 4;

/** 可清理的分支：不含当前分支、目标分支、被其他工作树占用的与受保护的。 */
export function cleanable(repo: RepoInfo, target: string, prefix: string): LocalBranch[] {
  return repo.localBranches
    .filter((b) => b.name !== branchOf(repo) && b.name !== target && !b.worktree && !isProtected(b.name) && b.name.startsWith(prefix))
    .sort((a, b) => naturalCompare(a.name, b.name));
}

function CleanupDialog({ root }: { root: Root } & DialogProps<void>) {
  const repo = useRepo(root);
  const [prefix, setPrefix] = useState('');
  const [target, setTarget] = useState(() => ['main', 'master'].find((n) => repo?.localBranches.some((b) => b.name === n)) ?? repo?.branch ?? '');
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [merged, setMerged] = useState<ReadonlyMap<string, Merged>>(new Map());
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(emptySelection);
  const run = useRef(0);
  const rows = useMemo(() => (repo ? cleanable(repo, target, prefix.trim()) : []), [repo, target, prefix]);
  const valid = !!repo?.localBranches.some((b) => b.name === target);
  useEffect(() => {
    run.current++;
    setBusy(false);
    setMerged(new Map());
  }, [target]);
  useEffect(() => () => void run.current++, []);
  const chosen = rows.filter((b) => checked.has(b.name));
  const toggle = (names: string[]) =>
    setChecked((old) => {
      const next = new Set(old);
      const on = names.some((n) => !old.has(n));
      names.forEach((n) => (on ? next.add(n) : next.delete(n)));
      return next;
    });

  const calculate = async () => {
    const id = ++run.current;
    setBusy(true);
    try {
      await runTask(tr('Calculating merge status…', '正在计算合并状态…'), async () => {
        const queue = [...rows];
        const worker = async () => {
          for (let b = queue.shift(); b && id === run.current; b = queue.shift()) {
            const name = b.name;
            const status = await rpc('branch.compare', { root, a: target, b: name }).then(
              (r): Merged => (r.onlyInB === 0 ? 'merged' : 'notMerged'),
              (): Merged => 'unknown',
            );
            if (id !== run.current) return;
            setMerged((m) => new Map(m).set(name, status));
            // 已合并的默认勾选。
            if (status === 'merged') setChecked((c) => new Set(c).add(name));
          }
        };
        await Promise.all(Array.from({ length: PARALLEL }, worker));
      }, { cancellable: false });
    } catch (e) {
      notifyError(tr('Could not calculate merge status', '无法计算合并状态'), e);
    } finally {
      if (id === run.current) setBusy(false);
    }
  };

  const remove = async () => {
    const risky = chosen.filter((b) => merged.get(b.name) !== 'merged').length;
    const ok = await confirm({
      type: risky ? 'warning' : 'question',
      title: tr('Delete Branches', '删除分支'),
      message: [
        tr(`Delete ${chosen.length} selected ${plural(chosen.length, 'branch', 'branches')}?`, `删除所选的 ${chosen.length} 个分支？`),
        risky ? tr(`${risky} of them may contain commits that are not merged to ${target}.`, `其中 ${risky} 个可能含有尚未合并到 ${target} 的提交。`) : '',
      ].filter(Boolean).join('\n'),
      okText: tr('Delete', '删除'),
      danger: true,
    });
    if (!ok) return;
    try {
      const deleted: Parameters<typeof announceDeleted>[0] = [];
      const errors: Parameters<typeof errorText>[0] = [];
      await runTask(
        tr('Deleting branches…', '正在删除分支…'),
        async () => {
          for (const b of chosen) {
            const r = await rpc('branch.delete', { roots: [root], name: b.name, force: true });
            deleted.push(...r.deleted.map((d) => ({ ...d, name: b.name })));
            errors.push(...r.errors);
          }
        },
        { cancellable: false },
      );
      await reloadRepos();
      setChecked(new Set());
      if (deleted.length) announceDeleted(deleted);
      if (errors.length) notify({ type: 'error', title: tr('Could not delete branches', '无法删除分支'), content: errorText(errors) });
    } catch (e) {
      notifyError(tr('Could not delete branches', '无法删除分支'), e);
    }
  };

  const columns = useMemo<Column<LocalBranch>[]>(
    () => [
      { id: 'selected', title: tr('Selected', '选择'), width: 70, render: (b) => <Checkbox checked={checked.has(b.name)} onChange={() => toggle([b.name])} aria-label={b.name} /> },
      { id: 'name', title: tr('Branch Name', '分支名称'), flex: true, minWidth: 140, render: (b) => <span className="ellipsis">{b.name}</span>, text: (b) => b.name },
      { id: 'date', title: tr('Last Commit Date', '最后提交日期'), width: 130, render: (b) => formatDate(b.time * 1000), text: (b) => formatDate(b.time * 1000) },
      { id: 'tracked', title: tr('Tracked Branch', '跟踪的分支'), width: 160, render: (b) => <span className="ellipsis br-gray">{b.tracking?.upstream ?? ''}</span>, text: (b) => b.tracking?.upstream ?? '' },
      {
        id: 'merged', title: tr('Merged to Target', '已合并到目标'), width: 140,
        render: (b) => ({ merged: tr('Merged', '已合并'), notMerged: tr('Not merged', '未合并'), unknown: tr('Unknown', '未知') })[merged.get(b.name) as Merged] ?? '',
      },
    ],
    [checked, merged],
  );
  return (
    <Dialog
      title={tr('Branches Cleanup', '分支清理')}
      width={880}
      height={480}
      sizeKey="branches.cleanup"
      okText={tr('Delete Branches', '删除分支')}
      okDisabled={!chosen.length || busy}
      okDanger
      cancelText={tr('Close', '关闭')}
      onOk={() => void remove()}
      context="cleanup"
    >
      <div className="br-grow br-clean">
        <div className="br-row">
          <label htmlFor="br-clean-prefix">{tr('Filter by Prefix (optional):', '按前缀筛选（可选）：')}</label>
          <TextField id="br-clean-prefix" value={prefix} onChange={setPrefix} width={130} />
          <label htmlFor="br-clean-target">{tr('Target local branch:', '目标本地分支：')}</label>
          <ComboBox id="br-clean-target" value={target} onChange={setTarget} options={repo?.localBranches.map((b) => b.name) ?? []} error={valid ? undefined : tr('Select an existing local branch', '请选择已有的本地分支')} />
          <Button disabled={!valid || !rows.length} onClick={() => (busy ? stop() : void calculate())}>{busy ? tr('Stop', '停止') : tr('Calculate Merge Status', '计算合并状态')}</Button>
        </div>
        <div className="br-box br-grow">
          <VirtualTable<LocalBranch>
            source={rows}
            columns={columns}
            header="full"
            selection={selection}
            onSelectionChange={setSelection}
            onKeyDown={(e) => {
              if (e.key !== ' ') return;
              e.preventDefault();
              toggle(selectedRows(selection).map((i) => rows[i]?.name).filter(Boolean));
            }}
            onActivate={(i) => rows[i] && toggle([rows[i].name])}
            ariaLabel={tr('Branches', '分支')}
            empty={tr('No branches to clean up', '没有可清理的分支')}
          />
        </div>
      </div>
    </Dialog>
  );

  function stop() {
    run.current++;
    setBusy(false);
  }
}

export const cleanupBranches = async (root: Root) => void (await openDialog(CleanupDialog, { root }));
