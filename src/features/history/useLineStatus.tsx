/** 工作区文件的行状态：基准取 HEAD（暂存模式为索引），随编辑重算；工具条附带 changelist / 暂存操作。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { on, rpc, toRpcError } from '@/api/client';
import type { ChangeHunk, FileId, LineFragment } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { fileKey, useChanges } from '@/state/changes';
import { notifyError } from '@/state/notifications';
import { currentProject } from '@/state/project';
import { useSettings, useUiState } from '@/state/settings';
import { Button, Checkbox, DropDownLink, IconButton, openMenuAt } from '@/ui';
import type { LineStatusOptions, LineStatusRange } from '@/ui/editor';
import { openHunkCommit } from '@/features/commit/inPlace';
import { setFileSelection, useFileSelection } from '@/features/commit/inclusion';
import { linesState, toggleLines } from '@/features/commit/lines';
import type { FileDocument } from './fileDocument';
import { isEditable } from './fileDocument';
import { fileName } from './format';
import { headPath } from './revisions';
import { rangeWithContext, spliceLines, stagedStatus, toStatus, withChangelists, wordRanges } from './lineStatusModel';
import type { StatusData } from './lineStatusModel';

const compare = (left: string, right: string, words = false): Promise<LineFragment[]> =>
  left === right ? Promise.resolve([]) : rpc('diff.compare', { left, right, options: { ignorePolicy: 'default', highlightPolicy: words ? 'words' : 'lines' } });

const RECOMPUTE_DELAY = 60;
const NONE: LineStatusRange[] = [];
const overlapping = (hunks: readonly ChangeHunk[], r: LineStatusRange) =>
  hunks.filter(({ work: [s, e], base }) => (s === e || r.work[0] === r.work[1] ? s === r.work[0] && base[0] <= r.base[1] && r.base[0] <= base[1] : s < r.work[1] && r.work[0] < e));

interface Base {
  text: string;
  /** 暂存模式下另需 HEAD 内容，text 为索引内容。 */
  head: string | null;
}

/** 该文件是否有可比较的基准：新增、未跟踪、忽略的文件不显示标记。 */
function useTracked(file: FileId): boolean {
  const key = fileKey(file);
  return useChanges((s) => {
    const snap = s.snapshot;
    if (!snap || snap.unversioned.some((f) => fileKey(f) === key)) return false;
    return !snap.changelists.some((l) => l.changes.some((c) => fileKey(c) === key && c.status === 'added'));
  });
}

export function useLineStatus(doc: FileDocument): LineStatusOptions | undefined {
  const { file } = doc;
  const { text, disk, loads } = doc.use();
  const staging = useSettings((s) => s.git.stagingAreaEnabled);
  const partial = useSettings((s) => s.changes.changelistsEnabled && s.changes.partialChangelistsEnabled) && !staging;
  const [words, setWords] = useUiState('lst.highlightWords', true);
  const tracked = useTracked(file) && !!disk && isEditable(disk);
  const lists = useChanges((s) => s.snapshot?.changelists);
  const [base, setBase] = useState<Base | null>(null);
  const [hunks, setHunks] = useState<{ list: ChangeHunk[]; workHash: string } | null>(null);
  const [status, setStatus] = useState<{ ranges: LineStatusRange[]; baseText: string }>({ ranges: NONE, baseText: '' });

  // ── 基准 ──
  useEffect(() => {
    if (!tracked) return setBase(null);
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const id = ++seq;
      const head = rpc('content.load', { ref: { kind: 'revision', root: file.root, rev: 'HEAD', path: headPath(file) } });
      const index = staging ? rpc('content.load', { ref: { kind: 'index', ...file } }) : null;
      try {
        const [h, i] = await Promise.all([head, index]);
        if (id !== seq) return;
        const main = i ?? h;
        // HEAD 不是完整的普通文本时不能逐行拼回去：当作没有已暂存的块，只能整文件取消暂存。
        const next = isEditable(main) ? { text: main.text, head: i ? (!h.exists || isEditable(h) ? h.text : i.text) : null } : null;
        setBase((b) => (b && next && b.text === next.text && b.head === next.head ? b : next));
      } catch {
        // 空仓库或文件不在 HEAD 中：没有基准，不显示标记。
        if (id === seq) setBase(null);
      }
    };
    void load();
    const off = on('repo.changed', (e) => {
      if (e.root !== file.root || !e.kinds.some((k) => k === 'head' || k === 'state' || (staging && k === 'index'))) return;
      clearTimeout(timer);
      timer = setTimeout(load, 100);
    });
    return () => {
      seq = -1;
      clearTimeout(timer);
      off();
    };
  }, [doc, tracked, staging]);

  // ── 各块所属的 changelist ──
  useEffect(() => {
    if (!partial || !tracked) return setHunks(null);
    let live = true;
    rpc('changes.hunks', { project: currentProject().id, file }).then(
      (r) => live && setHunks({ list: r.hunks, workHash: r.workHash }),
      () => live && setHunks(null),
    );
    return () => {
      live = false;
    };
  }, [doc, partial, tracked, lists, loads]);

  // ── 比较 ──
  const first = useRef(true);
  useEffect(() => {
    if (!base) {
      first.current = true;
      return setStatus({ ranges: NONE, baseText: '' });
    }
    let live = true;
    const run = async () => {
      try {
        if (base.head !== null) {
          const [staged, unstaged] = await Promise.all([compare(base.head, base.text), compare(base.text, text)]);
          if (live) setStatus(stagedStatus(base.head, base.text, text, staged, unstaged));
          return;
        }
        const chunks = await compare(base.text, text);
        if (!live) return;
        const [b, w] = [base.text.split('\n'), text.split('\n')];
        let ranges = chunks.map((c) => toStatus(c.left, c.right, b, w));
        const active = lists?.find((l) => l.active)?.id;
        if (hunks && active) ranges = withChangelists(ranges, hunks.list, active, doc.state.disk?.hash === hunks.workHash && doc.state.disk.text === text, b, w);
        setStatus({ ranges, baseText: base.text });
      } catch {
        // 差异过大：不显示标记。
        if (live) setStatus({ ranges: NONE, baseText: base.text });
      }
    };
    const t = setTimeout(run, first.current ? 0 : RECOMPUTE_DELAY);
    first.current = false;
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [base, text, hunks]);

  return useMemo<LineStatusOptions | undefined>(() => {
    if (!tracked) return undefined;
    const { ranges, baseText } = status;
    return {
      ranges,
      baseText,
      onCopy: (t) => void services.copyToClipboard(t),
      onShowDiff(r) {
        const side = rangeWithContext(baseText.split('\n'), doc.state.text.split('\n'), r);
        const name = fileName(file.path);
        services.openDiff({
          key: `range-diff:${fileKey(file)}`,
          title: tr('Diff for Range', '区间差异'),
          index: 0,
          files: [{
            ...file, status: 'modified',
            left: { ref: { kind: 'text', text: side.left, name }, title: tr('Base revision', '基础修订') },
            right: { ref: { kind: 'text', text: side.right, name }, title: tr('Current', '当前') },
          }],
        });
      },
      wordDiff: words ? async (a, b) => wordRanges(a, b, await compare(a, b, true)) : undefined,
      onOldContextMenu(e, copy) {
        e.preventDefault();
        openMenuAt({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, [
          { text: tr('Copy', '复制'), icon: 'copy', run: copy },
          '-',
          { text: tr('Highlight Words', '高亮单词'), checked: words, run: () => setWords(!words) },
        ]);
      },
      extra(r, close): ReactNode {
        const data = r.data as StatusData | undefined;
        if (data?.staged || data?.unstaged) return <StageButton doc={doc} base={base} data={data} close={close} />;
        return data?.listId && partial ? <ChangelistControls doc={doc} range={r} listId={data.listId} hunks={hunks} close={close} /> : null;
      },
    };
  }, [status, words, tracked, partial, hunks, base, doc]);
}

/** 保存后取得最新的块，再对与 range 重叠的块执行操作。 */
async function withHunks(doc: FileDocument, range: LineStatusRange, run: (own: ChangeHunk[], all: ChangeHunk[], workHash: string) => unknown, project = currentProject().id) {
  try {
    if (!(await doc.save(true))) return;
    const r = await rpc('changes.hunks', { project, file: doc.file });
    await run(overlapping(r.hunks, range), r.hunks, r.workHash);
  } catch (e) {
    notifyError(tr('Operation Failed', '操作失败'), e);
  }
}

const moveLines = (doc: FileDocument, range: LineStatusRange, to: string, project = currentProject().id) =>
  withHunks(doc, range, (own) => own.length && rpc('changes.moveHunks', { project, file: doc.file, hunks: own.map(({ base, work }) => ({ base, work })), to }), project);

export async function moveLinesDialog(doc: FileDocument, range: LineStatusRange) {
  const project = currentProject().id;
  const to = await services.chooseChangelist(tr('Move Lines to Another Changelist', '将行移到其他变更列表'));
  if (to) await moveLines(doc, range, to, project);
}

/** 就地提交这一块。保存后块可能已变化，找不到唯一对应的块时请用户重新核对。 */
const commitLines = (doc: FileDocument, range: LineStatusRange, listId: string, anchor: DOMRect) =>
  withHunks(doc, range, (hit, _all, workHash) => {
    if (hit.length !== 1 || hit[0].changelistId !== listId) throw new Error(tr('The lines have changed. Review the change and try again.', '这些行已有变化，请核对后重试。'));
    openHunkCommit({ file: doc.file, listId, hunk: hit[0], workHash }, anchor);
  });

function ChangelistControls({ doc, range, listId, hunks, close }: { doc: FileDocument; range: LineStatusRange; listId: string; hunks: { list: ChangeHunk[] } | null; close: () => void }) {
  const lists = useChanges((s) => s.snapshot?.changelists) ?? [];
  const selection = useFileSelection(listId, doc.file);
  const own = overlapping(hunks?.list ?? [], range);
  const states = new Set(own.map((h) => linesState(selection, h)));
  const checked = states.size > 1 ? 'mixed' : ([...states][0] ?? 'off');
  return (
    <>
      <DropDownLink
        items={() => [
          ...lists.map((l) => ({
            text: l.name,
            checked: l.id === listId,
            run: () => {
              close();
              if (l.id !== listId) void moveLines(doc, range, l.id);
            },
          })),
          '-' as const,
          {
            text: tr('New Changelist…', '新建变更列表…'),
            run: () => {
              close();
              return moveLinesDialog(doc, range);
            },
          },
        ]}
      >
        {lists.find((l) => l.id === listId)?.name ?? ''}
      </DropDownLink>
      <Checkbox
        checked={checked === 'mixed' ? 'mixed' : checked === 'on'}
        onChange={(on) =>
          void withHunks(doc, range, (target, all, workHash) => {
            const mine = all.filter((h) => h.changelistId === listId);
            const lines = { base: target.map((h) => h.base), work: target.map((h) => h.work) };
            setFileSelection(listId, doc.file, toggleLines(selection, mine, lines, on), { hunks: all, workHash, workText: doc.state.text });
          })
        }
      >
        {tr('Include into commit', '纳入提交')}
      </Checkbox>
      <IconButton
        icon="commit"
        size="small"
        text={tr('Commit This Change…', '提交此更改…')}
        onClick={(e) => {
          const at = e.currentTarget.getBoundingClientRect();
          close();
          void commitLines(doc, range, listId, at);
        }}
      />
    </>
  );
}

function StageButton({ doc, base, data, close }: { doc: FileDocument; base: Base | null; data: StatusData; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const changed = () => new Error(tr('The staged content has changed. Try again.', '暂存内容已变化，请重试。'));
  const run = async () => {
    if (!base || base.head === null) return;
    setBusy(true);
    try {
      const { staged, unstaged } = data;
      const text = staged ? spliceLines(base.text, staged.right, base.head, staged.left) : spliceLines(base.text, unstaged!.left, doc.state.text, unstaged!.right);
      const p = await rpc('content.load', { ref: { kind: 'index', ...doc.file } });
      if (p.text !== base.text) throw changed();
      await rpc('stage.writeIndex', { file: doc.file, text, encoding: p.encoding, bom: p.bom, eol: p.eol === 'none' ? 'lf' : p.eol, expectedHash: p.exists ? p.hash : null });
      close();
    } catch (e) {
      notifyError(data.staged ? tr('Unstage', '取消暂存') : tr('Stage', '暂存'), toRpcError(e).code === 'fileChanged' ? changed() : e);
      setBusy(false);
    }
  };
  return (
    <Button variant="link" disabled={busy} onClick={() => void run()}>
      {data.staged ? tr('Unstage', '取消暂存') : tr('Stage', '暂存')}
    </Button>
  );
}
