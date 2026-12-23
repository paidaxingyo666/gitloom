/**
 * 树的展开与选择状态，独立于节点数据：节点重建后只要 id 不变，状态就保留。
 * 展开状态只记录用户改过的节点，其余按 defaultExpanded 决定，因此新出现的目录会按默认规则展开。
 */
import type { TreeNodeLike } from './treeModel';

export interface PersistedTreeState {
  expanded?: string[];
  collapsed?: string[];
}

export class TreeState {
  private overrides = new Map<string, boolean>();
  private listeners = new Set<() => void>();
  private rev = 0;
  /** 选中节点 id，按加入次序。 */
  selected: ReadonlySet<string> = new Set();
  lead: string | null = null;
  anchor: string | null = null;
  expansionVersion = 0;

  constructor(persisted?: PersistedTreeState) {
    persisted?.expanded?.forEach((i) => this.overrides.set(i, true));
    persisted?.collapsed?.forEach((i) => this.overrides.set(i, false));
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  version = () => this.rev;

  isExpanded<N extends TreeNodeLike<N>>(node: N, byDefault: boolean): boolean {
    const own = this.overrides.get(node.id);
    if (own !== undefined) return own;
    for (const a of node.aliases ?? []) {
      const v = this.overrides.get(a);
      if (v !== undefined) return v;
    }
    return byDefault;
  }

  setExpanded(ids: Iterable<string>, expanded: boolean) {
    for (const id of ids) this.overrides.set(id, expanded);
    this.expansionVersion++;
    this.emit();
  }

  /** 忘掉用户的展开/折叠，回到默认。 */
  resetExpansion() {
    if (!this.overrides.size) return;
    this.overrides.clear();
    this.expansionVersion++;
    this.emit();
  }

  select(ids: Iterable<string>, lead?: string | null, anchor?: string | null) {
    this.selected = new Set(ids);
    this.lead = lead === undefined ? (this.selected.values().next().value ?? null) : lead;
    this.anchor = anchor === undefined ? this.lead : anchor;
    this.emit();
  }

  toJSON(): PersistedTreeState {
    const expanded: string[] = [];
    const collapsed: string[] = [];
    this.overrides.forEach((v, k) => (v ? expanded : collapsed).push(k));
    return { expanded, collapsed };
  }

  private emit() {
    this.rev++;
    this.listeners.forEach((l) => l());
  }
}
