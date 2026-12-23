/** 查看器与外层处理器之间的约定。 */
import { create } from 'zustand';
import type { Ref } from 'react';
import type { LineRange } from '@/api/contract';
import type { CodeEditorHandle, FoldModel } from '@/ui/editor';
import type { DiffDoc, DocState } from './doc';
import type { LineTarget, LocalContext } from './lst';
import { type Chunk, type Side } from './model';
import type { ViewSettings } from './settings';
import type { Chunks } from './useChunks';

export interface ViewerApi {
  /** 当前侧各处差异、光标行与最后一行，用于判断能否继续导航。 */
  position(): { ranges: LineRange[]; line: number; lastLine: number };
  /** 跳到第几处差异；负数从末尾数。 */
  goTo(index: number, animate?: boolean): void;
  scrollToLine(side: Side, line: number): void;
  focus(): void;
  /** 切换到对侧编辑器。 */
  switchSide?(): void;
  /** source 为对应的右侧行，用于跳转到源文件。 */
  caret(): { side: Side; line: number; source: number };
  editor(): CodeEditorHandle | null;
  /** 光标或选区涉及的行。 */
  target(): LineTarget;
  /** 选中的差异，按位置有序。 */
  selected(): Chunk[];
  /** 把 source 侧的内容应用（或追加）到对侧。 */
  apply(source: Side, append: boolean, chunks?: Chunk[]): void;
  /** source 侧能否应用到对侧。 */
  canApply(source: Side): boolean;
  /** 二进制文件：把 source 侧的内容整体复制到对侧；不可用时为 null。 */
  copySide?(source: Side): (() => void) | null;
  /** 光标的位置，供边界提示与就地操作弹出。 */
  hintRect(): DOMRect | null;
}

export interface ViewerProps {
  doc: DiffDoc;
  state: DocState;
  view: ViewSettings;
  data: Chunks;
  /** 该侧能否编辑：内容本身可写，且没有被只读锁锁住。 */
  editable: Record<Side, boolean>;
  /** 被只读锁锁住时给出解锁方法，键入时提示。 */
  unlock?: () => void;
  /** All-in-One 中的一块：高度随内容，两侧总是对齐。 */
  embedded?: boolean;
  /** 初始滚动到右侧的行。 */
  line?: number;
  /** 首次显示时停在第一处还是最后一处差异。 */
  start: 'first' | 'last';
  onCaret(side: Side, line: number, column: number): void;
  onFocus?(focused: boolean): void;
  onMenu(e: MouseEvent, side: Side): void;
  /** 光标越过文首或文末（All-in-One 中进入相邻文件）。 */
  onLeave?(dir: 1 | -1): boolean;
  annotate?: Annotations;
  /** 交出折叠模型，供工具栏的折叠按钮使用。 */
  onFolds?(model: FoldModel | null): void;
  api: Ref<ViewerApi>;
}

export interface LineSpot {
  side: Side;
  line: number;
  column: number;
}

/** 注解列的开关，按侧。 */
export interface Annotations {
  on: Record<Side, boolean>;
  toggle(side: Side, on: boolean): void;
}

export const localContext = (p: Pick<ViewerProps, 'doc' | 'data'>): LocalContext | null =>
  p.data.local ? { doc: p.doc, info: p.data.local.hunks, selection: p.data.selection } : null;

/** Ctrl 是否按下：装订线箭头变为“追加”。各平台都是 Ctrl，macOS 上也不是 ⌘。 */
export const useCtrlDown = create<{ down: boolean }>(() => ({ down: false }));

let watching = false;
export function watchCtrl() {
  if (watching) return;
  watching = true;
  const set = (down: boolean) => useCtrlDown.getState().down !== down && useCtrlDown.setState({ down });
  window.addEventListener('keydown', (e) => set(e.ctrlKey), true);
  window.addEventListener('keyup', (e) => set(e.ctrlKey), true);
  window.addEventListener('mousemove', (e) => set(e.ctrlKey), { capture: true, passive: true });
  window.addEventListener('blur', () => set(false));
}
