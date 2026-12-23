/** 树的纯数据操作：展平为行、收集节点、合并单链目录。 */
export interface TreeNodeLike<N> {
  /** 重建后保持不变，展开与选中状态都依赖它。 */
  id: string;
  children?: readonly N[];
  /** 合并单链后被吸收的祖先 id：链条变化时沿用它们的展开状态。 */
  aliases?: readonly string[];
}

export interface TreeRow<N> {
  node: N;
  depth: number;
  /** 父节点所在行，顶层为 -1。 */
  parent: number;
  expanded: boolean;
  hasChildren: boolean;
  /** 同级中的次序与总数（aria）。 */
  pos: number;
  size: number;
}

export function flatten<N extends TreeNodeLike<N>>(roots: readonly N[], isExpanded: (n: N) => boolean): TreeRow<N>[] {
  const out: TreeRow<N>[] = [];
  const walk = (nodes: readonly N[], depth: number, parent: number) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const hasChildren = !!node.children?.length;
      const expanded = hasChildren && isExpanded(node);
      out.push({ node, depth, parent, expanded, hasChildren, pos: i + 1, size: nodes.length });
      if (expanded) walk(node.children!, depth + 1, out.length - 1);
    }
  };
  walk(roots, 0, -1);
  return out;
}

/** 前序遍历；visit 返回 false 时跳过子树。 */
export function walkTree<N extends TreeNodeLike<N>>(roots: readonly N[], visit: (n: N, depth: number) => boolean | void, depth = 0) {
  for (const n of roots) if (visit(n, depth) !== false && n.children) walkTree(n.children, visit, depth + 1);
}

export function countNodes<N extends TreeNodeLike<N>>(roots: readonly N[], limit = Infinity): number {
  let n = 0;
  const walk = (nodes: readonly N[]) => {
    for (const c of nodes) {
      if (++n > limit) return;
      if (c.children) walk(c.children);
    }
  };
  walk(roots);
  return n;
}

/** 从根到目标节点的路径（含自身）；不存在返回 null。 */
export function pathTo<N extends TreeNodeLike<N>>(roots: readonly N[], match: (n: N) => boolean): N[] | null {
  for (const n of roots) {
    if (match(n)) return [n];
    const sub = n.children && pathTo(n.children, match);
    if (sub) return [n, ...sub];
  }
  return null;
}

/**
 * 合并只有一个子节点的链（目录 a → b → c 显示为 a/b/c）。
 * merge 返回合并后的节点，返回 null 表示这两层不能合并。
 */
export function compactChains<N extends TreeNodeLike<N>>(roots: readonly N[], merge: (parent: N, onlyChild: N) => N | null): N[] {
  return roots.map((r) => {
    let node = r;
    while (node.children?.length === 1) {
      const child = node.children[0];
      const merged = child.children?.length ? merge(node, child) : null;
      if (!merged) break;
      node = merged;
    }
    return node.children?.length ? { ...node, children: compactChains(node.children, merge) } : node;
  });
}
