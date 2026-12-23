/** 差异面板：工具栏、跨文件导航、右键菜单，以及单文件或 All-in-One 视图。 */
import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { type StoreApi, createStore, useStore } from 'zustand';
import { EditorView } from '@codemirror/view';
import { eventShortcut, getAction, isActionEnabled, runAction, shortcutText, shortcutsOf } from '@/actions/registry';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import type { DiffFile, DiffRequest } from '@/services';
import { useUiState } from '@/state/settings';
import { Select, Toolbar, type ToolbarItem, openContextMenu, openMenuAt, openOverlay } from '@/ui';
import { CombinedDiff, type CombinedApi } from './Combined';
import { type Dir, type DiffController, registerController } from './controller';
import { FileDiff, type FileInfo } from './FileDiff';
import { contextMenu, highlightChoices, highlightEntries, ignoreEntries, openSource, pickFile, settingsMenu, viewerEntries } from './menus';
import { type Side, canGoNext, canGoPrev, goNext, goPrev } from './model';
import { useSideTitle } from './SideTitle';
import { type ThreeMode, copyText } from './OtherViewers';
import { type DiffPlace, IGNORE_POLICIES, patchView, useViewSettings } from './settings';
import { caretToPointer } from './shared';
import type { LineSpot, ViewerApi } from './viewer';
import './diff.css';

export const COMBINED_KEY = 'diff.combined';
/** 文件更多时退回单文件视图。 */
export const COMBINED_LIMIT = 1000;

export interface PanelProps {
  request: DiffRequest;
  place: DiffPlace;
  /** 内嵌预览：带只读锁。 */
  lockable?: boolean;
  compact?: boolean;
  /** 显示的文件变化后回调。 */
  onIndex?(index: number): void;
  onSwap?(info: FileInfo): void;
  /** 数值变化时把焦点移到编辑器。 */
  focusToken?: number;
  /** 在标签页与独立窗口之间切换显示位置。 */
  onMove?(to: 'tab' | 'window'): void;
  onStatus?(info: FileInfo | null, spot: LineSpot | null): void;
  ref?: Ref<{ controller(): DiffController | null }>;
}

const NONE = { left: false, right: false };

/** 光标与内容变化频繁，只通知需要它们的工具栏按钮。 */
interface Live {
  spot: LineSpot | null;
  tick: number;
}

export function DiffPanel(p: PanelProps) {
  const { request, place, compact } = p;
  const { files } = request;
  const [index, setIndex] = useState(request.index);
  const [start, setStart] = useState<'first' | 'last'>('first');
  const [shownRequest, setShownRequest] = useState(request);
  if (shownRequest !== request) {
    setShownRequest(request);
    setIndex(request.index);
  }
  const at = Math.min(index, files.length - 1);
  const file = files[at];

  const view = useViewSettings(place);
  const [allInOne] = useUiState(COMBINED_KEY, false);
  const combined = allInOne && files.length > 1 && files.length <= COMBINED_LIMIT;
  const [info, setInfoState] = useState<FileInfo | null>(null);
  const [locked, setLocked] = useState(true);
  const [threeMode, setThreeMode] = useState<ThreeMode>('all');
  const [annotated, setAnnotated] = useState<Record<Side, boolean>>(NONE);
  const [top, setTop] = useState(0);
  const lock = !!p.lockable && locked && view.readOnlyLock;

  const root = useRef<HTMLDivElement>(null);
  const viewer = useRef<ViewerApi>(null);
  const all = useRef<CombinedApi>(null);
  const live = useMemo(() => createStore<Live>(() => ({ spot: null, tick: 0 })), []);
  const bump = () => live.setState((s) => ({ tick: s.tick + 1 }));
  const setInfo = useCallback((i: FileInfo | null) => {
    setInfoState(i);
    // 查看器的句柄在本次提交之后才更新。
    queueMicrotask(bump);
  }, []);
  useEffect(() => setAnnotated(NONE), [file?.path, file?.root]);

  // ── 导航 ──
  const pending = useRef<Dir | null>(null);
  const hint = useRef<(() => void) | null>(null);
  const clearHint = () => {
    pending.current = null;
    hint.current?.();
    hint.current = null;
  };
  useEffect(() => clearHint, [file]);

  const show = (i: number, from: 'first' | 'last' = 'first') => {
    if (i === at || !files[i]) return;
    setStart(from);
    setIndex(i);
    p.onIndex?.(i);
    request.onNavigate?.(i);
  };
  const canStepFile = (dir: Dir) => !!files[at + dir];
  const inFile = (dir: Dir): number | null => {
    const pos = viewer.current?.position();
    if (!pos) return null;
    if (dir > 0) return canGoNext(pos.ranges, pos.line, pos.lastLine) ? goNext(pos.ranges, pos.line) : null;
    return canGoPrev(pos.ranges, pos.line) ? goPrev(pos.ranges, pos.line) : null;
  };

  const c: DiffController = {
    request, index: at, file, info, view, combined, annotated,
    get api() {
      return combined ? (all.current?.api() ?? null) : viewer.current;
    },
    patch: (x) => patchView(place, x),
    canStep: (dir) => (combined ? !!all.current?.canStep(dir) : inFile(dir) !== null || (view.goToNextFile && canStepFile(dir) && !!info && !info.busy)),
    step(dir) {
      if (combined) return all.current?.step(dir);
      const i = inFile(dir);
      if (i !== null) {
        clearHint();
        viewer.current!.goTo(i);
        return;
      }
      // 差异还没算出来时不能当成“已经到头”。
      if (!view.goToNextFile || !canStepFile(dir) || !info || info.busy) return;
      if (pending.current === dir) {
        clearHint();
        show(at + dir, dir > 0 ? 'first' : 'last');
        return;
      }
      clearHint();
      pending.current = dir;
      const r = viewer.current?.hintRect() ?? root.current?.getBoundingClientRect();
      if (r) hint.current = showHint(r, dir);
    },
    canStepFile,
    stepFile: (dir) => (combined ? all.current?.goToFile(at + dir) : show(at + dir)),
    async chooseFile() {
      const i = await pickFile(files, at, root.current?.querySelector('[data-diff-files]') ?? root.current?.querySelector('.toolbar'));
      if (i === undefined) return;
      if (combined) all.current?.goToFile(i);
      else show(i);
    },
    showSettings() {
      openMenuAt(root.current?.querySelector('[data-diff-gear]') ?? null, () => settingsMenu(ctl.current!, { full: true, collapseAll: combined ? () => all.current?.collapseAll() : undefined }), { selectFirst: true });
    },
    editSource: () => void openSource(ctl.current!),
    annotate: (side) => setAnnotated((s) => ({ ...s, [side]: !s[side] })),
    swap: request.swappable && p.onSwap && info ? () => p.onSwap!(info) : undefined,
    moveTo: p.onMove,
    toggleBlock: combined ? () => all.current?.toggle() : undefined,
  };
  const ctl = useRef<DiffController | null>(c);
  ctl.current = c;
  useEffect(() => registerController(root.current!, () => ctl.current), []);
  useImperativeHandle(p.ref, () => ({ controller: () => ctl.current }));

  // ── 焦点与状态栏 ──
  const wanted = useRef(p.focusToken);
  const focusNow = useRef(!!p.focusToken);
  if (wanted.current !== p.focusToken) {
    wanted.current = p.focusToken;
    focusNow.current = true;
  }
  const ready = !!info && !info.busy;
  useEffect(() => {
    if (!focusNow.current || !info || info.kind === 'loading') return;
    focusNow.current = false;
    if (c.api && info.kind !== 'none' && info.kind !== 'error') c.api.focus();
    else root.current?.focus();
  }, [info, ready, p.focusToken]);
  const status = useRef(p.onStatus);
  status.current = p.onStatus;
  useEffect(() => {
    if (!status.current) return;
    const report = () => status.current?.(ctl.current!.info, live.getState().spot);
    report();
    return live.subscribe(report);
  }, [info]);

  const onMenu = (e: MouseEvent, side: Side) => openContextMenu(e, () => contextMenu(ctl.current!, side));
  // 行号等装订线区域不属于编辑器正文，菜单在这里补上；注解列有自己的菜单，会先行处理。
  const onGutterMenu = (e: ReactMouseEvent) => {
    const editor = !e.defaultPrevented && (e.target as Element).closest('.cm-gutters')?.closest<HTMLElement>('.cm-editor');
    const view = editor && EditorView.findFromDOM(editor);
    if (!view) return;
    view.focus();
    caretToPointer(view, e);
    const body = editor.closest('.diff-side-body');
    onMenu(e.nativeEvent, body && body.querySelector('.cm-editor') === editor ? 'left' : 'right');
  };
  const annotate = useMemo(() => ({ on: annotated, toggle: (side: Side, on: boolean) => setAnnotated((s) => ({ ...s, [side]: on })) }), [annotated]);
  const onCaret = useCallback((spot: LineSpot) => {
    // 光标移动即取消“再按一次”的提示浮层，但保留待跳转状态。
    live.setState((s) => ({ spot, tick: s.tick + 1 }));
  }, []);

  // macOS 的文本键位（⌘↓、⌃⇧←/→）在差异中让位给跳转动作，须赶在编辑器之前处理。
  const onKeys = (e: ReactKeyboardEvent) => {
    if (!isMac) return;
    const pressed = eventShortcut(e.nativeEvent);
    const id = ['diff.nextFile', 'diff.prevFile', 'diff.editSource'].find((x) => shortcutsOf(getAction(x)!).includes(pressed));
    if (!id || !(e.target as Element).closest('.cm-content') || !isActionEnabled(getAction(id)!)) return;
    e.preventDefault();
    e.stopPropagation();
    runAction(id);
  };

  const shared = { view, locked: lock, unlock: () => setLocked(false), threeMode, annotate, onCaret, onMenu };
  return (
    <div className="diff-panel" data-diff data-context="diff" ref={root} tabIndex={-1} onKeyDownCapture={onKeys} onContextMenu={onGutterMenu}>
      <DiffToolbar c={c} live={live} compact={compact} locked={p.lockable && info?.lockable ? locked : null} setLocked={setLocked} threeMode={threeMode} setThreeMode={setThreeMode} collapseAll={() => all.current?.collapseAll()} titled={files[top] ?? file} />
      {combined ? (
        <CombinedDiff ref={all} files={files} index={at} {...shared} onIndex={(i) => { if (i !== at) { setIndex(i); p.onIndex?.(i); request.onNavigate?.(i); } }} onInfo={setInfo} onTop={setTop} onEditSource={() => c.editSource()} />
      ) : (
        <FileDiff {...shared} file={file} start={start} line={at === request.index && start === 'first' ? request.line : undefined} onInfo={setInfo} api={viewer} />
      )}
    </div>
  );
}

// ── 工具栏 ──

interface ToolbarProps {
  c: DiffController;
  live: StoreApi<Live>;
  compact?: boolean;
  /** null 表示没有可锁的一侧。 */
  locked: boolean | null | undefined;
  setLocked(v: boolean): void;
  threeMode: ThreeMode;
  setThreeMode(m: ThreeMode): void;
  collapseAll(): void;
  /** All-in-One 中位于视口顶部的文件。 */
  titled: DiffFile | undefined;
}

const THREE_MODES: { mode: ThreeMode; icon: string; text: () => string }[] = [
  { mode: 'leftMiddle', icon: 'compare3LeftMiddle', text: () => tr('Left and Middle', '左侧与中间') },
  { mode: 'middleRight', icon: 'compare3MiddleRight', text: () => tr('Middle and Right', '中间与右侧') },
  { mode: 'leftRight', icon: 'compare3LeftRight', text: () => tr('Left and Right', '左侧与右侧') },
];

function DiffToolbar({ c, live, compact, locked, setLocked, threeMode, setThreeMode, collapseAll, titled }: ToolbarProps) {
  const leftTitle = useSideTitle(titled?.left);
  const canPrev = useStore(live, () => c.canStep(-1));
  const canNext = useStore(live, () => c.canStep(1));
  const { view, info, request, combined } = c;
  const kind = info?.kind;
  const text = kind === 'two' || combined;
  const n = request.files.length;
  const many = n > 1;
  const file = (dir: Dir): ToolbarItem => ({
    icon: dir < 0 ? 'left' : 'right',
    text: dir < 0 ? tr('Compare Previous File', '比较上一个文件') : tr('Compare Next File', '比较下一个文件'),
    shortcut: shortcutText(dir < 0 ? 'diff.prevFile' : 'diff.nextFile'), disabled: !c.canStepFile(dir), visible: many, run: () => c.stepFile(dir),
  });
  const step = (dir: Dir): ToolbarItem => ({
    icon: dir < 0 ? 'up' : 'down',
    text: dir < 0 ? tr('Previous Difference', '上一处差异') : tr('Next Difference', '下一处差异'),
    shortcut: shortcutText(dir < 0 ? 'diff.prev' : 'diff.next'), disabled: dir < 0 ? !canPrev : !canNext, run: () => c.step(dir),
  });
  const viewer: ToolbarItem = {
    key: 'viewer', overflow: { text: tr('Viewer', '查看器'), submenu: () => viewerEntries(c) },
    render: (
      <Select
        className="diff-select" aria-label={tr('Viewer', '查看器')} value={view.viewer} onChange={(viewer: 'side' | 'unified') => c.patch({ viewer })}
        options={combined
          ? [{ value: 'side', label: tr('Split', '并排') }, { value: 'unified', label: tr('Unified', '统一') }]
          : [{ value: 'side', label: tr('Side-by-side viewer', '并排查看器') }, { value: 'unified', label: tr('Unified viewer', '统一查看器') }]}
      />
    ),
  };
  const policies: ToolbarItem[] = [
    {
      key: 'ignore', overflow: { text: tr('Ignore Changes', '忽略更改'), submenu: () => ignoreEntries(c) },
      render: <Select className="diff-select" aria-label={tr('Ignore Changes', '忽略更改')} value={view.ignorePolicy} onChange={(ignorePolicy) => c.patch({ ignorePolicy })} options={IGNORE_POLICIES.map((x) => ({ value: x.value, label: x.text() }))} />,
    },
    {
      key: 'highlight', overflow: { text: tr('Highlighting Mode', '高亮模式'), submenu: () => highlightEntries(c) },
      render: (
        <Select
          className="diff-select" aria-label={tr('Highlighting Mode', '高亮模式')}
          value={view.viewer === 'unified' && view.highlightPolicy === 'none' ? 'words' : view.highlightPolicy}
          onChange={(highlightPolicy) => c.patch({ highlightPolicy })} options={highlightChoices(view).map((x) => ({ value: x.value, label: x.text() }))}
        />
      ),
    },
  ];
  const syncable = !combined && ((kind === 'two' && view.viewer === 'side') || kind === 'three');
  const tools: ToolbarItem[] = [
    view.contextLines >= 0 && !combined && (text || kind === 'three' || !info) && {
      icon: 'collapseAll', text: tr('Collapse Unchanged Fragments', '折叠未变更片段'), checked: view.collapseUnchanged,
      run: () => c.patch({ collapseUnchanged: !view.collapseUnchanged }),
    },
    syncable && { icon: 'synchronizeScrolling', text: tr('Synchronize Scrolling', '同步滚动'), checked: view.syncScroll, run: () => c.patch({ syncScroll: !view.syncScroll }) },
    typeof locked === 'boolean' && { icon: 'lock', text: tr('Disable Editing', '禁用编辑'), checked: locked, run: () => setLocked(!locked) },
    ...(['left', 'right'] as Side[]).map((s): ToolbarItem | false => {
      const run = kind === 'binary' && !combined && c.api?.copySide?.(s);
      return !!run && { icon: s === 'left' ? 'arrowRight' : 'arrowLeft', text: copyText(s), shortcut: shortcutText(s === 'left' ? 'diff.acceptLeft' : 'diff.acceptRight'), run };
    }),
    !!c.swap && { icon: 'swapPanels', text: tr('Swap Sides', '交换两侧'), run: c.swap },
  ];
  const gear = (
    <span data-diff-gear className="diff-gear">
      <Toolbar noOverflow items={[{ icon: 'settings', text: tr('Settings', '设置'), menu: () => settingsMenu(c, { full: compact, collapseAll: combined ? collapseAll : undefined }) }]} />
    </span>
  );
  const compare: ToolbarItem = {
    icon: THREE_MODES.find((m) => m.mode === threeMode)?.icon ?? 'compareSides', text: tr('Compare Contents', '比较内容'), visible: kind === 'three' && !combined,
    menu: () => [
      { text: tr('Three-Side Viewer', '三栏查看器'), checked: threeMode === 'all', run: () => setThreeMode('all') },
      ...THREE_MODES.map((m) => ({ text: m.text(), icon: m.icon, checked: threeMode === m.mode, run: () => setThreeMode(m.mode) })),
    ],
  };
  const edit: ToolbarItem = { icon: 'edit', text: tr('Edit Source', '编辑源文件'), shortcut: shortcutText('diff.editSource'), disabled: !c.file || c.file.status === 'deleted' || c.file.right.ref.kind === 'text', run: c.editSource };
  const list: ToolbarItem = {
    key: 'files', overflow: { text: tr('Go To Change', '转到更改'), run: () => c.chooseFile() },
    render: many ? (
      <button type="button" className="diff-files" data-diff-files onClick={() => c.chooseFile()} title={tr('Go To Change', '转到更改')}>
        {tr(`${c.index + 1} out of ${n} files`, `第 ${c.index + 1} 个，共 ${n} 个文件`)}
      </button>
    ) : null,
  };

  if (combined)
    return (
      <div className="diff-toolbar">
        <Toolbar label={tr('Diff', '差异')} items={[file(-1), step(-1), list, step(1), file(1), '-', edit]} noOverflow />
        <div className="diff-toolbar-title ellipsis secondary">{[leftTitle, titled?.right.title].filter(Boolean).join('  ⇄  ')}</div>
        <Toolbar className="diff-toolbar-right" items={[viewer, ...(compact ? [] : policies)]} />
        {gear}
      </div>
    );
  return (
    <div className="diff-toolbar">
      <Toolbar
        className="diff-toolbar-main" label={tr('Diff', '差异')}
        items={[step(-1), step(1), edit, '-', file(-1), file(1), many && list, '-', !compact && (text || !info) && viewer, ...(text && !compact ? ['-', ...policies] : []), compare, ...(kind === 'three' && !compact ? policies : []), ...tools]}
      />
      {gear}
      <Status info={info} />
    </div>
  );
}

function Status({ info }: { info: FileInfo | null }): ReactNode {
  return <div className="diff-status secondary" role="status">{info?.status}</div>;
}

/** 到达边界的提示：点击、滚动、换窗口或按下其他键时消失。 */
function showHint(r: DOMRect, dir: Dir): () => void {
  const close = openOverlay(() => (
    <div className="diff-hint" role="status" style={{ left: Math.min(r.left, window.innerWidth - 380), ...(dir > 0 ? { top: Math.min(r.bottom + 4, window.innerHeight - 60) } : { bottom: Math.min(window.innerHeight - r.top + 4, window.innerHeight - 60) }) }}>
      <div>{dir > 0 ? tr('Press again to go to the next file', '再按一次跳到下一个文件') : tr('Press again to go to the previous file', '再按一次跳到上一个文件')}</div>
      <div className="secondary">
        {isMac ? tr('You can disable this feature in Preferences | Tools | Diff & Merge', '可在“偏好设置 | 工具 | 差异与合并”中关闭此功能') : tr('You can disable this feature in Settings | Tools | Diff & Merge', '可在“设置 | 工具 | 差异与合并”中关闭此功能')}
      </div>
    </div>
  ));
  let open = true;
  const hide = () => {
    if (!open) return;
    open = false;
    for (const e of EVENTS) window.removeEventListener(e, hide, true);
    close();
  };
  const EVENTS = ['pointerdown', 'wheel', 'keydown', 'blur'] as const;
  // 触发提示的这次按键或点击不能立即把它关掉。
  setTimeout(() => open && EVENTS.forEach((e) => window.addEventListener(e, hide, { capture: true, passive: true })));
  return hide;
}
