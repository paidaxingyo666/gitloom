/**
 * 逐行注解（Annotate with Git Blame）的装订线列，供文件标签与差异查看器共用。
 *
 * 用法：`const a = createAnnotateGutter({ root, path, rev, onChange })`，把 `a.gutter` 放进 CodeEditor 的 gutters；
 * 每次 onChange 后重新读取 `a.gutter`（引用已变化）。不再需要时 `a.dispose()`。
 * - rev 缺省表示工作区文件：注解 HEAD 中的内容，行号随编辑映射，本地改动过的行留空。
 * - 给出 rev 时，编辑器内容必须就是该版本的全文。
 */
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { runAction } from '@/actions/registry';
import { on, rpc, toRpcError } from '@/api/client';
import type { BlameCommit, BlameResult, CommitDetails, FileRevision, Hash, LineFragment, RepoPath, Root } from '@/api/contract';
import { tr } from '@/i18n';
import { services } from '@/services';
import { notify, notifyError } from '@/state/notifications';
import { getRepo } from '@/state/project';
import { getSettings, setUiState, useSettingsStore } from '@/state/settings';
import { runTask } from '@/state/tasks';
import { openMenuAt, useThemeKind } from '@/ui';
import type { MenuEntry } from '@/ui';
import type { GutterCell, GutterSlot } from '@/ui/editor';
import { setInlineMarks, setLineMarks } from '@/ui/editor/marks';
import { showAnnotationCard, hideAnnotationCard } from './annotateCard';
import { commitColors, latestCommit, lineChanges, mapLines, orderedPalette, shiftMap, shortenName, translateLine } from './annotateModel';
import type { AnnotateOptions, ColorMode, ColumnId, DetectMode, NameType } from './annotateModel';
import { annotateOptions, setAnnotateOptions, setShowCommitTime, showCommitTime } from './annotateOptions';
import { prettyDate, shortHash } from './format';
import { openCommitOnHosting } from './hosting';
import { commitRequest } from './requests';
import { headPath, loadRevisions } from './revisions';
import './history.css';

export interface AnnotateGutterOptions {
  root: Root;
  path: RepoPath;
  rev?: string;
  /** 内容、列或颜色变化，需要重新读取 gutter。 */
  onChange?: () => void;
  /** 载入失败、被取消或用户选择 “Close Annotations”；调用方应随后 dispose。 */
  onClose?: () => void;
}

export interface AnnotateGutter {
  readonly gutter: GutterSlot;
  readonly loading: boolean;
  dispose(): void;
}

interface Loaded {
  blame: BlameResult;
  /** 被注解版本的全文，仅工作区模式需要。 */
  text: string;
  path: RepoPath;
}

const HOVER_DIFF_DELAY = 100;
const blames = new Map<string, Promise<BlameResult>>();
const texts = new Map<string, Promise<string>>();

/** 同一版本的结果不会变，保留最近若干份；失败的不保留。 */
function remember<T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>, limit = 30): Promise<T> {
  let p = map.get(key);
  if (!p) {
    p = make();
    map.set(key, p);
    p.catch(() => map.get(key) === p && map.delete(key));
    if (map.size > limit) map.delete(map.keys().next().value!);
  }
  return p;
}

const textAt = (root: Root, rev: string, path: RepoPath) =>
  remember(texts, `${root}\0${rev}\0${path}`, async () => (await rpc('content.load', { ref: { kind: 'revision', root, rev, path } })).text);

const compare = (left: string, right: string): Promise<LineFragment[]> => rpc('diff.compare', { left, right, options: { ignorePolicy: 'default', highlightPolicy: 'words' } });

const linesOf = (doc: Text) => ({ count: doc.lines, line: (i: number) => doc.line(i + 1).text });

let ruler: CanvasRenderingContext2D | null = null;
function textWidth(s: string): number {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return s.length * 8;
  // 当前修订的行会加粗，按加粗宽度留位。
  ruler.font = `700 ${getSettings().appearance.editorFontSize}px ${getComputedStyle(document.documentElement).getPropertyValue('--font-mono')}`;
  return Math.ceil(ruler.measureText(s).width);
}

const COLUMN_GAP = 8;

export function createAnnotateGutter(o: AnnotateGutterOptions): AnnotateGutter {
  let disposed = false;
  let generation = 0;
  let loading = true;
  let data: Loaded | null = null;
  let revisions: FileRevision[] | null = null;
  /** 工作区模式：当前文档每行对应的被注解行。 */
  let mapped: { doc: Text; map: Int32Array } | null = null;
  let mapTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let marked: EditorView | null = null;
  let cells: (GutterCell | null)[] = [];
  let gutter: GutterSlot = slot(0);

  const changed = () => {
    if (disposed) return;
    rebuild();
    o.onChange?.();
  };

  // ── 载入 ──
  async function load() {
    const gen = ++generation;
    const opts = annotateOptions();
    const file = { root: o.root, path: o.path };
    loading = true;
    try {
      const result = await runTask(tr('Loading Annotations', '正在加载注解'), async (taskId) => {
        const rev = await rpc('repo.resolve', { root: o.root, rev: o.rev ?? 'HEAD' });
        if (!rev) throw toRpcError({ code: 'notFound', message: tr('There is nothing to annotate: the file is not committed yet', '没有可注解的内容：文件尚未提交') });
        const path = o.rev ? o.path : headPath(file);
        const key = [o.root, path, rev, opts.ignoreWhitespace, opts.detect].join('\0');
        const [blame, text] = await Promise.all([
          remember(blames, key, () =>
            rpc('history.blame', { root: o.root, path, rev, ignoreWhitespace: opts.ignoreWhitespace, detectMoves: opts.detect !== 'none', detectCopies: opts.detect === 'outer', taskId }),
          ),
          o.rev ? '' : textAt(o.root, rev, path),
        ]);
        return { blame, text, path, rev };
      });
      if (disposed || gen !== generation) return;
      loading = false;
      data = result;
      mapped = null;
      mapTimer = undefined;
      changed();
      warnShallow();
      loadRevisions({ root: o.root, path: result.path, startRev: result.rev }).then(
        (r) => {
          if (disposed || gen !== generation) return;
          revisions = r;
          changed();
        },
        // 只影响序号与“当前修订”的判断，注解本身仍可用。
        () => {},
      );
    } catch (e) {
      if (disposed || gen !== generation) return;
      loading = false;
      notifyError(tr('Annotate', '注解'), e);
      if (data) changed();
      else o.onClose?.();
    }
  }

  function warnShallow() {
    if (!getRepo(o.root)?.shallow || getSettings().ui['annotate.hideShallowWarning']) return;
    notify({
      type: 'warning',
      key: `annotate.shallow:${o.root}`,
      content: tr('Annotations might be inaccurate in the shallow repository', '浅克隆仓库中的注解可能不准确'),
      actions: [
        { text: tr('Unshallow repository', '取消浅克隆'), run: () => void runAction('git.unshallow') },
        { text: tr("Don't show again", '不再提示'), run: () => setUiState('annotate.hideShallowWarning', true) },
      ],
    });
  }

  // ── 行号映射 ──
  function annotatedLine(line: number, view: EditorView): number {
    if (!data) return -1;
    if (o.rev) return line < data.blame.lines.length ? line : -1;
    const doc = view.state.doc;
    if (mapped?.doc !== doc) {
      mapped = { doc, map: mapped ? shiftMap(mapped.map, linesOf(mapped.doc), linesOf(doc)) : new Int32Array(doc.lines).fill(-1) };
      const first = !mapTimer && mapped.map.every((x) => x < 0);
      clearTimeout(mapTimer);
      mapTimer = setTimeout(() => void remap(doc), first ? 0 : 300);
    }
    const l = mapped.map[line] ?? -1;
    return l < data.blame.lines.length ? l : -1;
  }
  async function remap(doc: Text) {
    const source = data;
    if (!source) return;
    try {
      const text = doc.toString();
      const chunks = text === source.text ? [] : await compare(source.text, text);
      if (disposed || data !== source || mapped?.doc !== doc) return;
      mapped = { doc, map: mapLines(chunks, doc.lines) };
      changed();
    } catch {
      // 差异过大时保留近似映射。
    }
  }

  const commitAt = (line: number): BlameCommit | null => {
    const l = data?.blame.lines[line];
    const c = l && data!.blame.commits[l.commit];
    return c && !c.uncommitted ? c : null;
  };

  // ── 单元格 ──
  function rebuild() {
    if (data) {
      const opts = annotateOptions();
      const byCommit = showCommitTime();
      const style = getComputedStyle(document.documentElement);
      const palette = orderedPalette([1, 2, 3, 4, 5].map((i) => style.getPropertyValue(`--ann-${i}`)));
      const colors = commitColors(data.blame.commits, opts.color, palette);
      const current = revisions?.[0]?.hash ?? latestCommit(data.blame);
      const numbers = revisions && revisions.length > 1 ? new Map(revisions.map((r, i) => [r.hash, revisions!.length - i])) : null;
      const value: Record<ColumnId, (c: BlameCommit) => string> = {
        revision: (c) => shortHash(c.hash),
        date: (c) => prettyDate(byCommit ? c.committerTime : c.authorTime),
        author: (c) => shortenName(c.author, opts.names),
        number: (c) => String(numbers?.get(c.hash) ?? ''),
      };
      const columns = (['revision', 'date', 'author', 'number'] as const).filter((id) => opts.columns[id] && (id !== 'number' || numbers));
      const rows = data.blame.commits.map((c) => columns.map((id) => value[id](c)));
      const widths = columns.map((_, i) => Math.min(320, Math.max(0, ...[...new Set(rows.map((r) => r[i]))].map(textWidth))) + (columns[i] === 'number' ? 0 : COLUMN_GAP));
      cells = data.blame.commits.map((c, i) => {
        if (c.uncommitted) return null;
        const bg = colors.get(c.hash) ?? '';
        const last = c.hash === current;
        return {
          key: `${c.hash}|${rows[i].join('|')}|${widths.join()}|${bg}|${last}`,
          className: last ? 'ann-cell ann-cell--last' : 'ann-cell',
          style: { background: bg },
          parts: columns.map((id, k) => ({ text: rows[i][k], width: widths[k], align: id === 'number' ? ('right' as const) : undefined })),
        };
      });
      // 所有列都隐藏时仍留一条色带，否则无法再打开右键菜单。
      gutter = slot(Math.max(8, widths.reduce((a, b) => a + b, 0) + (columns.length ? COLUMN_GAP : 0) + (columns.includes('number') ? COLUMN_GAP : 0)));
    } else gutter = slot(0);
  }

  function slot(width: number): GutterSlot {
    return {
      id: 'annotate',
      className: 'ann-gutter',
      width,
      cell(line, { view }) {
        const l = annotatedLine(line, view);
        const b = l < 0 ? null : data!.blame.lines[l];
        return b ? cells[b.commit] : null;
      },
      onClick({ line, view }) {
        const c = commitAt(annotatedLine(line, view));
        hideAnnotationCard();
        if (c) services.showInLog(o.root, c.hash);
      },
      onContextMenu({ line, event, view }) {
        event.preventDefault();
        hideAnnotationCard();
        openMenuAt(pointRect(event), () => menu(line, view));
      },
      onHover(e) {
        clearHoverDiff();
        const l = e ? annotatedLine(e.line, e.view) : -1;
        const c = commitAt(l);
        if (!e || !c) return hideAnnotationCard(!e);
        const cell = (e.event.target as Element).closest('.cm-gutterElement') ?? (e.event.target as Element);
        showAnnotationCard({ root: o.root, commit: c, path: data!.path, anchor: cell, details: () => details(o.root, c.hash), time: showCommitTime() ? c.committerTime : c.authorTime });
        if (annotateOptions().hoverDiff) hoverTimer = setTimeout(() => void showHoverDiff(e.view, e.line, l, c), HOVER_DIFF_DELAY);
      },
    };
  }

  // ── 悬停时在该行显示它所属提交做出的改动 ──
  function clearHoverDiff() {
    clearTimeout(hoverTimer);
    if (marked?.dom.isConnected) marked.dispatch({ effects: [setLineMarks.of({ source: 'popup', marks: [] }), setInlineMarks.of({ source: 'popup', marks: [] })] });
    marked = null;
    hoverTimer = undefined;
  }
  async function showHoverDiff(view: EditorView, line: number, annotated: number, c: BlameCommit) {
    const token = hoverTimer;
    const doc = view.state.doc;
    try {
      const after = await textAt(o.root, c.hash, c.path);
      const before = c.previous ? await textAt(o.root, c.previous.hash, c.previous.path) : '';
      const original = data?.blame.lines[annotated]?.originalLine ?? -1;
      const right = after.split('\n');
      if (original < 0 || original >= right.length) return;
      const changes = c.previous ? lineChanges(await compare(before, after), right, original) : 'line';
      if (disposed || token !== hoverTimer || view.state.doc !== doc || !view.dom.isConnected || !changes) return;
      const now = doc.line(line + 1);
      const indent = (s: string) => s.length - s.trimStart().length;
      // 忽略空白时当前行的缩进可能与该提交不同，按缩进差平移。
      const same = now.text.trim() === right[original].trim();
      const shift = indent(now.text) - indent(right[original]);
      const at = (n: number) => now.from + Math.max(0, Math.min(now.length, n + shift));
      marked = view;
      view.dispatch({
        effects: [
          setLineMarks.of({ source: 'popup', marks: [{ range: [line, line + 1], type: changes === 'line' ? 'added' : 'modified', editor: changes === 'line' ? 'full' : 'faded', gutter: 'none' }] }),
          setInlineMarks.of({ source: 'popup', marks: changes === 'line' || !same ? [] : changes.map((x) => ({ from: at(x.start), to: at(x.end), type: x.type })) }),
        ],
      });
    } catch {
      // 悬停预览失败不打扰用户。
    }
  }

  // ── 右键菜单 ──
  function menu(line: number, view: EditorView): MenuEntry[] {
    const l = annotatedLine(line, view);
    const c = commitAt(l);
    const opts = annotateOptions();
    const byHash = c ? (revisions?.findIndex((r) => r.hash === c.hash) ?? -1) : -1;
    const older = byHash >= 0 ? revisions![byHash + 1] : undefined;
    // 本地改动过的行没有所属提交，上一版本就是文件的最后一个修订。
    const previous = c ? (c.previous ?? (older && { hash: older.hash, path: older.path })) : revisions?.[0];
    const original = l < 0 ? 0 : (data!.blame.lines[l]?.originalLine ?? 0);
    const fail = (run: () => Promise<unknown>) => () => void run().catch((e) => notifyError(tr('Annotate', '注解'), e));
    const column = (id: ColumnId, text: string, disabled = false): MenuEntry => ({
      text, disabled, keepOpen: true, checked: annotateOptions().columns[id], run: () => setAnnotateOptions({ columns: { ...annotateOptions().columns, [id]: !annotateOptions().columns[id] } }),
    });
    const radio = <K extends 'color' | 'names'>(key: K, v: AnnotateOptions[K], text: string): MenuEntry => ({ text, keepOpen: true, checked: annotateOptions()[key] === v, run: () => setAnnotateOptions({ [key]: v }) });
    return [
      !!o.onClose && { text: tr('Close Annotations', '关闭注解'), run: () => o.onClose!() },
      { text: tr('Show Diff', '显示差异'), icon: 'diff', disabled: !c, run: fail(async () => services.openDiff(await commitRequest(o.root, c!.hash, c!.path, original))) },
      {
        text: tr('View', '视图'),
        submenu: () => [
          column('revision', tr('Revision', '修订')),
          column('date', tr('Date', '日期')),
          column('author', tr('Author', '作者')),
          column('number', tr('Commit number', '提交序号'), !revisions || revisions.length < 2),
          '-',
          { text: tr('Colors', '颜色'), submenu: () => ([['author', tr('Author', '作者')], ['order', tr('Order', '顺序')], ['hide', tr('Hide', '隐藏')]] as [ColorMode, string][]).map(([v, t]) => radio('color', v, t)) },
          {
            text: tr('Names', '名字'),
            submenu: () =>
              ([['initials', tr('Initials', '首字母')], ['last', tr('Last Name', '姓')], ['first', tr('First Name', '名')], ['full', tr('Full Name', '全名')], ['email', tr('Email', '邮箱')]] as [NameType, string][]).map(([v, t]) => radio('names', v, t)),
          },
          '-',
          { text: tr('Show Diff On Hover', '悬停时显示差异'), keepOpen: true, checked: opts.hoverDiff, run: () => setAnnotateOptions({ hoverDiff: !annotateOptions().hoverDiff }) },
        ],
      },
      { text: tr('Copy Revision Number', '复制修订号'), icon: 'copy', disabled: !c, run: fail(() => services.copyToClipboard(c!.hash)) },
      '-',
      { text: tr('Annotate Revision', '注解此修订'), icon: 'annotate', disabled: !c, run: () => services.annotate({ root: o.root, path: c!.path }, c!.hash, original) },
      {
        text: tr('Annotate Previous Revision', '注解上一修订'), disabled: !previous,
        run: fail(async () => {
          const from = c ? await textAt(o.root, c.hash, c.path) : view.state.doc.toString();
          const to = await textAt(o.root, previous!.hash, previous!.path);
          const chunks = await compare(from, to).catch(() => []);
          services.annotate({ root: o.root, path: previous!.path }, previous!.hash, translateLine(chunks, c ? original : line));
        }),
      },
      '-',
      {
        text: tr('Options', '选项'),
        submenu: () => {
          const detect = (v: DetectMode) => () => setAnnotateOptions({ detect: v });
          const cur = annotateOptions();
          return [
            { text: tr('Ignore Whitespaces', '忽略空白'), checked: cur.ignoreWhitespace, run: () => setAnnotateOptions({ ignoreWhitespace: !cur.ignoreWhitespace }) },
            { text: tr('Detect Movements Within File', '检测文件内的移动'), checked: cur.detect !== 'none', run: detect(cur.detect === 'none' ? 'inner' : 'none') },
            { text: tr('Detect Movements Across Files', '检测跨文件的移动'), checked: cur.detect === 'outer', run: detect(cur.detect === 'outer' ? 'inner' : 'outer') },
            { text: tr('Show Commit Timestamp', '显示提交时间'), checked: showCommitTime(), run: () => setShowCommitTime(!showCommitTime()) },
          ];
        },
      },
      '-',
      openCommitOnHosting(o.root, c?.hash),
    ];
  }

  // ── 选项、主题、仓库变化 ──
  const loadKey = () => `${annotateOptions().ignoreWhitespace}|${annotateOptions().detect}`;
  let lastLoad = loadKey();
  let lastHead = getRepo(o.root)?.head;
  const offSettings = useSettingsStore.subscribe((s, p) => {
    if (s.settings?.ui['annotate.options'] === p.settings?.ui['annotate.options'] && s.settings?.log === p.settings?.log && s.settings?.appearance === p.settings?.appearance) return;
    if (loadKey() !== lastLoad) {
      lastLoad = loadKey();
      void load();
    } else changed();
  });
  const offTheme = useThemeKind.subscribe(changed);
  const offRepo = on('repo.changed', (e) => {
    if (o.rev || e.root !== o.root || !e.kinds.some((k) => k === 'head' || k === 'refs' || k === 'state')) return;
    void rpc('repo.resolve', { root: o.root, rev: 'HEAD' }).then((h) => {
      if (disposed || h === lastHead) return;
      lastHead = h;
      void load();
    }, () => {});
  });

  void load();
  return {
    get gutter() {
      return gutter;
    },
    get loading() {
      return loading;
    },
    dispose() {
      disposed = true;
      clearTimeout(mapTimer);
      clearHoverDiff();
      hideAnnotationCard();
      offSettings();
      offTheme();
      offRepo();
    },
  };
}

const messages = new Map<string, Promise<CommitDetails>>();
const details = (root: Root, hash: Hash) => remember(messages, `${root}\0${hash}`, async () => (await rpc('log.details', { commits: [{ root, hash }] }))[0], 200);

export const pointRect = (e: { clientX: number; clientY: number }) => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY });
