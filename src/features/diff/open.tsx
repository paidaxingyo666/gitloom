/** 差异标签页与独立窗口，以及打开它们的服务。 */
import { useCallback, useId, useRef, useState } from 'react';
import { useEditorStatus, useFocusOnActivate } from '@/app/toolWindowContext';
import { tr } from '@/i18n';
import type { DiffRequest } from '@/services';
import { openDialog, useDialogs, type DialogProps } from '@/state/dialogs';
import { activateToolWindow, closeEditor, openEditor, useLayout } from '@/state/layout';
import { getSettings, setUiState } from '@/state/settings';
import { Dialog, fileIcon } from '@/ui';
import { settleDocs } from './doc';
import { DocOwner, type FileInfo } from './FileDiff';
import type { DiffController } from './controller';
import { DiffPanel } from './Panel';
import { swapped } from './temporary';
import type { LineSpot } from './viewer';

export const WINDOW_KEY = 'diff.window';

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** 预览标签的标题随文件变化；其余标签在标题本身就是文件名时跟随。 */
function titleOf(r: DiffRequest): string {
  const file = r.files[r.index];
  const base = baseName(file?.path ?? '');
  const name = file?.submodule ? tr(`${base} (Submodule)`, `${base}（子模块）`) : base;
  if (r.preview && r.files[r.index]?.local) return tr(`Commit: ${name}`, `提交：${name}`);
  return r.files.some((f) => baseName(f.path) === r.title) ? name : r.title;
}

const EOL = { lf: 'LF', crlf: 'CRLF', cr: 'CR', mixed: 'Mixed', none: undefined } as const;

interface TabProps {
  request: DiffRequest;
  focusToken?: number;
}

const tabOf = (request: DiffRequest, focusToken?: number) => ({
  id: request.key,
  title: titleOf(request),
  icon: request.files.length > 1 && !request.preview ? 'diff' : fileIcon(request.files[request.index].path),
  tooltip: request.files[request.index].path,
  component: DiffTab,
  props: { request, focusToken } satisfies TabProps,
  preview: request.preview,
  beforeClose: () => settleDocs(request.key),
});

/** 原地更新标签而不激活它。 */
const replaceTab = (id: string, request: DiffRequest) =>
  useLayout.setState((s) => ({ editors: s.editors.map((e) => (e.id === id ? { ...e, ...tabOf(request, e.props.focusToken), preview: e.preview } : e)) }));

/** 打开标签前焦点所在的元素，关闭时归还。 */
const origins = new Map<string, HTMLElement>();

function DiffTab({ request, focusToken }: TabProps) {
  const id = request.key;
  const [shown, setShown] = useState<{ info: FileInfo | null; spot: LineSpot | null }>({ info: null, spot: null });
  const onStatus = useCallback((info: FileInfo | null, spot: LineSpot | null) => setShown({ info, spot }), []);
  const panel = useRef<{ controller(): DiffController | null }>(null);
  const body = useRef<HTMLDivElement>(null);
  useFocusOnActivate(() => {
    const api = panel.current?.controller()?.api;
    if (api) api.focus();
    else body.current?.querySelector<HTMLElement>('[data-diff]')?.focus();
  });
  const file = request.files[request.index];
  const { info, spot } = shown;
  const side = spot?.side ?? 'right';
  const content = info?.state[side]?.payload;
  useEditorStatus(id, {
    path: file.path,
    ...(content?.exists && !content.binary && spot
      ? { line: spot.line + 1, column: spot.column + 1, eol: EOL[content.eol], encoding: content.bom ? `${content.encoding} (BOM)` : content.encoding, readOnly: !file[side].editable }
      : null),
  });
  const close = async () => {
    const back = origins.get(id);
    if (!(await closeEditor(id))) return;
    origins.delete(id);
    if (back?.isConnected && back.getClientRects().length) back.focus();
    else if (file.local) activateToolWindow('commit');
  };
  return (
    <div
      className="diff-tab"
      ref={body}
      onKeyDown={(e) => {
        // 查找条、弹出菜单、取消选区等先处理 Esc。
        if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        e.preventDefault();
        void close();
      }}
    >
      <DocOwner value={id}>
        <DiffPanel
          ref={panel}
          request={request}
          place="default"
          focusToken={focusToken}
          onIndex={(index) => replaceTab(id, { ...request, index, line: undefined })}
          onSwap={(i) => replaceTab(id, swapped(request, i))}
          onStatus={onStatus}
          onMove={(to) => {
            if (to === 'tab') return;
            void closeEditor(id).then((ok) => ok && void openDialog(DiffWindow, { request: { ...request, preview: false } }));
          }}
        />
      </DocOwner>
    </div>
  );
}

function DiffWindow({ request: initial, close }: DialogProps<void> & { request: DiffRequest }) {
  const [request, setRequest] = useState(initial);
  const token = useRef(1);
  const owner = `window:${useId()}`;
  const settling = useRef(false);
  const leave = async (then?: () => void) => {
    if (settling.current) return;
    settling.current = true;
    if (await settleDocs(owner)) {
      close();
      then?.();
    }
    settling.current = false;
  };
  return (
    <Dialog title={`${titleOf(request)}`} footer={null} noPadding resizable sizeKey="diff.window" width="82vw" height="82vh" minWidth={480} minHeight={300} onCancel={() => void leave()}>
      <DocOwner value={owner}>
        <DiffPanel
          request={request}
          place="default"
          focusToken={token.current}
          onIndex={(index) => setRequest({ ...request, index, line: undefined })}
          onSwap={(i) => setRequest(swapped(request, i))}
          onMove={(to) => to === 'tab' && void leave(() => showInTab(request))}
        />
      </DocOwner>
    </Dialog>
  );
}

let tokens = 0;

function showInTab(request: DiffRequest, focus = true) {
  const from = document.activeElement;
  if (from instanceof HTMLElement && from !== document.body && !from.closest('[data-diff]')) origins.set(request.key, from);
  openEditor(tabOf(request, focus ? ++tokens : tokens));
}

export function openDiff(req: DiffRequest) {
  if (!req.files.length) return;
  const request = { ...req, index: Math.min(Math.max(req.index, 0), req.files.length - 1) };
  // 对话框之上无法看到标签页，改为窗口。
  if (getSettings().ui[WINDOW_KEY] || useDialogs.getState().stack.length) return void openDialog(DiffWindow, { request });
  // 树上按 Enter 打开预览时焦点留在树上，双击与 F7 才转移。
  const e = window.event;
  showInTab(request, !(request.preview && e instanceof KeyboardEvent && e.key === 'Enter'));
}

export function updateDiffPreview(req: DiffRequest) {
  const tab = useLayout.getState().editors.find((e) => e.id === req.key && e.preview);
  if (!tab || !req.files.length) return;
  const request = { ...req, index: Math.min(Math.max(req.index, 0), req.files.length - 1) };
  const old = (tab.props as TabProps).request;
  const cur = old.files[old.index];
  // 正在预览中编辑，文件因改动全部还原而从树上消失：留在原文件，不突然跳走。
  const editing = !!document.activeElement?.closest('.diff-tab') && useLayout.getState().activeEditor === tab.id;
  if (editing && !req.files.some((f) => f.root === cur.root && f.path === cur.path)) return;
  replaceTab(tab.id, request);
}

export function setWindowMode(on: boolean) {
  setUiState(WINDOW_KEY, on || undefined);
}
