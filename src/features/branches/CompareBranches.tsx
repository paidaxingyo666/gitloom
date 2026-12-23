/** 比较分支：上下两个独立的提交列表，各带过滤器与更改文件。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, toRpcError } from '@/api/client';
import type { CommitFiles, Hash, LogCommit, LogFilter, LogRow, LogViewInfo, Root } from '@/api/contract';
import { hasService } from '@/app/serviceUtil';
import { commitDiffFile } from '@/features/diff/request';
import { tr } from '@/i18n';
import { services } from '@/services';
import { notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { EmptyState, SearchField, Splitter, Spinner, openMenuAt } from '@/ui';
import { AsyncRowSource, emptySelection, selectRow, selectedRows } from '@/ui/list';
import { ChangesTree, useChangesTree } from '@/ui/changes';
import type { ChangeItem } from '@/ui/changes';
import './branches.css';
import { commitRefsMenu } from './branchMenu';
import { CommitTable } from './CommitTable';
import { openLogView } from './logView';
import type { LogView } from './logView';

interface HalfProps {
  roots: Root[];
  /** 范围左端，不含。 */
  start: string;
  end: string;
  id: string;
}

const DEBOUNCE = 250;

/** 一段范围对应的日志视图：打开、过滤、刷新与分页读取。 */
function useRange({ roots, start, end }: Omit<HalfProps, 'id'>, text: string, user: string) {
  const [info, setInfo] = useState<LogViewInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [source] = useState(() => {
    const s: AsyncRowSource<LogRow> = new AsyncRowSource<LogRow>({
      load: (from, count, version) => rpc('log.rows', { viewId: view.current!.info.viewId, version, from, count }),
      onError: (e) => toRpcError(e).code !== 'staleView' && notifyError(tr('Could not load commits', '无法加载提交'), e),
    });
    return s;
  });
  const view = useRef<LogView | null>(null);
  const seq = useRef(0);
  const key = roots.join('\0');
  // 范围始终附带，清空过滤条件时不会丢失。
  const filter = useMemo<LogFilter>(
    () => ({ branches: [`${start}..${end}`], roots: key.split('\0'), ...(text.trim() ? { text: text.trim() } : null), ...(user.trim() ? { users: [user.trim() === 'me' ? '*' : user.trim()] } : null) }),
    [start, end, key, text, user],
  );
  const latest = useRef(filter);
  latest.current = filter;
  const accept = useCallback(
    (v: LogViewInfo, keep: boolean) => {
      if (view.current) view.current.info = v;
      source.setView(v.version, v.rowCount, keep);
      setInfo(v);
      setError(null);
    },
    [source],
  );

  useEffect(() => {
    let alive = true;
    setInfo(null);
    openLogView(latest.current, (v) => alive && accept(v, true)).then(
      (v) => {
        if (!alive) return v.close();
        view.current = v;
        accept(v.info, false);
      },
      (e) => alive && setError(toRpcError(e).message),
    );
    return () => {
      alive = false;
      view.current?.close();
      view.current = null;
    };
  }, [accept, start, end, key, attempt]);

  const first = useRef(true);
  useEffect(() => {
    if (first.current) return void (first.current = false);
    const id = ++seq.current;
    const t = setTimeout(() => {
      const v = view.current;
      if (!v) return;
      rpc('log.setFilter', { viewId: v.info.viewId, filter }).then(
        (r) => id === seq.current && view.current === v && accept(r, false),
        (e) => id === seq.current && !toRpcError(e).canceled && setError(toRpcError(e).message),
      );
    }, DEBOUNCE);
    return () => clearTimeout(t);
  }, [filter, accept]);
  return { info, error, source, retry: () => setAttempt((n) => n + 1) };
}

interface CommitChange extends ChangeItem {
  hash: Hash;
  parent: Hash | null;
}

/** 合并所选提交的更改：每个文件取最旧提交之前到最新提交之后。commits 按新到旧。 */
export function combineChanges(commits: readonly CommitFiles[]): CommitChange[] {
  const out = new Map<string, CommitChange>();
  for (const c of commits) {
    const g = c.groups[0];
    for (const change of g?.changes ?? []) {
      const key = `${c.root}\0${change.path}`;
      const newer = out.get(key);
      if (!newer) out.set(key, { ...change, root: c.root, hash: c.hash, parent: g.parent ?? null });
      else {
        // 在更旧的提交里新增的文件，合起来仍是新增；新增后又删除则没有净变化。
        const status = change.status === 'added' ? (newer.status === 'deleted' ? null : 'added') : newer.status === 'added' ? 'modified' : newer.status;
        if (status) out.set(key, { ...newer, status, oldPath: newer.oldPath ?? change.oldPath, parent: g.parent ?? null });
        else out.delete(key);
      }
    }
  }
  return [...out.values()];
}

function CommitFilesView({ commits, id }: { commits: readonly LogCommit[]; id: string }) {
  const tree = useChangesTree(`branches.compare.${id}`);
  const [files, setFiles] = useState<{ key: string; items: CommitChange[]; error?: string } | null>(null);
  const key = commits.map((c) => `${c.root}@${c.hash}`).join('\n');
  const latest = useRef(commits);
  latest.current = commits;
  useEffect(() => {
    if (!key) return setFiles(null);
    let alive = true;
    // 按住方向键快速移动时只读取停下的那一个。
    const t = setTimeout(() => {
      rpc('log.files', { commits: latest.current.map(({ root, hash }) => ({ root, hash })) }).then(
        (r) => {
          // 合并提交的第一组没有父提交，差异以第一父提交为准。
          const parents = new Map(latest.current.map((c) => [c.hash, c.parents[0] ?? null]));
          if (alive) setFiles({ key, items: combineChanges(r.map((f) => ({ ...f, groups: f.groups.slice(0, 1).map((g) => ({ ...g, parent: g.parent ?? parents.get(f.hash) ?? null })) }))) });
        },
        (e) => alive && setFiles({ key, items: [], error: toRpcError(e).message }),
      );
    }, 80);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key]);
  const open = (at?: ChangeItem) => {
    const chain = tree.diffChain();
    const list = chain.items as CommitChange[];
    if (!list.length || !hasService('openDiff')) return;
    const index = at ? Math.max(0, list.indexOf(at as CommitChange)) : chain.index;
    services.openDiff({ key: `branches-compare:${id}`, title: list[index].path.split('/').pop()!, files: list.map((c) => commitDiffFile(c.root, c, c.hash, c.parent)), index });
  };
  return (
    <div className="br-grow">
      <ChangesTree
        controller={tree}
        items={key ? (files?.items ?? undefined) : []}
        onOpen={open}
        onContextMenu={(e) =>
          openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, () => [{ text: tr('Show Diff', '显示差异'), icon: 'diff', disabled: !tree.selectedItems().length, run: () => open() }])
        }
        empty={!key ? tr('Select commits to view changes', '选择提交以查看更改') : (files?.error ?? (files ? tr('No changes', '没有更改') : <Spinner />))}
        ariaLabel={tr('Changed files', '更改的文件')}
      />
    </div>
  );
}

function Half({ roots, start, end, id }: HalfProps) {
  const [text, setText] = useState('');
  const [user, setUser] = useState('');
  const { info, error, source, retry } = useRange({ roots, start, end }, text, user);
  const [selection, setSelection] = useState(emptySelection);
  const [commits, setCommits] = useState<LogRow[]>([]);
  const table = useRef<HTMLDivElement>(null);
  const filtered = !!(text.trim() || user.trim());
  useEffect(() => setSelection(emptySelection), [text, user, start, end]);
  // 选中行可能尚未载入，数据到达后再取一次。
  useEffect(() => {
    const read = () => {
      const next = selectedRows(selection, 500).map((i) => source.get(i)).filter((c): c is LogRow => !!c);
      setCommits((old) => (old.length === next.length && old.every((c, i) => c.hash === next[i].hash && c.root === next[i].root) ? old : next));
    };
    read();
    const off = source.subscribe(read);
    return () => void off();
  }, [selection, source]);

  const title = tr(`Commits that exist in ${end} but don't exist in ${start}`, `存在于 ${end} 但不存在于 ${start} 的提交`);
  const reset = () => {
    setText('');
    setUser('');
  };
  const empty = error ? (
    <EmptyState lines={[tr('Error loading commits', '加载提交出错'), error, { link: tr('Refresh', '刷新'), onClick: retry }]} />
  ) : !info || (!info.complete && !info.rowCount) ? (
    <EmptyState lines={[tr('Loading commits…', '正在加载提交…')]} />
  ) : filtered ? (
    <EmptyState lines={[tr('No commits matching filters', '没有符合过滤条件的提交'), { link: tr('Reset filters', '重置过滤条件'), onClick: reset }]} />
  ) : (
    <EmptyState lines={[tr(`${start} contains all commits from ${end}`, `${start} 包含来自 ${end} 的所有提交`)]} />
  );
  const show = (c: LogRow | undefined) => c && hasService('showInLog') && services.showInLog(c.root, c.hash);
  const list = (
    <div
      ref={table}
      className="br-grow"
      onKeyDown={(e) => {
        if (e.code !== 'KeyF' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        table.current?.querySelector('input')?.focus();
      }}
    >
      <div className="br-filter">
        <SearchField value={text} onChange={setText} placeholder={tr('Text or hash', '文本或哈希')} width={200} />
        <SearchField value={user} onChange={setUser} placeholder={tr('User (me for yourself)', '用户（me 表示自己）')} width={170} />
        <span className="br-gray ellipsis" title={title}>{title}</span>
        {info && info.rowCount > 0 && <span className="br-gray">{info.rowCount}</span>}
      </div>
      <div className="br-grow">
        <CommitTable
          source={source}
          selection={selection}
          onSelectionChange={setSelection}
          onActivate={(i) => show(source.get(i))}
          onContextMenu={(e) => {
            if (e.row === null) return;
            if (!selectedRows(selection).includes(e.row)) setSelection(selectRow(e.row));
            const c = source.get(e.row);
            if (!c) return;
            openMenuAt({ left: e.x, top: e.y, right: e.x, bottom: e.y }, () => [
              { text: tr('Copy Revision Number', '复制修订号'), icon: 'copy', run: () => services.copyToClipboard(c.hash) },
              { text: tr('Show in Git Log', '在 Git 日志中显示'), disabled: !hasService('showInLog'), run: () => void show(c) },
              '-',
              { text: tr('Cherry-Pick', '优选'), icon: 'cherryPick', disabled: !hasService('cherryPick') || c.inCurrentBranch, run: () => services.cherryPick((commits.some((x) => x.hash === c.hash) ? [...commits].reverse() : [c]).map(({ root, hash }) => ({ root, hash }))) },
              '-',
              ...commitRefsMenu(c.root, c.hash, c.refs),
            ]);
          }}
          empty={empty}
          label={title}
          storageKey={`branches.compare.columns.${id}`}
        />
      </div>
    </div>
  );
  return <Splitter direction="horizontal" defaultSize={0.7} storageKey={`branches.compare.split.${id}`} className="br-fill" first={list} second={<CommitFilesView commits={commits} id={id} />} />;
}

export function CompareBranches({ roots, sel, other }: { roots: Root[]; sel: string; other: string }) {
  if (!roots.some((r) => getRepo(r)))
    return <EmptyState style={{ height: '100%' }} lines={[tr('Repository is no longer available', '仓库已不可用')]} />;
  return (
    <div className="br-panel" data-context="branches.compare" data-testid="compare-branches">
      <Splitter
        direction="vertical"
        defaultSize={0.5}
        storageKey="branches.compare.half"
        className="br-fill"
        first={<Half id="top" roots={roots} start={other} end={sel} />}
        second={<Half id="bottom" roots={roots} start={sel} end={other} />}
      />
    </div>
  );
}
