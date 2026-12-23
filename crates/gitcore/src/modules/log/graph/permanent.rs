//! 永久图与布局。
use super::{Edge, EdgeKind, LinearGraph};
use std::cmp::Ordering;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BitSet(Vec<u64>);

impl BitSet {
    pub fn new(n: usize) -> Self {
        Self(vec![0; n.div_ceil(64)])
    }
    pub fn full(n: usize) -> Self {
        let mut v = vec![u64::MAX; n.div_ceil(64)];
        if n % 64 != 0 {
            *v.last_mut().unwrap() = (1 << (n % 64)) - 1;
        }
        Self(v)
    }
    pub fn get(&self, i: u32) -> bool {
        self.0.get(i as usize / 64).is_some_and(|w| w >> (i % 64) & 1 == 1)
    }
    pub fn set(&mut self, i: u32, on: bool) {
        let w = &mut self.0[i as usize / 64];
        if on {
            *w |= 1 << (i % 64);
        } else {
            *w &= !(1 << (i % 64));
        }
    }
    /// 置位并返回此前是否未置位。
    pub fn insert(&mut self, i: u32) -> bool {
        let fresh = !self.get(i);
        self.set(i, true);
        fresh
    }
    pub fn and(&mut self, o: &BitSet) {
        for (i, w) in self.0.iter_mut().enumerate() {
            *w &= o.0.get(i).copied().unwrap_or(0);
        }
    }
    pub fn or(&mut self, o: &BitSet) {
        for (w, x) in self.0.iter_mut().zip(&o.0) {
            *w |= x;
        }
    }
    pub fn subtract(&mut self, o: &BitSet) {
        for (w, x) in self.0.iter_mut().zip(&o.0) {
            *w &= !x;
        }
    }
    pub fn count(&self) -> usize {
        self.0.iter().map(|w| w.count_ones() as usize).sum()
    }
    pub fn iter(&self) -> impl Iterator<Item = u32> + '_ {
        self.0.iter().enumerate().flat_map(|(i, w)| {
            let mut w = *w;
            std::iter::from_fn(move || {
                (w != 0).then(|| {
                    let b = w.trailing_zeros();
                    w &= w - 1;
                    i as u32 * 64 + b
                })
            })
        })
    }
}

/// 不可变的完整图。邻接用 CSR 存储，50 万提交约 10 MB。
pub struct PermGraph {
    child_off: Vec<u32>,
    children: Vec<u32>,
    parent_off: Vec<u32>,
    /// 非负为 nodeId；负数为未加载提交的 id（从 -2 递减）。
    parents: Vec<i32>,
    layout: Vec<u32>,
    important_heads: Vec<u32>,
}

impl PermGraph {
    /// `parents` 中未加载的父由调用者按出现顺序分配 -2, -3…。重复父与指向更早行的父会被丢弃。
    /// `branches` 为分支引用所在节点；`cmp` 决定图头的左右次序。
    pub fn build(
        parent_off: Vec<u32>,
        parents: Vec<i32>,
        branches: impl IntoIterator<Item = u32>,
        cmp: impl FnMut(&u32, &u32) -> Ordering,
    ) -> Self {
        let (parent_off, parents) = clean(parent_off, parents);
        let n = parent_off.len() - 1;
        let mut child_off = vec![0u32; n + 1];
        for p in parents.iter().filter(|p| **p >= 0) {
            child_off[*p as usize + 1] += 1;
        }
        for i in 0..n {
            child_off[i + 1] += child_off[i];
        }
        let mut next = child_off.clone();
        let mut children = vec![0u32; child_off[n] as usize];
        for i in 0..n {
            for p in &parents[parent_off[i] as usize..parent_off[i + 1] as usize] {
                if *p >= 0 {
                    children[next[*p as usize] as usize] = i as u32;
                    next[*p as usize] += 1;
                }
            }
        }
        // 唯一父正好是下一行的子提交排在其他子提交之前（IDEA 的 simpleNodes 压缩带来的次序）。
        for i in 1..n {
            let up = i - 1;
            let ps = &parents[parent_off[up] as usize..parent_off[up + 1] as usize];
            if ps == [i as i32] {
                children[child_off[i] as usize..child_off[i + 1] as usize].rotate_right(1);
            }
        }
        let mut g = Self { child_off, children, parent_off, parents, layout: vec![], important_heads: vec![] };
        g.build_layout(branches, cmp);
        g
    }

    fn build_layout(&mut self, branches: impl IntoIterator<Item = u32>, cmp: impl FnMut(&u32, &u32) -> Ordering) {
        let n = self.len();
        let mut seen = BitSet::new(n);
        let mut heads: Vec<u32> = branches.into_iter().filter(|b| seen.insert(*b)).collect();
        heads.extend((0..n as u32).filter(|i| self.children(*i).is_empty() && !seen.get(*i)));
        heads.sort_by(cmp);
        let mut layout = vec![0u32; n];
        let mut current = 1;
        let mut stack = vec![];
        for h in heads {
            if layout[h as usize] != 0 {
                continue;
            }
            self.important_heads.push(h);
            stack.push(h);
            while let Some(&c) = stack.last() {
                let first = layout[c as usize] == 0;
                if first {
                    layout[c as usize] = current;
                }
                match self.parents(c).iter().find(|p| **p >= 0 && layout[**p as usize] == 0) {
                    Some(d) => stack.push(*d as u32),
                    None => {
                        if first {
                            current += 1;
                        }
                        stack.pop();
                    }
                }
            }
        }
        self.layout = layout;
    }

    pub fn children(&self, id: u32) -> &[u32] {
        &self.children[self.child_off[id as usize] as usize..self.child_off[id as usize + 1] as usize]
    }
    pub fn parents(&self, id: u32) -> &[i32] {
        &self.parents[self.parent_off[id as usize] as usize..self.parent_off[id as usize + 1] as usize]
    }
    pub fn layout(&self, id: u32) -> u32 {
        self.layout[id as usize]
    }
    pub fn important_heads(&self) -> &[u32] {
        &self.important_heads
    }
    /// 节点所属的图头，决定颜色。
    pub fn head_of(&self, id: u32) -> u32 {
        let li = self.layout(id);
        let i = self.important_heads.partition_point(|h| self.layout(*h) <= li);
        self.important_heads[i.saturating_sub(1)]
    }

    /// 从 `heads` 沿父方向可达的节点。
    pub fn reachable(&self, heads: impl IntoIterator<Item = u32>) -> BitSet {
        let mut set = BitSet::new(self.len());
        let mut stack: Vec<u32> = heads.into_iter().filter(|h| set.insert(*h)).collect();
        while let Some(c) = stack.pop() {
            for p in self.parents(c) {
                if *p >= 0 && set.insert(*p as u32) {
                    stack.push(*p as u32);
                }
            }
        }
        set
    }

    /// 沿子方向遍历 `id` 的全部后代（含自身）。
    pub fn walk_up(&self, id: u32, mut f: impl FnMut(u32)) {
        let mut set = BitSet::new(self.len());
        set.insert(id);
        let mut stack = vec![id];
        while let Some(c) = stack.pop() {
            f(c);
            stack.extend(self.children(c).iter().filter(|u| set.insert(**u)));
        }
    }
}

fn clean(off: Vec<u32>, parents: Vec<i32>) -> (Vec<u32>, Vec<i32>) {
    let mut o = Vec::with_capacity(off.len());
    let mut out: Vec<i32> = Vec::with_capacity(parents.len());
    o.push(0);
    for i in 0..off.len() - 1 {
        let start = out.len();
        for p in &parents[off[i] as usize..off[i + 1] as usize] {
            // 父必须在子之后，否则后续遍历可能死循环。
            if (*p < 0 || *p > i as i32) && !out[start..].contains(p) {
                out.push(*p);
            }
        }
        o.push(out.len() as u32);
    }
    (o, out)
}

impl LinearGraph for PermGraph {
    fn len(&self) -> usize {
        self.parent_off.len() - 1
    }
    fn node_id(&self, row: u32) -> u32 {
        row
    }
    fn row_of(&self, id: u32) -> Option<u32> {
        ((id as usize) < self.len()).then_some(id)
    }
    fn adjacent(&self, row: u32, f: &mut dyn FnMut(Edge)) {
        for c in self.children(row) {
            f(Edge::normal(*c, row, EdgeKind::Usual));
        }
        for p in self.parents(row) {
            f(if *p >= 0 { Edge::normal(row, *p as u32, EdgeKind::Usual) } else { Edge::special(row, *p, EdgeKind::NotLoaded) });
        }
    }
}
