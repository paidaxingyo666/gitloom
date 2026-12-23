/** ChangesTree 的外部句柄：读取选中文件、diff 链、上一处/下一处文件，并保存展开状态。 */
import { useState, useSyncExternalStore } from 'react';
import { TreeState } from '@/ui/tree/treeState';
import { countNodes, walkTree } from '@/ui/tree/treeModel';
import { EXPAND_LIMIT, type TreeHandle } from '@/ui/tree/Tree';
import { nodeStates, type Inclusion } from './inclusion';
import { diffChain, itemKey, itemsUnder, type ChangeItem, type ChangesGroup, type ChangesNode } from './model';

export class ChangesTreeController {
  readonly state = new TreeState();
  /** 当前节点；由 ChangesTree 写入。 */
  roots: readonly ChangesNode[] = [];
  tree: TreeHandle<ChangesNode> | null = null;
  /** 分组首次出现时的默认展开，之后不随活动列表切换而改变。 */
  readonly groupDefaults = new Map<string, boolean>();
  private listeners = new Set<() => void>();
  private rev = 0;
  private cache: { rev: number; items: ChangeItem[]; nodes: ChangesNode[] } | null = null;

  constructor() {
    this.state.subscribe(() => this.changed());
  }

  setRoots(roots: readonly ChangesNode[]) {
    if (roots === this.roots) return;
    this.roots = roots;
    this.changed();
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /** 选中的节点，按显示次序。 */
  selectedNodes(): ChangesNode[] {
    return this.compute().nodes;
  }

  /** 选中的文件：目录与分组展开为其下全部文件，去重，按显示次序。引用在内容不变时稳定。 */
  selectedItems = (): ChangeItem[] => this.compute().items;

  /** 直接选中的分组节点（例如 changelist）。 */
  selectedGroups(): ChangesGroup[] {
    return this.selectedNodes().flatMap((n) => (n.type === 'group' ? [n.group!] : []));
  }

  /** 焦点所在的分组：选中节点所属的 changelist 等。 */
  currentGroup(): ChangesGroup | null {
    return this.selectedNodes()[0]?.group ?? null;
  }

  allItems(): ChangeItem[] {
    return itemsUnder(this.roots);
  }

  diffChain(): { items: ChangeItem[]; index: number } {
    return diffChain(this.roots, this.selectedItems());
  }

  /** 相邻文件；到头返回 null。from 缺省为当前选中的（最后一个或第一个）文件。 */
  neighbor(dir: 1 | -1, from?: ChangeItem): ChangeItem | null {
    const all = this.allItems();
    const sel = this.selectedItems();
    const cur = from ?? (dir > 0 ? sel[sel.length - 1] : sel[0]);
    if (!cur) return all[dir > 0 ? 0 : all.length - 1] ?? null;
    const key = itemKey(cur);
    const at = all.findIndex((i) => i === cur || itemKey(i) === key);
    return at < 0 ? null : (all[at + dir] ?? null);
  }

  /** 选中下一个/上一个文件并返回它。 */
  selectNeighbor(dir: 1 | -1): ChangeItem | null {
    const next = this.neighbor(dir);
    if (next) this.selectItem(next);
    return next;
  }

  selectItem(item: Pick<ChangeItem, 'root' | 'path' | 'key'>, opts?: { focus?: boolean }): boolean {
    const key = itemKey(item);
    let id: string | null = null;
    walkTree(this.roots, (n) => {
      if (id === null && n.item && itemKey(n.item) === key) id = n.id;
      return id === null;
    });
    return id !== null && this.selectNode(id, opts);
  }

  selectNode(id: string, opts?: { focus?: boolean }): boolean {
    if (this.tree) return this.tree.selectNode(id, opts);
    this.state.select([id]);
    return true;
  }

  /**
   * 恢复为初始状态（IDEA resetTreeState）：默认展开；有勾选时折叠完全未勾选的节点并选中第一个勾选的文件。
   * 对话框打开或内容整体更换时调用。
   */
  reset(inclusion?: Inclusion) {
    this.groupDefaults.clear();
    this.state.resetExpansion();
    this.state.select([]);
    if (!inclusion?.included.size || countNodes(this.roots, EXPAND_LIMIT) > EXPAND_LIMIT) return;
    const stateOf = nodeStates(inclusion);
    const closed: string[] = [];
    let first: string | null = null;
    walkTree(this.roots, (n) => {
      const s = stateOf(n);
      if (n.children?.length && s === 'off') closed.push(n.id);
      if (first === null && n.item && s === 'on') first = n.id;
    });
    this.state.setExpanded(closed, false);
    if (first) this.selectNode(first);
  }

  private compute() {
    if (this.cache?.rev === this.rev) return this.cache;
    const nodes: ChangesNode[] = [];
    const items: ChangeItem[] = [];
    const seen = new Set<ChangeItem>();
    const walk = (list: readonly ChangesNode[], inside: boolean) => {
      for (const n of list) {
        const own = this.state.selected.has(n.id);
        if (own) nodes.push(n);
        if (n.item && (inside || own) && !seen.has(n.item)) {
          seen.add(n.item);
          items.push(n.item);
        }
        if (n.children) walk(n.children, inside || own);
      }
    };
    if (this.state.selected.size) walk(this.roots, false);
    const old = this.cache?.items;
    const same = old && old.length === items.length && old.every((x, i) => x === items[i]);
    return (this.cache = { rev: this.rev, nodes, items: same ? old : items });
  }

  private changed() {
    this.rev++;
    this.listeners.forEach((l) => l());
  }
}

const remembered = new Map<string, ChangesTreeController>();

/** 创建控制器。给出 memoryKey 时，组件卸载再挂载（切换标签、隐藏工具窗口）后展开与选择仍保留。 */
export function useChangesTree(memoryKey?: string): ChangesTreeController {
  const [own] = useState(() => new ChangesTreeController());
  if (!memoryKey) return own;
  let c = remembered.get(memoryKey);
  if (!c) remembered.set(memoryKey, (c = own));
  return c;
}

const none: ChangeItem[] = [];

/** 订阅选中的文件；仅在文件集合变化时重渲。 */
export function useSelectedItems(tree: ChangesTreeController | null | undefined): ChangeItem[] {
  return useSyncExternalStore(tree?.subscribe ?? noop, tree?.selectedItems ?? (() => none));
}
const noop = () => () => {};
