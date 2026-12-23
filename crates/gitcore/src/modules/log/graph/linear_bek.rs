//! 线性化合并（LinearBek）：隐藏合并提交的主线边，改从并入分支尾部连虚线到主线。
use super::collapsed::WrappedGraph;
use super::{EdgeKind, LinearGraph};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashSet};

const MAX_BLOCK_SIZE: u32 = 200;
const MAGIC_SET_SIZE: u32 = 30;
const MAX_COLLAPSED_MERGES: usize = 10;
/// 向上寻找所属合并时最多检查的合并数，避免在长历史底部悬停时扫描全图。
const MAX_MERGES_CHECKED: usize = 200;

pub struct MergeFragment {
    pub parent: u32,
    pub left: u32,
    right: u32,
    tail_edges: BTreeMap<u32, BTreeSet<u32>>,
    body: BTreeSet<u32>,
    tails: BTreeSet<u32>,
}

impl MergeFragment {
    fn add_tail(&mut self, t: u32) {
        if !self.body.contains(&t) {
            self.tails.insert(t);
        }
    }
    fn add_tail_edge(&mut self, t: u32, d: u32) {
        if !self.body.contains(&t) {
            self.tails.insert(t);
            self.tail_edges.entry(t).or_default().insert(d);
        }
    }
    fn tails_and_body(&self) -> impl Iterator<Item = u32> + '_ {
        self.body.iter().chain(&self.tails).copied()
    }
    pub fn all_nodes(&self) -> impl Iterator<Item = u32> + '_ {
        [self.parent, self.left, self.right].into_iter().chain(self.tails_and_body())
    }

    fn collapse(&self, g: &mut WrappedGraph) {
        for (u, ds) in &self.tail_edges {
            for d in ds {
                remove_edge(g, *u, *d);
            }
        }
        for &t in &self.tails {
            if !g.downs(t).contains(&self.left) {
                g.dotted.add(t, self.left, EdgeKind::Dotted);
            } else if !g.dotted.has(t, self.left) {
                g.hidden.add(t, self.left, EdgeKind::Usual);
                g.dotted.add(t, self.left, EdgeKind::Dotted);
            }
        }
        remove_edge(g, self.parent, self.left);
    }
}

fn remove_edge(g: &mut WrappedGraph, u: u32, d: u32) {
    if g.dotted.has(u, d) {
        g.dotted.remove(u, d, EdgeKind::Dotted);
        g.hidden.add(u, d, EdgeKind::Dotted);
    } else {
        g.hidden.add(u, d, EdgeKind::Usual);
    }
}

fn li(g: &WrappedGraph, row: u32) -> u32 {
    g.perm.layout(g.node_id(row))
}

fn magic_set(g: &WrappedGraph, node: u32) -> HashSet<u32> {
    let mut set = HashSet::new();
    let mut q: BinaryHeap<Reverse<u32>> = g.downs(node).into_iter().map(Reverse).collect();
    while let Some(Reverse(i)) = q.pop() {
        if i > node + MAGIC_SET_SIZE {
            break;
        }
        if set.insert(i) {
            q.extend(g.downs(i).into_iter().map(Reverse));
        }
    }
    set
}

pub fn fragment(g: &WrappedGraph, parent: u32) -> Option<MergeFragment> {
    let mut downs = g.downs(parent);
    downs.sort_unstable();
    let [right, left] = downs[..] else { return None };
    let mut f = MergeFragment { parent, left, right, tail_edges: Default::default(), body: Default::default(), tails: Default::default() };
    let (left_li, right_li) = (li(g, left), li(g, right));
    let mut rows = 1;
    let mut block = 1;
    let mut old_merge = false;
    let mut magic: Option<HashSet<u32>> = None;
    let mut in_magic = |n: u32| magic.get_or_insert_with(|| magic_set(g, left)).contains(&n);
    let mut q: BinaryHeap<Reverse<(u32, u32)>> = g.downs(right).into_iter().map(|d| Reverse((d, right))).collect();
    while let Some(Reverse((next, u))) = q.pop() {
        if next == left {
            f.add_tail(u);
            old_merge = true;
        } else if next < left {
            if next >= right + rows {
                rows = next - right + 1;
                block += 1;
                q.extend(g.downs(next).into_iter().map(|d| Reverse((d, next))));
                f.body.insert(u);
            }
        } else {
            let l = li(g, next);
            let far = next > left + MAGIC_SET_SIZE;
            if left_li > right_li && !old_merge {
                if far || !in_magic(next) {
                    return None;
                }
                f.add_tail_edge(u, next);
            } else if (l > left_li && l < right_li) || l == left_li {
                f.add_tail_edge(u, next);
            } else if l >= right_li {
                return None;
            } else if far {
                if !f.tail_edges.contains_key(&u) && !f.body.contains(&u) {
                    return None;
                }
            } else if in_magic(next) {
                f.add_tail_edge(u, next);
            } else {
                return None;
            }
        }
        if block >= MAX_BLOCK_SIZE {
            return None;
        }
    }
    // 并入的是独立根时没有尾部。
    (!f.tails.is_empty()).then_some(f)
}

/// 从头折叠全部合并，返回成功折叠的合并提交行。
pub fn collapse_all(g: &mut WrappedGraph) -> HashSet<u32> {
    g.dotted.clear();
    g.hidden.clear();
    let mut merges = HashSet::new();
    for i in (0..g.len() as u32).rev() {
        // 绝大多数提交不是合并，先用永久图快速排除。
        if g.perm.parents(g.node_id(i)).len() < 2 {
            continue;
        }
        if let Some(f) = fragment(g, i) {
            f.collapse(g);
            merges.insert(i);
        }
    }
    merges
}

pub fn expand_all(g: &mut WrappedGraph) {
    g.dotted.clear();
    g.hidden.clear();
}

/// 展开一条虚线，恢复折叠时隐藏的边；恢复出虚线则递归展开。
pub fn expand_edge(g: &mut WrappedGraph, tail: u32, first: u32) {
    let mut stack = vec![(tail, first)];
    while let Some((t, c)) = stack.pop() {
        g.dotted.remove(t, c, EdgeKind::Dotted);
        let down = g.hidden.of(t).iter().filter(|e| e.0 > t).map(|e| (t, e.0, e.1));
        let up = g.hidden.of(c).iter().filter(|e| e.0 < c).map(|e| (e.0, c, e.1));
        let hidden: Vec<_> = down.chain(up).collect();
        for (u, d, k) in hidden {
            g.hidden.remove(u, d, k);
            if k == EdgeKind::Dotted {
                stack.push((u, d));
            }
        }
    }
}

fn child_fragments(g: &WrappedGraph, merge: u32) -> Vec<MergeFragment> {
    let mut out: Vec<MergeFragment> = vec![];
    let mut seen = HashSet::from([merge]);
    let mut queue = std::collections::VecDeque::from([merge]);
    while let Some(n) = queue.pop_front() {
        if let Some(f) = fragment(g, n) {
            queue.extend(f.tails_and_body().filter(|x| seen.insert(*x)));
            out.push(f);
            if out.len() > MAX_COLLAPSED_MERGES {
                break;
            }
        }
    }
    out
}

/// 从 `node` 向上寻找未折叠且片段包含它的合并。
fn enclosing(g: &WrappedGraph, merges: &HashSet<u32>, node: u32, contains: impl Fn(&[MergeFragment]) -> bool) -> Option<Vec<MergeFragment>> {
    let mut q = BinaryHeap::from([node]);
    let mut seen = HashSet::from([node]);
    let mut checked = 0;
    while let Some(n) = q.pop() {
        if merges.contains(&n) {
            if g.downs(n).len() != 1 {
                let fs = child_fragments(g, n);
                if !fs.is_empty() && contains(&fs) {
                    return Some(fs);
                }
            }
            checked += 1;
            if checked > MAX_MERGES_CHECKED {
                return None;
            }
        }
        // 遍历的是未叠加虚线的下层图。
        g.perm.children(g.node_id(n)).iter().filter_map(|c| g.row_of(*c)).filter(|u| seen.insert(*u)).for_each(|u| q.push(u));
    }
    None
}

/// 悬停节点时应高亮的行。
pub fn highlight_node(g: &WrappedGraph, merges: &HashSet<u32>, node: u32) -> Option<HashSet<u32>> {
    let fs = enclosing(g, merges, node, |fs| fs.iter().any(|f| f.all_nodes().any(|x| x == node)))?;
    Some(fs.iter().flat_map(|f| f.all_nodes()).collect())
}

/// 点击节点：折叠所属合并。返回是否有变化。
pub fn collapse_node(g: &mut WrappedGraph, merges: &HashSet<u32>, node: u32) -> bool {
    let nodes = |f: &MergeFragment| f.tails_and_body().chain([f.parent]).collect::<Vec<_>>();
    let Some(fs) = enclosing(g, merges, node, |fs| fs.iter().any(|f| f.left == node || nodes(f).contains(&node))) else { return false };
    let all: BTreeSet<u32> = fs.iter().flat_map(nodes).collect();
    for i in all.into_iter().rev() {
        collapse_one(g, i);
    }
    true
}

pub fn collapse_one(g: &mut WrappedGraph, merge: u32) {
    if let Some(f) = fragment(g, merge) {
        f.collapse(g);
    }
}
