/** 点击改动条后弹出的工具条与旧内容预览（LineStatusMarkerPopupPanel）。 */
import type { EditorView } from '@codemirror/view';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatShortcut } from '@/actions/registry';
import { tr } from '@/i18n';
import { Icon } from '@/ui/Icon';
import { CodeEditor } from './CodeEditor';
import { onGeometry } from './events';
import { lineStart } from './lines';
import { type LineStatusRange, adjacentStatus, currentWork, lineStatusField, lineStatusType } from './lineStatus';
import { setInlineMarks, setLineMarks } from './marks';
import type { InlineMark } from './types';

/** 行内差异：旧文本与新文本各自的偏移区间。 */
export interface WordDiff {
  left: [number, number];
  right: [number, number];
}

export interface LineStatusOptions {
  ranges: readonly LineStatusRange[];
  /** 基准（HEAD 或索引）全文。 */
  baseText: string;
  /** 缺省直接在编辑器内用基准内容替换（可撤销）。 */
  onRollback?(ranges: LineStatusRange[]): void;
  onShowDiff?(range: LineStatusRange): void;
  onCopy?(text: string): void;
  /** 修改块的按词差异，用于在弹窗与正文中高亮。 */
  wordDiff?(oldText: string, newText: string): Promise<WordDiff[] | null>;
  /** 旧内容框的右键菜单；copy 复制选中的文字，没有选区时复制整块。 */
  onOldContextMenu?(e: MouseEvent, copy: () => void): void;
  /** 工具条右侧的附加内容，例如变更列表下拉与“纳入提交”复选框。 */
  extra?(range: LineStatusRange, close: () => void): ReactNode;
}

interface Props {
  view: EditorView;
  host: HTMLElement;
  index: number;
  /** 视口坐标；null 表示贴在该块下方。 */
  y: number | null;
  fileName?: string;
  options: LineStatusOptions;
  onClose(focus: boolean): void;
  onStep(dir: 1 | -1): void;
  onRollback(): void;
  onCopy(text: string): void;
}

const keys = (mac: boolean, m: string, w: string) => formatShortcut(mac ? m : w);

export function LineStatusPopup({ view, host, index, y, fileName, options, onClose, onStep, onRollback, onCopy }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const tracked = view.state.field(lineStatusField)[index];
  const range = tracked.range;
  const type = lineStatusType(range);
  const oldText = useMemo(() => options.baseText.split('\n').slice(...range.base).join('\n'), [options.baseText, range]);
  const old = range.base[0] < range.base[1];
  const mac = formatShortcut('Mod+A').startsWith('⌘');
  const copyOld = () => (onCopy(`${oldText}\n`), onClose(true));
  const showDiff = () => (onClose(false), options.onShowDiff!({ ...range, work }));
  const [pos, setPos] = useState<{ left: number; top: number; maxWidth: number } | null>(null);
  const [words, setWords] = useState<InlineMark[]>([]);
  const work = currentWork(view.state.doc, tracked);

  useLayoutEffect(() => {
    const el = root.current!;
    const box = host.getBoundingClientRect();
    const lh = view.defaultLineHeight;
    // 贴着点击处最近一行的下沿弹出；放不下时翻到上方。
    const anchor = Math.max(work[0], work[1] - 1);
    const blockBottom = view.documentTop + view.lineBlockAt(lineStart(view.state.doc, anchor)).bottom;
    const line = y === null ? blockBottom : view.documentTop + view.lineBlockAtHeight(y - view.documentTop).bottom;
    let top = line - box.top;
    const h = el.offsetHeight;
    if (line + h > window.innerHeight - 10) top = Math.max(0, line - lh - h - box.top);
    const left = Math.max(0, view.contentDOM.getBoundingClientRect().left - box.left - 3);
    setPos({ left, top, maxWidth: Math.max(240, box.width - left - 20) });
  }, [view, host, index, y]);

  useEffect(() => {
    if (type !== 'modified' || !options.wordDiff) return;
    let live = true;
    const from = lineStart(view.state.doc, work[0]);
    const newText = view.state.sliceDoc(from, view.state.doc.line(work[1]).to);
    const started = performance.now();
    void options.wordDiff(oldText, newText).then((frags) => {
      // 与 IDEA 一致：计算超过 200 ms 就不再显示。
      if (!live || !frags || performance.now() - started > 200) return;
      const kind = (f: WordDiff) => (f.left[0] === f.left[1] ? 'added' : f.right[0] === f.right[1] ? 'deleted' : 'modified');
      setWords(frags.map((f) => ({ from: f.left[0], to: f.left[1], type: kind(f) })));
      view.dispatch({
        effects: [
          setLineMarks.of({ source: 'popup', marks: [{ range: work, type: 'modified', editor: 'faded', gutter: 'none' }] }),
          setInlineMarks.of({ source: 'popup', marks: frags.map((f) => ({ from: from + f.right[0], to: from + f.right[1], type: kind(f) })) }),
        ],
      });
    });
    return () => {
      live = false;
      setWords([]);
      queueMicrotask(() => {
        if (view.dom.isConnected) view.dispatch({ effects: [setLineMarks.of({ source: 'popup', marks: [] }), setInlineMarks.of({ source: 'popup', marks: [] })] });
      });
    };
  }, [view, index, oldText, !options.wordDiff]);

  /** 弹窗打开时，复制与显示差异的快捷键作用于该块，而不是整个编辑器。 */
  const shortcuts = useRef<(e: KeyboardEvent, inPopup: boolean, inEditor: boolean) => (() => void) | null>(() => null);
  shortcuts.current = (e, inPopup, inEditor) => {
    if (!inPopup && !inEditor) return null;
    if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey) return null;
    // 焦点在旧内容框里时，复制的是框中选中的文字。
    if (e.code === 'KeyC' && old && !inPopup) return copyOld;
    if (e.code === 'KeyD' && options.onShowDiff) return showDiff;
    return null;
  };
  useEffect(() => {
    // 工具条里的下拉菜单渲染在别处，但属于本弹窗。
    const inMenu = (n: EventTarget | null) => n instanceof Element && !!n.closest('[role="menu"]');
    const down = (e: MouseEvent) => !root.current?.contains(e.target as Node) && !inMenu(e.target) && onClose(false);
    const key = (e: KeyboardEvent) => {
      const focus = document.activeElement;
      if (inMenu(focus)) return;
      const act = e.key === 'Escape' ? () => onClose(true) : shortcuts.current(e, !!root.current?.contains(focus), view.dom.contains(focus));
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    let armed = false;
    // 跳到该块引起的滚动不应立刻关闭弹窗。
    const t = setTimeout(() => (armed = true), 100);
    const off = onGeometry(view, (e) => e === 'scroll' && armed && onClose(false));
    return () => {
      clearTimeout(t);
      off();
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [view, onClose]);

  const { doc } = view.state;
  const list = view.state.field(lineStatusField);
  const button = (icon: string, label: string, shortcut: string, run: () => void, enabled = true) => (
    <button type="button" className="ged-ib" title={`${label} (${shortcut})`} aria-label={label} disabled={!enabled} onMouseDown={(e) => e.preventDefault()} onClick={run}>
      <Icon name={icon} />
    </button>
  );
  return (
    <div
      ref={root}
      className="ged-lst-popup"
      role="dialog"
      aria-label={tr('Changed Lines', '改动的行')}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, maxWidth: pos?.maxWidth, visibility: pos ? 'visible' : 'hidden' }}
    >
      <div className={old ? 'ged-lst-toolbar ged-lst-toolbar--joined' : 'ged-lst-toolbar'} role="toolbar">
        {button('up', tr('Previous Change', '上一处改动'), keys(mac, 'Ctrl+Alt+Shift+Up', 'Ctrl+Alt+Shift+Up'), () => onStep(-1), adjacentStatus(doc, list, work[0], -1) >= 0)}
        {button('down', tr('Next Change', '下一处改动'), keys(mac, 'Ctrl+Alt+Shift+Down', 'Ctrl+Alt+Shift+Down'), () => onStep(1), adjacentStatus(doc, list, work[0], 1) >= 0)}
        {!view.state.readOnly && button('rollback', tr('Rollback Lines', '回滚行'), keys(mac, 'Mod+Alt+Z', 'Ctrl+Alt+Z'), onRollback)}
        {options.onShowDiff && button('diff', tr('Show Diff for Lines', '显示行差异'), keys(mac, 'Mod+D', 'Ctrl+D'), showDiff)}
        {button('copy', tr('Copy', '复制'), keys(mac, 'Mod+C', 'Ctrl+C'), copyOld, old)}
        {options.extra && <span className="ged-lst-extra">{options.extra({ ...range, work }, () => onClose(true))}</span>}
      </div>
      {old && (
        <div className="ged-lst-old">
          <CodeEditor value={oldText} fileName={fileName} readOnly lineNumbers={false} caretRow={false} track={false} autoHeight inlineMarks={words} ariaLabel={tr('Previous content', '旧内容')}
            onContextMenu={options.onOldContextMenu && ((e, h) => options.onOldContextMenu!(e, () => {
              const { from, to } = h.view.state.selection.main;
              onCopy(from === to ? `${oldText}\n` : h.view.state.sliceDoc(from, to));
            }))}
          />
        </div>
      )}
    </div>
  );
}
