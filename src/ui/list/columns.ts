/** 列布局的纯逻辑：可见列、列宽调整、重排。一张表恰有一列（flex）吃掉剩余宽度。 */
export interface ColumnSpec {
  id: string;
  /** 固定默认宽度；缺省且提供了文本时按内容自动计算。 */
  width?: number;
  minWidth?: number;
  /** 自动宽度的上限，默认 300。 */
  maxAutoWidth?: number;
  flex?: boolean;
  resizable?: boolean;
  reorderable?: boolean;
  hideable?: boolean;
  /** 默认隐藏，需在 shown 中列出才显示。 */
  hiddenByDefault?: boolean;
}

/** 可直接持久化。各字段缺省即默认布局。 */
export interface ColumnState {
  order?: string[];
  widths?: Record<string, number>;
  hidden?: string[];
  shown?: string[];
}

const FALLBACK_WIDTH = 100;
export const minWidthOf = (c: ColumnSpec) => c.minWidth ?? (c.flex ? 80 : 24);

export function isColumnVisible(c: ColumnSpec, s: ColumnState): boolean {
  if (c.hideable === false) return true;
  return c.hiddenByDefault ? !!s.shown?.includes(c.id) : !s.hidden?.includes(c.id);
}

export function setColumnVisible(c: ColumnSpec, s: ColumnState, visible: boolean): ColumnState {
  const list = (c.hiddenByDefault ? s.shown : s.hidden) ?? [];
  const add = c.hiddenByDefault ? visible : !visible;
  const next = add ? [...list.filter((i) => i !== c.id), c.id] : list.filter((i) => i !== c.id);
  return c.hiddenByDefault ? { ...s, shown: next } : { ...s, hidden: next };
}

/** 按保存的次序排列；不可移动的列保持原位，新增的列排在其默认前驱之后。 */
export function orderColumns<C extends ColumnSpec>(columns: readonly C[], order: readonly string[] | undefined): C[] {
  const movable = columns.filter((c) => c.reorderable !== false);
  if (order?.length) {
    const pos = new Map(order.map((id, i) => [id, i]));
    let last = -1;
    const rank = new Map<string, number>();
    movable.forEach((c, i) => {
      const at = pos.get(c.id);
      if (at !== undefined) last = at;
      rank.set(c.id, (at ?? last) + i / 1000);
    });
    movable.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  }
  let k = 0;
  return columns.map((c) => (c.reorderable === false ? c : movable[k++]));
}

export function visibleColumns<C extends ColumnSpec>(columns: readonly C[], s: ColumnState): C[] {
  return orderColumns(columns, s.order).filter((c) => isColumnVisible(c, s));
}

export function columnWidth(c: ColumnSpec, s: ColumnState, auto?: Record<string, number>): number {
  const w = s.widths?.[c.id] ?? c.width ?? (auto?.[c.id] !== undefined ? Math.min(auto[c.id], c.maxAutoWidth ?? 300) : FALLBACK_WIDTH);
  return Math.max(minWidthOf(c), w);
}

/** 拖动第 border 列右边界时实际改变宽度的列与方向；没有可调的列返回 null。 */
export function resizeTarget(visible: readonly ColumnSpec[], border: number): { id: string; sign: 1 | -1 } | null {
  if (border < 0 || border >= visible.length - 1) return null;
  const flex = visible.findIndex((c) => c.flex);
  // 弹性列在边界左侧时，右边的列让出宽度，边界才会跟随指针。
  if (flex >= 0 && flex <= border) {
    const c = visible[border + 1];
    return c.resizable === false ? null : { id: c.id, sign: -1 };
  }
  const c = visible[border];
  return c.resizable === false ? null : { id: c.id, sign: 1 };
}

/** 把 id 列移到 before 列之前（null 为末尾）。 */
export function moveColumn(columns: readonly ColumnSpec[], s: ColumnState, id: string, before: string | null): ColumnState {
  const ids = orderColumns(columns, s.order).map((c) => c.id);
  if (id === before) return s;
  const rest = ids.filter((i) => i !== id);
  const at = before === null ? rest.length : rest.indexOf(before);
  rest.splice(at < 0 ? rest.length : at, 0, id);
  return { ...s, order: rest };
}
