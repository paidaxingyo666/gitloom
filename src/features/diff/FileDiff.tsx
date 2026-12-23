/** 单个文件的差异：载入内容、提示横幅，并按内容选择查看器。 */
import { type ReactNode, type Ref, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { ContentPayload } from '@/api/contract';
import { tr } from '@/i18n';
import type { DiffFile } from '@/services';
import { ListConflictBanner } from '@/features/commit/ListConflictBanner';
import { ActionLink, Banner } from '@/ui';
import type { FoldModel } from '@/ui/editor';
import { type DiffDoc, type DocState, docKey, isLive, openDoc } from './doc';
import { type Side, countChunks, statusText } from './model';
import { BinaryViewer, LateSpinner, OnesideViewer, type ThreeMode, ThreeWayViewer } from './OtherViewers';
import { sameCharset, sameEol } from './SideTitle';
import { SideViewer } from './SideViewer';
import type { ViewSettings } from './settings';
import { UnifiedViewer } from './UnifiedViewer';
import { useChunks } from './useChunks';
import { type Annotations, type LineSpot, type ViewerApi, localContext } from './viewer';
import type { LocalContext } from './lst';

export type ViewerKind = 'loading' | 'error' | 'two' | 'one' | 'binary' | 'three' | 'none';

/** 供工具栏与动作使用的当前状态。 */
export interface FileInfo {
  kind: ViewerKind;
  status: string;
  /** 内容或差异还没有就绪：导航与焦点要等它。 */
  busy: boolean;
  /** 有本可编辑但被锁住或可锁住的一侧。 */
  lockable: boolean;
  folds: FoldModel | null;
  local: LocalContext | null;
  doc: DiffDoc;
  state: DocState;
}

export interface FileDiffProps {
  file: DiffFile;
  view: ViewSettings;
  locked: boolean;
  unlock?: () => void;
  embedded?: boolean;
  line?: number;
  start: 'first' | 'last';
  threeMode?: ThreeMode;
  annotate?: Annotations;
  onCaret(spot: LineSpot): void;
  onFocus?(focused: boolean): void;
  onMenu(e: MouseEvent, side: Side): void;
  onLeave?(dir: 1 | -1): boolean;
  onInfo(info: FileInfo | null): void;
  api: Ref<ViewerApi>;
}

/** 所在标签或窗口的标识，见 settleDocs。 */
export const DocOwner = createContext<string | undefined>(undefined);

/** 切换文件时先保留旧内容，新内容就绪后再替换，避免闪烁；载入慢时盖上进度。 */
function useDoc(file: DiffFile): { doc: DiffDoc | null; pending: boolean } {
  const key = docKey(file);
  const [shown, setShown] = useState<DiffDoc | null>(null);
  const fileRef = useRef(file);
  fileRef.current = file;
  const owner = useContext(DocOwner);
  useEffect(() => {
    const doc = openDoc(fileRef.current, owner);
    if (doc.state.phase !== 'loading') setShown(doc);
    const off = doc.store.subscribe((s) => s.phase !== 'loading' && setShown(doc));
    return () => {
      off();
      doc.dispose();
    };
  }, [key]);
  return { doc: shown, pending: shown?.key !== key };
}

export function FileDiff(p: FileDiffProps) {
  const { doc, pending } = useDoc(p.file);
  return (
    <div className="diff-file" data-pending={pending || undefined}>
      {doc && <LoadedFile {...p} key={viewerKey(doc)} doc={doc} />}
      {pending && <LateSpinner />}
    </div>
  );
}

/** 查看器种类相同则复用编辑器，否则重新挂载。 */
const viewerKey = (d: DiffDoc) => (d.state.phase === 'error' ? 'error' : d.state.merge ? 'three' : 'two');

const isText = (p: ContentPayload) => !p.binary && !p.tooLarge;
/** 连预览也没有。 */
const isTooLarge = (p: ContentPayload) => !!p.tooLarge && !p.binary && !p.text;

export function kindOf(s: DocState): ViewerKind {
  if (s.phase === 'loading') return 'loading';
  if (s.phase === 'error') return 'error';
  if (s.merge) return isText(s.merge.left) && isText(s.merge.right) && isText(s.merge.base) ? 'three' : 'none';
  const [l, r] = [s.left!.payload, s.right!.payload];
  if (!l.exists && !r.exists) return 'none';
  if ((l.exists && isTooLarge(l)) || (r.exists && isTooLarge(r))) return 'none';
  if (l.binary || r.binary) return 'binary';
  return l.exists && r.exists ? 'two' : 'one';
}

function LoadedFile(p: FileDiffProps & { doc: DiffDoc }) {
  const { doc, view } = p;
  const state = useStore(doc.store);
  const kind = kindOf(state);
  // 统一视图没有 “不高亮”。
  const highlight = view.viewer === 'unified' && view.highlightPolicy === 'none' ? 'words' : view.highlightPolicy;
  const data = useChunks(doc, state, view.ignorePolicy, highlight, kind === 'two');
  const [folds, setFolds] = useState<FoldModel | null>(null);
  const [three, setThree] = useState({ n: 0, conflicts: 0 });

  // 只有预览时，开头相同不等于文件相同；差异块也是按截断的文本算出的，应用会丢掉预览之后的内容，因此只读。
  const truncated = kind === 'two' && (state.left!.payload.tooLarge || state.right!.payload.tooLarge);
  const writable = (side: Side): boolean => {
    const c = state[side];
    const s = doc.file[side];
    if (!s.editable || !c || state.external || truncated) return false;
    const x = c.payload;
    return (isLive(s.ref) || s.ref.kind === 'text') && x.exists && isText(x) && !x.lossy && !x.submoduleCommit && !x.isSymlink;
  };
  const can = { left: writable('left'), right: writable('right') };
  // 二进制文件不能编辑，但工作区一侧可以整体替换。
  const canReplace = (side: Side) => kind === 'binary' && !!doc.file[side].editable && doc.file[side].ref.kind === 'worktree';
  const replaceable = { left: canReplace('left') && !p.locked, right: canReplace('right') && !p.locked };
  const lockable = can.left || can.right || canReplace('left') || canReplace('right');
  const editable = useMemo(() => ({ left: can.left && !p.locked, right: can.right && !p.locked }), [can.left, can.right, p.locked]);

  const status =
    kind === 'two'
      ? data.pending
        ? ''
        : view.highlightPolicy === 'none' && view.viewer === 'side'
          ? tr('Differences highlighting is off', '差异高亮已关闭')
          : data.error || (truncated && state.left!.text === state.right!.text)
            ? ''
            : statusText(countChunks(data.chunks), state.left!.text === state.right!.text)
      : kind === 'binary' && state.left!.payload.exists && state.right!.payload.exists
        ? sameBytes(state)
          ? tr('Files contents are identical', '文件内容相同')
          : tr('Files contents are different', '文件内容不同')
        : kind === 'three'
          ? tr(`${three.n} change${three.n === 1 ? '' : 's'}. ${three.conflicts || 'No'} conflict${three.conflicts === 1 ? '' : 's'}.`, `${three.n} 处更改，${three.conflicts} 处冲突。`)
          : '';

  const local = useMemo(() => (kind === 'two' && data.fresh ? localContext({ doc, data }) : null), [doc, data.local, data.selection, data.fresh, kind]);
  const busy = kind === 'loading' || (kind === 'two' && data.pending);
  useEffect(() => {
    p.onInfo({ kind, status, busy, lockable, folds, local, doc, state });
  }, [kind, status, busy, lockable, folds, local, doc, state]);
  useEffect(() => () => p.onInfo(null), []);

  if (kind === 'loading') return null;
  if (kind === 'error')
    return (
      <div className="diff-center">
        <div className="selectable">{tr('Cannot show diff: ', '无法显示差异：') + (state.error?.message ?? '')}</div>
        <ActionLink onClick={() => void doc.load()}>{tr('Reload', '重新加载')}</ActionLink>
      </div>
    );
  if (kind === 'none') return <div className="diff-center">{noneText(state)}</div>;
  if (kind === 'three')
    return <ThreeWayViewer merge={state.merge!} view={view} mode={p.threeMode ?? 'all'} api={p.api} docId={doc.key} start={p.start} onFolds={setFolds} onCount={(n, conflicts) => setThree({ n, conflicts })} />;
  if (kind === 'binary') return <BinaryViewer doc={doc} state={state} api={p.api} editable={editable} writable={replaceable} embedded={p.embedded} />;

  const common = {
    doc, state, view, data, editable, embedded: p.embedded, line: p.line, start: p.start, annotate: p.annotate, onFocus: p.onFocus, onMenu: p.onMenu, onLeave: p.onLeave, onFolds: setFolds, api: p.api,
    unlock: p.locked && lockable ? p.unlock : undefined,
    onCaret: (side: Side, line: number, column: number) => p.onCaret({ side, line, column }),
  };
  return (
    <>
      <Banners doc={doc} state={state} data={data} />
      {doc.file.right.ref.kind === 'worktree' && <ListConflictBanner file={doc.file} text={state.right!.text} />}
      <div className={data.pending && kind === 'two' ? 'diff-viewer diff-pending' : 'diff-viewer'}>
        {kind === 'one' ? (
          <OnesideViewer {...common} side={state.right!.payload.exists ? 'right' : 'left'} />
        ) : view.viewer === 'unified' ? (
          <UnifiedViewer {...common} />
        ) : (
          <SideViewer {...common} />
        )}
      </div>
    </>
  );
}

const sameBytes = (s: DocState) => s.left!.payload.hash === s.right!.payload.hash && s.left!.payload.size === s.right!.payload.size;

function noneText(s: DocState): string {
  if (s.merge) return tr('Cannot show diff for an unknown file type', '无法显示未知文件类型的差异');
  const [l, r] = [s.left!.payload, s.right!.payload];
  if (!l.exists && !r.exists) return tr('Cannot show diff: content not found', '无法显示差异：找不到内容');
  return tr('Files are too large to compare', '文件过大，无法比较');
}

function Banners({ doc, state, data }: { doc: DiffDoc; state: DocState; data: ReturnType<typeof useChunks> }) {
  const [hidden, setHidden] = useState('');
  const [l, r] = [state.left!.payload, state.right!.payload];
  const out: ReactNode[] = [];
  if (state.external)
    out.push(
      <Banner
        key="external"
        type="warning"
        actions={[
          { text: doc.loadExternalText, run: () => doc.resolveExternal('disk') },
          { text: tr('Keep Memory Changes', '保留我的编辑'), run: () => doc.resolveExternal('mine') },
        ]}
      >
        {doc.externalStaged
          ? tr('The staged content was changed while it has unsaved edits.', '有未保存的编辑，而暂存区中的内容已被修改。')
          : tr('The file was changed on disk while it has unsaved edits.', '文件有未保存的编辑，而磁盘上的内容已被修改。')}
      </Banner>,
    );
  if (data.error)
    out.push(
      <Banner key="error" type="warning">
        {data.error === 'tooBig' ? tr('Unable to calculate diff. File is too big and there are too many changes.', '无法计算差异：文件过大且更改过多。') : `${tr('Unable to calculate diff', '无法计算差异')}: ${data.error.message}`}
      </Banner>,
    );
  else if (l.tooLarge || r.tooLarge)
    out.push(
      <Banner key="preview" type="warning">
        {tr('File is too large. Only preview is loaded.', '文件过大，仅加载预览。')}
      </Banner>,
    );
  else if (l.exists && r.exists && data.fresh && state.left!.text === state.right!.text) {
    const eol = !sameEol(l, r);
    const enc = !sameCharset(l, r);
    const text =
      eol && enc
        ? tr('Contents have differences only in line separators and encoding', '内容仅行分隔符和编码不同')
        : eol
          ? tr('Contents have differences only in line separators', '内容仅行分隔符不同')
          : enc
            ? tr('Contents have differences only in encoding', '内容仅编码不同')
            : tr('Contents are identical', '内容相同');
    const id = `${doc.key}|${text}`;
    if (hidden !== id)
      out.push(
        <Banner key="same" type="info" actions={[{ text: tr('Hide', '隐藏'), run: () => setHidden(id) }]}>
          {text}
        </Banner>,
      );
  }
  return <>{out}</>;
}
