/** 三方合并查看器：左右只读，中间为可编辑的结果。 */
import { rpc, toRpcError } from '@/api/client';
import type { HighlightPolicy, IgnorePolicy, LineFragment } from '@/api/contract';
import { formatShortcut } from '@/actions/registry';
import { redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { type EditorState, Prec } from '@codemirror/state';
import { EditorView, type ViewUpdate, keymap } from '@codemirror/view';
import { type PointerEvent as ReactPointerEvent, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type EditCommand, edit } from '@/app/editing';
import { guard } from '@/app/serviceUtil';
import { tr } from '@/i18n';
import { isMac } from '@/platform';
import { getSettings, patchSettings, useSettings, useUiState } from '@/state/settings';
import { ActionLink, Banner, Icon, type MenuEntry, Select, Spinner, Toolbar, type ToolbarItem, confirm, openContextMenu, openMenuAt, refreshActions } from '@/ui';
import {
  CodeEditor, type CodeEditorHandle, DiffDivider, FoldModel, type GutterCell, type GutterEvent, type GutterSlot, type LineStatusRange, SyncScroller, type WordDiff, computeFoldGroups,
} from '@/ui/editor';
import { notifyError } from '@/state/notifications';
import { compareMenu } from './compare';
import { type MergeController, type SelectedOp, activate } from './controller';
import {
  type ApplySide, type MergeDef, type MergeEdit, type MergeState, type Side, canAuto, countUnresolved, initialStates, isChanged, isResolved, linesOf, mergeCommand, mergeExtension, mergeField, setModel,
  toDefs, toLines,
} from './model';
import { countText } from './text';
import { useInner } from './useInner';
import { type Pane, dividerChunks, neighbor, paneMarks, paneRange, syncPairs, touches } from './view';

export interface MergeStatus {
  ready: boolean;
  /** 结果有任何改动。 */
  modified: boolean;
  changes: number;
  conflicts: number;
}

export interface MergeViewerHandle {
  /** 直接取编辑器里的当前状态；onStatus 上报的值会晚一次渲染。 */
  getStatus(): MergeStatus;
  getText(): string;
  focus(): void;
}

export interface MergeViewerProps {
  left: string;
  base: string;
  right: string;
  fileName: string;
  titles: { left: ReactNode; center: ReactNode; right: ReactNode };
  onStatus(s: MergeStatus): void;
  /** “保存更改并完成合并”。 */
  onFinish(): void;
  ref?: Ref<MergeViewerHandle>;
}

const PANES: readonly Pane[] = ['left', 'base', 'right'];
const CONTEXT_LINES = [1, 2, 4, 8, -1];
interface ViewPrefs {
  ignorePolicy: IgnorePolicy;
  highlightPolicy: HighlightPolicy;
  whitespaces: boolean;
  softWraps: boolean;
  collapse: boolean;
  lineStatus: boolean;
}
const DEFAULT_PREFS: ViewPrefs = { ignorePolicy: 'default', highlightPolicy: 'words', whitespaces: false, softWraps: false, collapse: false, lineStatus: true };

interface Model {
  gen: number;
  defs: MergeDef[];
}
interface Snapshot {
  state: EditorState;
  defs: readonly MergeDef[];
  states: readonly MergeState[];
}
const NONE: Model = { gen: 0, defs: [] };
/** 同步滚动只在本次运行中有效。 */
let syncScroll: boolean | null = null;

export function MergeViewer(p: MergeViewerProps) {
  const [stored, setPrefs] = useUiState<Partial<ViewPrefs>>('merge.view', {});
  const prefs = useMemo(() => ({ ...DEFAULT_PREFS, ...stored }), [stored]);
  const contextLines = useSettings((s) => s.diff.contextLines);
  const lineNumbers = useSettings((s) => s.diff.showLineNumbers);
  const [sync, setSync] = useState(() => syncScroll ?? getSettings().diff.syncScroll);
  const syncRef = useRef(sync);
  syncRef.current = sync;

  const [handles, setHandles] = useState<Record<Pane, CodeEditorHandle | null>>({ left: null, base: null, right: null });
  const texts = useMemo(() => ({ left: toLines(p.left), base: toLines(p.base), right: toLines(p.right) }), [p.left, p.base, p.right]);
  const [model, setModelState] = useState<Model>(NONE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [modified, setModifiedState] = useState(false);
  const modifiedRef = useRef(false);
  const setModified = (v: boolean) => {
    modifiedRef.current = v;
    setModifiedState(v);
  };
  const [resolving, setResolving] = useState(false);
  const busy = useRef(false);
  const focused = useRef<Pane>('base');
  const scroller = useRef<SyncScroller | null>(null);
  const [scrollerState, setScroller] = useState<SyncScroller | null>(null);
  const [folds] = useState(() => new FoldModel());
  const settingsButton = useRef<HTMLDivElement>(null);
  const ready = !loading && !error && !!snap && snap.defs === model.defs;

  // ── 载入与重新开始 ──
  const { ignorePolicy, highlightPolicy } = prefs;
  const options = useMemo(() => ({ ignorePolicy, highlightPolicy }), [ignorePolicy, highlightPolicy]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    rpc('diff.compare3', { left: p.left, base: p.base, right: p.right, options: optionsRef.current })
      .then((chunks) => {
        if (!alive) return;
        setModelState((m) => ({ gen: m.gen + 1, defs: toDefs(chunks) }));
        setModified(false);
      })
      .catch((e) => {
        if (!alive) return;
        const err = toRpcError(e);
        setError(err.code === 'tooBig' ? tr('Unable to calculate diff. File is too big and there are too many changes.', '无法计算差异：文件过大且变更过多。') : err.message);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
    // 高亮策略只影响着色，不需要重新开始合并。
  }, [p.left, p.base, p.right, ignorePolicy]);

  const onUpdate = useRef<(u: ViewUpdate) => void>(() => {});
  const textTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  onUpdate.current = (u) => {
    const now = u.state.field(mergeField);
    if (now !== u.startState.field(mergeField)) setSnap({ state: u.state, defs: now.defs, states: now.states });
    const programmatic = u.transactions.some((t) => t.effects.some((e) => e.is(setModel)));
    if (programmatic) return;
    if (u.docChanged || now !== u.startState.field(mergeField)) setModified(true);
    if (u.docChanged) {
      clearTimeout(textTimer.current);
      textTimer.current = setTimeout(() => setSnap({ state: u.view.state, ...u.view.state.field(mergeField) }), 150);
    }
  };
  useEffect(() => () => clearTimeout(textTimer.current), []);
  const extensions = useMemo(() => [mergeExtension, EditorView.updateListener.of((u) => onUpdate.current(u))], []);

  // 撤销针对整个合并，焦点在左右两栏时同样作用于结果区。
  const midRef = useRef<EditorView | null>(null);
  midRef.current = handles.base?.view ?? null;
  const sideExtensions = useMemo(
    () =>
      Prec.highest(
        keymap.of([
          { key: 'Mod-z', run: () => !!midRef.current && undo(midRef.current), preventDefault: true },
          { key: 'Mod-Shift-z', run: () => !!midRef.current && redo(midRef.current), preventDefault: true },
        ]),
      ),
    [],
  );

  // 换代后结果编辑器已重建为 base，再写入变更列表。
  const autoApply = useRef(false);
  useLayoutEffect(() => {
    const view = handles.base?.view;
    if (!view || model === NONE) return;
    clearTimeout(textTimer.current);
    view.dispatch({ effects: setModel.of({ defs: model.defs, states: initialStates(model.defs) }) });
    autoApply.current = getSettings().diff.autoApplyNonConflicted;
    setLoading(false);
  }, [handles.base, model]);

  // ── 操作 ──
  const state = () => handles.base!.view.state;
  const live = () => state().field(mergeField);
  const run = useCallback(
    (f: (e: MergeEdit) => void) => {
      const view = handles.base?.view;
      if (!view || busy.current) return false;
      const spec = mergeCommand(view.state, texts, f);
      if (spec) view.dispatch(spec);
      // 工具栏按钮取得了焦点，还给编辑器后才能继续用键盘操作与撤销。
      if (!document.activeElement?.closest('.cm-editor')) handles[focused.current]?.focus();
      refreshActions();
      return !!spec;
    },
    [handles, texts],
  );

  const reveal = useCallback(
    (index: number, animate = true) => {
      const { defs, states } = handles.base!.view.state.field(mergeField);
      const [d, s] = [defs[index], states[index]];
      for (const pane of PANES) handles[pane]!.setCursor(paneRange(d, s, pane)[0]);
      scroller.current?.makeVisible(PANES.indexOf(focused.current), PANES.map((pane) => paneRange(d, s, pane)), animate);
    },
    [handles],
  );
  const revealFirst = useCallback(() => {
    const { states } = handles.base!.view.state.field(mergeField);
    const i = states.findIndex((s) => !isResolved(s));
    if (i >= 0) reveal(i);
  }, [handles.base, reveal]);

  /** 自动解决可解决的冲突并应用普通变更，一步撤销。 */
  const resolveAuto = useCallback(
    async (indexes: readonly number[]) => {
      const view = handles.base?.view;
      if (!view || busy.current || !indexes.length) return;
      const { defs, states } = view.state.field(mergeField);
      const doc = view.state.doc;
      busy.current = true;
      setResolving(true);
      try {
        const results = new Map<number, string[]>();
        for (const i of indexes) {
          const d = defs[i];
          if (!d.conflict) continue;
          const mid = linesOf(doc, states[i].start, states[i].end);
          const text = await rpc('diff.resolveChunk', { left: texts.left.slice(...d.left).join('\n'), base: mid.join('\n'), right: texts.right.slice(...d.right).join('\n'), ignorePolicy: optionsRef.current.ignorePolicy });
          if (text !== null) results.set(i, toLines(text));
        }
        // 期间结果只读，但窗口可能已关闭或重新开始。
        if (!view.dom.isConnected || view.state.field(mergeField).defs !== defs) return;
        busy.current = false;
        run((e) => {
          for (const i of indexes) {
            const d = defs[i];
            const r = results.get(i);
            if (r) e.applyResolved(i, r);
            else if (!d.conflict) e.accept(i, d.leftChanged ? 'left' : 'right', false);
          }
        });
      } catch (e) {
        notifyError(tr('Cannot Resolve Conflicts Automatically', '无法自动解决冲突'), e);
      } finally {
        busy.current = false;
        setResolving(false);
      }
    },
    [handles.base, run, texts],
  );

  const autoIndexes = (side: ApplySide, conflicts: boolean) => {
    const s = state();
    const { defs, states } = s.field(mergeField);
    return defs.flatMap((d, i) => ((conflicts || !d.conflict) && canAuto(s.doc, d, states[i], side, texts.base) ? [i] : []));
  };
  const applyAll = (side: ApplySide) => {
    const list = autoIndexes(side, false);
    run((e) => list.forEach((i) => e.accept(i, side !== 'base' ? side : e.defs[i].leftChanged ? 'left' : 'right', false)));
    revealFirst();
  };

  // 可用状态随快照计算一次，避免每次刷新工具栏都逐块比对文本。
  const can = useMemo(() => {
    const out = { left: false, right: false, base: false, magic: false };
    if (!snap || !ready) return out;
    snap.defs.forEach((d, i) => {
      if (d.conflict ? out.magic : out.left && out.right && out.base) return;
      if (!canAuto(snap.state.doc, d, snap.states[i], 'base', texts.base)) return;
      out.magic = true;
      if (d.conflict) return;
      out.base = true;
      if (d.leftChanged) out.left = true;
      if (d.rightChanged) out.right = true;
    });
    return out;
  }, [snap, ready, texts]);
  useEffect(refreshActions, [can, resolving, ready]);

  useEffect(() => {
    if (!ready || !autoApply.current || !scrollerState) return;
    autoApply.current = false;
    applyAll('base');
  });

  const selectedIndexes = (op: SelectedOp): number[] => {
    const pane = focused.current;
    const s = state();
    const { defs, states } = s.field(mergeField);
    const lines = handles[pane]!.selectedLines();
    const side = op.includes(':') ? (op.split(':')[1] as Side) : null;
    // 左右栏只能对自己那一侧操作。
    if (pane !== 'base' && (op === 'auto' || (side && side !== pane))) return [];
    return defs.flatMap((d, i) => {
      const st = states[i];
      const ok =
        op === 'auto' ? canAuto(s.doc, d, st, 'base', texts.base) : op === 'ignore' ? (pane === 'base' ? !isResolved(st) : isChanged(d, pane) && !st[pane]) : isChanged(d, side!) && !st[side!];
      return ok && touches(lines, paneRange(d, st, pane)) ? [i] : [];
    });
  };
  const runSelected = (op: SelectedOp) => {
    const list = selectedIndexes(op);
    if (op === 'auto') return void resolveAuto(list);
    const pane = focused.current;
    const [kind, side] = op.split(':') as [string, Side];
    run((e) => {
      for (const i of list) {
        if (kind === 'ignore') pane === 'base' ? e.resolve(i) : e.ignore(i, pane, false);
        else e.accept(i, side, kind === 'resolve');
      }
    });
  };

  const paneLine = () => handles[focused.current]!.cursorLine();
  const target = (dir: 1 | -1) => neighbor(live().defs, live().states, focused.current, paneLine(), dir);

  // ── 设置 ──
  const set = (patch: Partial<ViewPrefs>) => setPrefs({ ...stored, ...patch });
  const changeIgnorePolicy = async (v: IgnorePolicy) => {
    if (v === ignorePolicy) return;
    if (modified) {
      const ok = await confirm({
        title: tr('Update Highlighting Settings', '更新高亮设置'),
        message: tr('Changing highlighting requires the file merge restart. Discard unsaved changes and restart merge anyway?', '更改高亮设置需要重新开始合并此文件。仍要放弃未保存的更改并重新开始吗？'),
        okText: tr('Discard Changes and Restart Merge', '放弃更改并重新开始合并'),
        cancelText: tr('Continue Merge', '继续合并'),
        type: 'question',
      });
      if (!ok) return;
    }
    set({ ignorePolicy: v });
  };
  const patchDiff = (patch: Parameters<typeof patchSettings>[0]) => patchSettings(patch).catch((e) => notifyError(tr('Cannot Save Settings', '无法保存设置'), e));
  const settingsMenu = (): MenuEntry[] => [
    { text: tr('Show Whitespaces', '显示空白字符'), checked: prefs.whitespaces, run: () => set({ whitespaces: !prefs.whitespaces }) },
    { text: tr('Show Line Numbers', '显示行号'), checked: lineNumbers, run: () => patchDiff({ diff: { showLineNumbers: !lineNumbers } }) },
    { text: tr('Soft-Wrap', '自动换行'), checked: prefs.softWraps, run: () => set({ softWraps: !prefs.softWraps }) },
    { text: tr('Highlight Modified Lines in Gutter', '在装订线中标记已修改的行'), checked: prefs.lineStatus, run: () => set({ lineStatus: !prefs.lineStatus }) },
    {
      text: tr('Context Lines', '上下文行数'),
      submenu: CONTEXT_LINES.map((n) => ({ text: n < 0 ? tr('Disable', '禁用') : String(n), checked: contextLines === n, run: () => void patchDiff({ diff: { contextLines: n } }) })),
    },
  ];
  const toggleSync = () => {
    syncScroll = !sync;
    setSync(!sync);
  };

  // ── 对外动作 ──
  const controller = useRef<MergeController>(null!);
  controller.current = {
    ready: () => ready && !resolving,
    canStep: (dir) => target(dir) >= 0,
    step(dir) {
      const i = target(dir);
      if (i >= 0) reveal(i);
    },
    canApplyAll: (side) => can[side],
    applyAll,
    canMagic: () => can.magic,
    magic: () => void resolveAuto(autoIndexes('base', true)).then(revealFirst),
    canSelected: (op) => selectedIndexes(op).length > 0,
    selected: runSelected,
    canUndo: () => !!handles.base && undoDepth(handles.base.view.state) > 0,
    canRedo: () => !!handles.base && redoDepth(handles.base.view.state) > 0,
    undo: () => void undo(handles.base!.view),
    redo: () => void redo(handles.base!.view),
    switchPane() {
      const next = PANES[(PANES.indexOf(focused.current) + 1) % 3];
      const pairs = next === 'left' ? 0 : paneLine();
      focused.current = next;
      handles[next]!.setCursor(next === 'left' ? 0 : pairs);
      handles[next]!.focus();
    },
    showSettings: () => settingsButton.current && openMenuAt(settingsButton.current, settingsMenu()),
  };
  useEffect(() => activate(new Proxy({} as MergeController, { get: (_t, k: keyof MergeController) => controller.current[k] })), []);
  useImperativeHandle(
    p.ref,
    () => ({
      getText: () => handles.base!.getText(),
      focus: () => handles.base?.focus(),
      getStatus: () => {
        const m = handles.base?.view.state.field(mergeField);
        return { ready: ready && !resolving, modified: modifiedRef.current, ...countUnresolved(m?.defs ?? [], m?.states ?? []) };
      },
    }),
    [handles.base, ready, resolving],
  );

  // ── 状态上报 ──
  const count = useMemo(() => (snap ? countUnresolved(snap.defs, snap.states) : { changes: 0, conflicts: 0 }), [snap]);
  const latest = useRef(p);
  latest.current = p;
  useEffect(() => latest.current.onStatus({ ready: ready && !resolving, modified, ...count }), [ready, resolving, modified, count]);
  const allDone = ready && !!snap?.defs.length && !count.changes && !count.conflicts;
  // 提示浮在文本上方，点别处或继续编辑即收起，不挡住下面的行。
  const [tipHidden, setTipHidden] = useState(false);
  useEffect(() => {
    if (!allDone) return;
    setTipHidden(false);
    const hide = (e: Event) => !(e.target as Element).closest?.('.mrg-done') && setTipHidden(true);
    const events = ['mousedown', 'beforeinput'];
    events.forEach((t) => window.addEventListener(t, hide, true));
    return () => events.forEach((t) => window.removeEventListener(t, hide, true));
  }, [allDone]);

  // ── 滚动、折叠 ──
  useEffect(() => {
    const { left, base, right } = handles;
    if (!left || !base || !right) return;
    const s = new SyncScroller([left.view, base.view, right.view], {
      pairs: (i) => {
        const m = base.view.state.field(mergeField);
        return syncPairs(m.defs, m.states, i === 0 ? 'left' : 'right');
      },
      enabled: () => syncRef.current,
    });
    scroller.current = s;
    setScroller(s);
    return () => {
      scroller.current = null;
      s.destroy();
    };
  }, [handles]);

  const defs = useMemo(() => snap?.defs ?? [], [snap]);
  const states = useMemo(() => snap?.states ?? [], [snap]);
  useLayoutEffect(() => {
    if (!snap || !handles.base) return;
    const ranges = snap.defs.map((d, i) => PANES.map((pane) => paneRange(d, snap.states[i], pane)));
    folds.setGroups(computeFoldGroups(ranges, [texts.left.length, handles.base.view.state.doc.lines, texts.right.length], contextLines), !prefs.collapse);
    // 折叠只在区间移动时才需要重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap?.states, contextLines, texts, handles.base]);
  useEffect(() => folds.setAll(!prefs.collapse), [folds, prefs.collapse]);

  // 首次载入后定位到第一处差异。
  const shown = useRef(0);
  useEffect(() => {
    if (!ready || !scrollerState || shown.current === model.gen) return;
    shown.current = model.gen;
    handles.base!.focus();
    if (model.defs.length) reveal(0, false);
  });

  // ── 着色 ──
  const inner = useInner(snap?.state ?? null, defs, states, texts, options);
  const docOf = (pane: Pane) => (pane === 'base' ? snap?.state.doc : handles[pane]?.view.state.doc) ?? null;
  const marks = useMemo(
    () => {
      const make = (pane: Pane) => paneMarks(docOf(pane), snap ? defs : [], states, inner, pane);
      return { left: make('left'), base: make('base'), right: make('right') };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snap, inner, handles],
  );
  const dividers = useMemo(() => (snap ? { left: dividerChunks(snap.defs, snap.states, 'left'), right: dividerChunks(snap.defs, snap.states, 'right') } : { left: [], right: [] }), [snap]);

  // ── 装订线图标 ──
  const clickGutter = useRef<(pane: Pane, e: GutterEvent) => void>(() => {});
  clickGutter.current = (pane, { event, action }) => {
    if (!action || !ready || resolving) return;
    const [op, index] = action.split(':');
    const i = Number(index);
    const whole = event.ctrlKey || (isMac && event.metaKey);
    if (op === 'magic') return void resolveAuto([i]);
    if (pane === 'base') return;
    run((e) => (op === 'accept' ? e.accept(i, pane, whole) : e.ignore(i, pane, whole)));
  };
  const slots = useMemo(() => {
    const hint = (text: string, d: MergeDef) => (d.conflict ? `${text}\n${tr('Ctrl+click to resolve conflict', 'Ctrl+单击以解决冲突')}` : text);
    const build = (pane: Pane): GutterSlot[] => {
      const at = new Map<number, GutterCell>();
      const doc = docOf(pane);
      if (snap && doc)
        snap.defs.forEach((d, i) => {
          const s = snap.states[i];
          const line = Math.min(paneRange(d, s, pane)[0], doc.lines - 1);
          if (at.has(line)) return;
          if (pane === 'base') {
            if (d.conflict && canAuto(doc, d, s, 'base', texts.base)) at.set(line, { key: `m${i}`, actions: [{ id: `magic:${i}`, icon: 'magicResolve', title: tr('Resolve', '解决') }] });
            return;
          }
          if (!isChanged(d, pane) || s[pane]) return;
          const append = d.conflict && s.oneside;
          const from = pane === 'left' ? 'Left' : 'Right';
          const accept = { id: `accept:${i}`, icon: `${append ? 'append' : 'accept'}From${from}`, title: hint(tr('Accept', '接受'), d) };
          const ignore = { id: `ignore:${i}`, icon: 'ignoreChange', title: hint(tr('Ignore', '忽略'), d) };
          // 接受箭头总在靠近结果的一侧。
          at.set(line, { key: `${pane}${i}${append}`, actions: pane === 'left' ? [ignore, accept] : [accept, ignore] });
        });
      return [{ id: `merge-${pane}`, width: pane === 'base' ? 18 : 36, className: 'mrg-slot', cell: (l) => at.get(l) ?? null, onClick: (e) => clickGutter.current(pane, e) }];
    };
    return { left: build('left'), base: build('base'), right: build('right') };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap, handles, texts]);

  // ── 结果区的修改标记（以 base 为基线） ──
  const [status, setStatus] = useState<LineStatusRange[]>([]);
  useEffect(() => {
    if (!prefs.lineStatus || !ready || !snap) return setStatus([]);
    let alive = true;
    const text = snap.state.doc.toString();
    if (text === p.base) return setStatus([]);
    const timer = setTimeout(() => {
      rpc('diff.compare', { left: p.base, right: text, options: { ignorePolicy: 'default', highlightPolicy: 'lines' } })
        .then((list) => alive && handles.base?.getText() === text && setStatus(list.map((f) => ({ base: f.left, work: f.right }))))
        .catch(() => alive && setStatus([]));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap?.state, prefs.lineStatus, ready, p.base]);
  const lineStatus = useMemo(
    () => ({
      ranges: status,
      baseText: p.base,
      wordDiff: (a: string, b: string) => rpc('diff.compare', { left: a, right: b, options: { ignorePolicy: 'default', highlightPolicy: 'words' } }).then((l) => wordsOf(l, a, b), () => null),
    }),
    [status, p.base],
  );

  // ── 右键菜单 ──
  const paneMenu = (pane: Pane, e: MouseEvent, h: CodeEditorHandle) => {
    focused.current = pane;
    // 右键落在选区之外时光标跟过去，菜单才针对所点的变更。
    const pos = h.view.posAtCoords({ x: e.clientX, y: e.clientY });
    const main = h.view.state.selection.main;
    if (pos !== null && (pos < main.from || pos > main.to)) h.view.dispatch({ selection: { anchor: pos } });
    const accept = tr('Accept', '接受');
    const editing = (cmd: EditCommand) => {
      h.focus();
      return guard(tr('Cannot Access Clipboard', '无法访问剪贴板'), () => edit(cmd));
    };
    const common: MenuEntry[] = [
      { text: tr('Cut', '剪切'), visible: pane === 'base', shortcut: formatShortcut('Mod+X'), disabled: h.view.state.selection.main.empty, run: () => editing('cut') },
      { text: tr('Copy', '复制'), shortcut: formatShortcut('Mod+C'), disabled: h.view.state.selection.main.empty, run: () => editing('copy') },
      { text: tr('Paste', '粘贴'), visible: pane === 'base', shortcut: formatShortcut('Mod+V'), run: () => editing('paste') },
      '-',
    ];
    if (pane === 'base') common.push('merge.undo', 'merge.redo');
    const items: MenuEntry[] =
      pane === 'left'
        ? [{ action: 'merge.acceptLeft', text: accept }, 'merge.resolveLeft', 'merge.ignore', '-', ...common]
        : pane === 'right'
          ? [{ action: 'merge.acceptRight', text: accept }, 'merge.resolveRight', 'merge.ignore', '-', ...common]
          : ['merge.acceptLeft', 'merge.acceptRight', 'merge.resolveLeft', 'merge.resolveRight', 'merge.auto', 'merge.ignore', '-', ...common];
    openContextMenu(e, items);
  };

  const { fileName } = p;
  const items = useMemo<ToolbarItem[]>(
    () => [
      'merge.previous',
      'merge.next',
      '-',
      { key: 'compare', icon: 'diff', text: tr('Compare Contents', '比较内容'), menu: () => compareMenu(fileName, { left: p.left, base: p.base, right: p.right, middle: () => handles.base!.getText() }) },
      '-',
      { key: 'label', render: <span className="mrg-toolbar-label">{tr('Apply non-conflicting changes:', '应用无冲突变更：')}</span> },
      { action: 'merge.applyLeft', showText: true },
      { action: 'merge.applyAll', showText: true },
      { action: 'merge.applyRight', showText: true },
      '-',
      'merge.magic',
      '-',
      {
        key: 'ignore',
        render: (
          <Select<IgnorePolicy>
            className="mrg-policy"
            aria-label={tr('Ignore policy', '忽略策略')}
            value={ignorePolicy}
            onChange={(v) => void changeIgnorePolicy(v)}
            options={[
              { value: 'default', label: tr('Do not ignore', '不忽略') },
              { value: 'trim', label: tr('Trim whitespaces', '忽略行首尾空白') },
              { value: 'ignoreWhitespace', label: tr('Ignore whitespaces', '忽略空白') },
            ]}
          />
        ),
      },
      {
        key: 'highlight',
        render: (
          <Select<HighlightPolicy>
            className="mrg-policy"
            aria-label={tr('Highlighting policy', '高亮策略')}
            value={highlightPolicy}
            onChange={(v) => set({ highlightPolicy: v })}
            options={[
              { value: 'lines', label: tr('Highlight lines', '按行高亮') },
              { value: 'words', label: tr('Highlight words', '按词高亮') },
            ]}
          />
        ),
      },
      '-',
      { key: 'collapse', icon: 'collapseAll', text: tr('Collapse Unchanged Fragments', '折叠未变更片段'), checked: prefs.collapse, visible: contextLines >= 0, run: () => set({ collapse: !prefs.collapse }) },
      { key: 'sync', icon: 'synchronizeScrolling', text: tr('Synchronize Scrolling', '同步滚动'), checked: sync, run: toggleSync },
      { key: 'settings', icon: 'settings', text: tr('Settings', '设置'), menu: settingsMenu },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stored, modified, sync, contextLines, lineNumbers, handles.base, p.left, p.base, p.right],
  );

  // ── 栏宽 ──
  const grid = useRef<HTMLDivElement>(null);
  const weights = useRef([1, 1, 1]);
  const resize = (at: 0 | 1) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = grid.current!;
    const widths = PANES.map((pane) => el.querySelector<HTMLElement>(`[data-pane=${pane}]`)!.offsetWidth);
    const bar = e.currentTarget;
    bar.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      const d = Math.max(120 - widths[at], Math.min(widths[at + 1] - 120, m.clientX - e.clientX));
      weights.current = widths.map((w, i) => (i === at ? w + d : i === at + 1 ? w - d : w));
      weights.current.forEach((w, i) => el.style.setProperty(`--mrg-w${i}`, `${w}fr`));
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), { once: true });
  };

  const ready3 = useMemo(() => Object.fromEntries(PANES.map((pane) => [pane, (h: CodeEditorHandle | null) => setHandles((s) => ({ ...s, [pane]: h }))])) as Record<Pane, (h: CodeEditorHandle | null) => void>, []);
  const focusOf = (pane: Pane) => (f: boolean) => {
    if (!f) return;
    focused.current = pane;
    refreshActions();
  };
  const notice = useMemo(() => ({ text: tr('This view is read-only', '此视图为只读') }), []);
  const common = { fileName, lineNumbers, showWhitespace: prefs.whitespaces, softWrap: prefs.softWraps, caretRow: false, onCursorLine: refreshActions };
  const pane = (id: Pane) => (
    <div className="mrg-pane" data-pane={id} data-testid={`merge-${id}`}>
      {id === 'base' ? (
        <CodeEditor
          {...common}
          value={p.base}
          docKey={`result${model.gen}`}
          readOnly={!ready || resolving}
          extensions={extensions}
          lineMarks={marks.base.lines}
          inlineMarks={marks.base.inline}
          stripes={marks.base.lines}
          gutters={slots.base}
          folds={foldSides[1]}
          lineStatus={prefs.lineStatus ? lineStatus : undefined}
          ariaLabel={tr('Result', '结果')}
          onReady={ready3.base}
          onFocusChange={focusOf('base')}
          onContextMenu={(e, h) => paneMenu('base', e, h)}
        />
      ) : (
        <CodeEditor
          {...common}
          value={p[id]}
          docKey={id}
          readOnly
          readOnlyNotice={notice}
          mirrored={id === 'left'}
          extensions={sideExtensions}
          lineMarks={marks[id].lines}
          inlineMarks={marks[id].inline}
          stripes={marks[id].lines}
          gutters={slots[id]}
          folds={foldSides[id === 'left' ? 0 : 2]}
          ariaLabel={id === 'left' ? tr('Left', '左侧') : tr('Right', '右侧')}
          onReady={ready3[id]}
          onFocusChange={focusOf(id)}
          onContextMenu={(e, h) => paneMenu(id, e, h)}
        />
      )}
      {id === 'base' && allDone && !tipHidden && (
        <div className="mrg-done" role="status">
          <Icon name="statusSuccess" />
          <span>{tr('All changes have been processed', '所有变更均已处理')}</span>
          <ActionLink onClick={p.onFinish}>{tr('Save changes and finish merging', '保存更改并完成合并')}</ActionLink>
        </div>
      )}
    </div>
  );
  const foldSides = useMemo(() => [0, 1, 2].map((side) => ({ model: folds, side })), [folds]);
  const dividerFolds = useMemo(() => [0, 1].map((i) => ({ model: folds, leftSide: i, rightSide: i + 1 })), [folds]);
  const view = (id: Pane) => handles[id]?.view ?? null;

  return (
    <div className="mrg-viewer">
      <div className="mrg-toolbar">
        <Toolbar items={items} label={tr('Merge toolbar', '合并工具栏')} />
        <div ref={settingsButton} className="mrg-settings-anchor" />
        <div className={allDone ? 'mrg-status mrg-status-ok' : 'mrg-status'} data-testid="merge-status">
          {loading || resolving ? <Spinner /> : allDone && <Icon name="greenCheckmark" />}
          {ready && <span>{countText(count.changes, count.conflicts)}</span>}
        </div>
      </div>
      {error && <Banner type="error">{error}</Banner>}
      <div className="mrg-grid" ref={grid}>
        <div className="mrg-title mrg-title-left">
          <Icon name="diffLock" title={tr('Read-only', '只读')} />
          {p.titles.left}
        </div>
        <div className="mrg-title mrg-title-base">{p.titles.center}</div>
        <div className="mrg-title mrg-title-right">
          <Icon name="diffLock" title={tr('Read-only', '只读')} />
          {p.titles.right}
        </div>
        {pane('left')}
        <div className="mrg-divider mrg-divider-1" onPointerDown={resize(0)}>
          <DiffDivider left={view('left')} right={view('base')} chunks={dividers.left} folds={dividerFolds[0]} scroller={scrollerState} wheelTarget={1} />
        </div>
        {pane('base')}
        <div className="mrg-divider mrg-divider-2" onPointerDown={resize(1)}>
          <DiffDivider left={view('base')} right={view('right')} chunks={dividers.right} folds={dividerFolds[1]} scroller={scrollerState} wheelTarget={1} />
        </div>
        {pane('right')}
      </div>
    </div>
  );
}

/** 行内偏移相对各自片段，这里换算成相对整段文本。 */
function wordsOf(list: LineFragment[], a: string, b: string): WordDiff[] {
  const start = (text: string, line: number) => {
    let at = 0;
    for (; line > 0; line--) at = text.indexOf('\n', at) + 1;
    return at;
  };
  return list.flatMap((f) => {
    const [l, r] = [start(a, f.left[0]), start(b, f.right[0])];
    return (f.inner ?? []).map((x): WordDiff => ({ left: [l + x.left[0], l + x.left[1]], right: [r + x.right[0], r + x.right[1]] }));
  });
}
