/** 编辑器底座的公共类型。行号一律 0 起，区间左闭右开；偏移按 UTF-16 码元。 */
import type { LineRange } from '@/api/contract';
import type { EditorView } from '@codemirror/view';

export type { LineRange };

export type DiffColor = 'added' | 'deleted' | 'modified' | 'conflict';

/** full：类型底色；faded：淡化底（行内另有高亮时）；none：不填充。 */
export type FillMode = 'full' | 'faded' | 'none';

/** 一段行的背景。空区间在插入点画 2px 横线。 */
export interface LineMark {
  range: LineRange;
  type: DiffColor;
  /** 正文区填充，默认 full。 */
  editor?: FillMode;
  /** 装订线填充，默认 full。 */
  gutter?: FillMode;
  /** 上下边线：已解决的合并块用 dotted，排除出提交的块用 solid。 */
  border?: 'solid' | 'dotted';
  /** 与上一个相邻且未合并的块之间画一条分隔线。 */
  separatorBefore?: boolean;
}

/** 行内片段的高亮；from === to 时画 2px 竖条。 */
export interface InlineMark {
  from: number;
  to: number;
  type: DiffColor;
}

/** 占位块，显示在 `beforeLine` 行之前（等于总行数时在文末），用于两侧对齐。 */
export interface Spacer {
  beforeLine: number;
  /** 占几行高；与 px 二选一。 */
  lines?: number;
  px?: number;
  /** 新增/删除块的占位用类型色填充；缺省透明。 */
  type?: DiffColor;
}

/** 滚动条旁的概览条标记。 */
export interface StripeMark {
  range: LineRange;
  type: DiffColor | 'search' | 'lst-added' | 'lst-modified' | 'lst-deleted' | 'error' | 'warning';
  title?: string;
}

export interface GutterCell {
  /** 内容标识；相同则复用 DOM。 */
  key: string;
  text?: string;
  /** 一个单元格内多个定宽文字列（例如注解的日期、作者），宽度为像素。 */
  parts?: { text: string; width: number; align?: 'left' | 'right' }[];
  /** src/ui/icons 下的图标名。 */
  icon?: string;
  title?: string;
  className?: string;
  /** 内联样式，例如注解色阶背景。 */
  style?: Partial<CSSStyleDeclaration>;
  /** 有 role 的单元格会暴露给辅助技术（装订线默认隐藏于无障碍树）。 */
  role?: 'button' | 'checkbox';
  checked?: boolean | 'mixed';
  /** 一个单元格放多个图标按钮时使用（例如合并视图的“接受 + 忽略”）。 */
  actions?: { id: string; icon: string; title: string }[];
}

export interface GutterEvent {
  line: number;
  event: MouseEvent;
  view: EditorView;
  /** 命中的多图标按钮。 */
  action?: string;
}

/** 装订线自定义列。id 不变时列的 DOM 保留，只重新求值单元格。 */
export interface GutterSlot {
  id: string;
  /** 相对行号的位置（以未镜像的布局描述），默认 after。 */
  place?: 'before' | 'after';
  className?: string;
  /** 列宽；缺省按 widest 撑开。 */
  width?: number;
  /** 按最宽文本估算列宽。 */
  widest?: string;
  cell(line: number, ctx: { hovered: boolean; view: EditorView }): GutterCell | null;
  onClick?(e: GutterEvent): void;
  onContextMenu?(e: GutterEvent): void;
  /** 鼠标在该列上移动到某行 / 离开（null）。 */
  onHover?(e: GutterEvent | null): void;
  /** cell 的结果依赖悬停行时置真。 */
  usesHover?: boolean;
}

/** 行号列：返回要显示的数字，null 表示留空。 */
export interface LineNumberColumn {
  id: string;
  number(line: number): number | null;
  /** 用于估算列宽的最大行号；缺省为文档行数。 */
  max?: number;
}
