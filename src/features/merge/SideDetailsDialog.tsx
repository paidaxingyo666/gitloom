/** “显示详情”：某一侧带来的提交及其变更。 */
import { rpc, toRpcError } from '@/api/client';
import type { FileChange, FileId, LogCommit, LogViewInfo, SideTitle } from '@/api/contract';
import { useEffect, useMemo, useState } from 'react';
import { lang, tr } from '@/i18n';
import { commitDiffFile } from '@/features/diff/request';
import { type DialogProps, openDialog } from '@/state/dialogs';
import { currentProject } from '@/state/project';
import { Banner, Checkbox, Dialog, EmptyState, Spinner, Splitter } from '@/ui';
import { type ChangeItem, ChangesTree, useChangesTree } from '@/ui/changes';
import { type Column, type RowSelection, VirtualTable, emptySelection, firstSelected, selectRow } from '@/ui/list';
import { openCompare } from './compare';

interface Props extends DialogProps<void> {
  file: FileId;
  side: SideTitle;
  title: string;
}

export function showSideDetails(file: FileId, title: SideTitle, which: 'left' | 'right') {
  const name = which === 'left' ? tr('Yours', '你的') : tr('Theirs', '他们的');
  const who = title.branch ?? title.hash?.slice(0, 8) ?? '';
  void openDialog(SideDetailsDialog, { file, side: title, title: tr(`Commits in ${who || name}`, `${who || name} 中的提交`) });
}

/** 冲突两侧的提交通常不多；过多时只列最近的。 */
const LIMIT = 2000;

async function loadRange(file: FileId, range: { from: string; to: string }, byFile: boolean, alive: () => boolean): Promise<LogCommit[]> {
  let view: LogViewInfo = await rpc('log.open', {
    project: currentProject().id,
    filter: { branches: [`${range.from}..${range.to}`], roots: [file.root], ...(byFile && { paths: [{ ...file, isDirectory: false }] }) },
    options: { sort: 'off', showLongEdges: false },
  });
  try {
    // 先返回的可能只是最近一批；等到全量载入。
    for (let wait = 60; !view.complete && alive(); wait = Math.min(wait * 1.5, 1000)) {
      await new Promise((r) => setTimeout(r, wait));
      view = await rpc('log.refresh', { viewId: view.viewId });
    }
    return view.rowCount ? await rpc('log.rows', { viewId: view.viewId, version: view.version, from: 0, count: Math.min(view.rowCount, LIMIT) }) : [];
  } finally {
    void rpc('log.close', { viewId: view.viewId }).catch(() => {});
  }
}

function SideDetailsDialog({ file, side, title, close }: Props) {
  const [byFile, setByFile] = useState(true);
  const [commits, setCommits] = useState<LogCommit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<RowSelection>(emptySelection);
  const { range, hash } = side;
  useEffect(() => {
    let alive = true;
    setCommits(null);
    setError(null);
    (range ? loadRange(file, range, byFile, () => alive) : rpc('log.details', { commits: [{ root: file.root, hash: hash! }] }))
      .then((list) => {
        if (!alive) return;
        setCommits(list);
        setSelection(selectRow(list.length ? 0 : -1));
      })
      .catch((e) => {
        if (!alive) return;
        setCommits([]);
        setError(toRpcError(e).message);
      });
    return () => {
      alive = false;
    };
  }, [file, range, hash, byFile]);

  const columns = useMemo<Column<LogCommit>[]>(() => {
    const date = new Intl.DateTimeFormat(lang(), { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return [
      { id: 'subject', title: tr('Subject', '主题'), flex: true, render: (c) => <span className="ellipsis">{c.subject}</span>, text: (c) => c.subject },
      { id: 'author', title: tr('Author', '作者'), width: 120, render: (c) => <span className="ellipsis">{c.author.name || c.author.email}</span>, text: (c) => c.author.name },
      { id: 'date', title: tr('Date', '日期'), width: 140, render: (c) => date.format(c.authorTime), text: (c) => date.format(c.authorTime) },
    ];
  }, []);
  const current = commits?.[firstSelected(selection)] ?? null;
  return (
    <Dialog title={title} sizeKey="merge.details" width={860} height={520} minWidth={480} minHeight={260} noPadding onCancel={() => close()} footerLeft={range && <Checkbox checked={byFile} onChange={setByFile}>{tr('Filter by conflicted file', '按冲突文件筛选')}</Checkbox>}>
      {error && <Banner type="error">{error}</Banner>}
      <div className="mrg-details">
        <Splitter
          direction="horizontal"
          defaultSize={0.55}
          storageKey="merge.detailsSplit"
          minFirst={200}
          minSecond={160}
          first={
            commits ? (
              <VirtualTable
                source={commits}
                columns={columns}
                multi={false}
                selection={selection}
                onSelectionChange={setSelection}
                autoFocus
                ariaLabel={tr('Commits', '提交')}
                speedSearchText={(i) => commits[i]?.subject}
                empty={<EmptyState lines={[byFile && range ? tr('No commits change the conflicted file', '没有提交改动此冲突文件') : tr('No commits', '没有提交')]} />}
              />
            ) : (
              <div className="mrg-center">
                <Spinner />
              </div>
            )
          }
          second={<CommitView commit={current} />}
        />
      </div>
    </Dialog>
  );
}

function CommitView({ commit }: { commit: LogCommit | null }) {
  const tree = useChangesTree();
  const [data, setData] = useState<{ items: ChangeItem[]; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = commit?.root;
  const hash = commit?.hash;
  useEffect(() => {
    setData(null);
    setError(null);
    if (!root || !hash) return;
    let alive = true;
    const commits = [{ root, hash }];
    Promise.all([rpc('log.files', { commits }), rpc('log.details', { commits })])
      .then(([files, details]) => {
        if (alive) setData({ items: (files[0]?.groups[0]?.changes ?? []).map((c: FileChange): ChangeItem => ({ ...c, root })), message: details[0]?.message ?? '' });
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [root, hash]);
  if (!commit) return <EmptyState lines={[tr('Select a commit to view changes', '选择提交以查看更改')]} />;
  if (error) return <Banner type="error">{error}</Banner>;
  if (!data)
    return (
      <div className="mrg-center">
        <Spinner />
      </div>
    );
  const open = (item: ChangeItem) => {
    const files = tree.allItems().map((x) => commitDiffFile(commit.root, x, commit.hash, commit.parents[0] ?? null));
    openCompare({ key: `log:merge:${commit.hash}`, title: `${item.path} (${commit.hash.slice(0, 8)})`, files, index: Math.max(0, files.findIndex((f) => f.path === item.path)), place: 'log' });
  };
  return (
    <Splitter
      direction="vertical"
      defaultSize={0.6}
      storageKey="merge.detailsMessageSplit"
      first={
        <ChangesTree
          controller={tree}
          items={data.items}
          ariaLabel={tr('Changed files', '变更的文件')}
          onOpen={(item) => open(item)}
          empty={<EmptyState lines={[tr('No changed files', '没有变更的文件')]} />}
        />
      }
      second={
        <div className="mrg-commit selectable">
          <pre>{data.message}</pre>
          <div className="mrg-muted">
            {commit.hash.slice(0, 8)} {commit.author.name} &lt;{commit.author.email}&gt;
          </div>
        </div>
      }
    />
  );
}
