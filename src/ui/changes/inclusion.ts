/** 三态勾选：由勾选键集合推导节点状态，并实现 IDEA 的切换规则。 */
import type { CheckState } from '@/ui/tree/Tree';
import { itemKey, type ChangeItem, type ChangesNode } from './model';

export interface Inclusion {
  /** 完全勾选的文件键。 */
  included: ReadonlySet<string>;
  /** 只勾选了部分行的文件键（部分提交）。 */
  partial?: ReadonlySet<string>;
}

export const itemState = (i: ChangeItem, inc: Inclusion): CheckState => {
  const k = itemKey(i);
  return inc.partial?.has(k) ? 'mixed' : inc.included.has(k) ? 'on' : 'off';
};

/** 返回按节点求状态的函数；结果在同一份 inclusion 内缓存，大树上重复查询不会反复遍历。 */
export function nodeStates(inc: Inclusion): (n: ChangesNode) => CheckState {
  if (!inc.included.size && !inc.partial?.size) return () => 'off';
  const cache = new WeakMap<ChangesNode, CheckState>();
  const get = (n: ChangesNode): CheckState => {
    if (n.item) return itemState(n.item, inc);
    let s = cache.get(n);
    if (s) return s;
    let on = false;
    let off = false;
    for (const c of n.children ?? []) {
      const cs = get(c);
      if (cs !== 'off') on = true;
      if (cs !== 'on') off = true;
      if (on && off) break;
    }
    s = on ? (off ? 'mixed' : 'on') : 'off';
    cache.set(n, s);
    return s;
  };
  return get;
}

/** 可勾选的文件（去重）。 */
export function includableItems(nodes: readonly ChangesNode[]): ChangeItem[] {
  const out = new Map<string, ChangeItem>();
  const walk = (list: readonly ChangesNode[]) => {
    for (const n of list) {
      if (n.item && n.checkable) out.set(itemKey(n.item), n.item);
      if (n.children) walk(n.children);
    }
  };
  walk(nodes);
  return [...out.values()];
}

/** 只要有一个没有完全勾选就全部勾选，否则全部取消。没有可勾选对象时返回 null。 */
export function toggleInclusion(nodes: readonly ChangesNode[], inc: Inclusion): { included: Set<string>; items: ChangeItem[]; include: boolean } | null {
  const items = includableItems(nodes);
  if (!items.length) return null;
  const include = items.some((i) => itemState(i, inc) !== 'on');
  const included = new Set(inc.included);
  for (const i of items) {
    if (include) included.add(itemKey(i));
    else included.delete(itemKey(i));
  }
  return { included, items, include };
}
