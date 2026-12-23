//! 在永久图之上叠加排序、附加边、隐藏边与节点可见性。
use super::{BitSet, Edge, EdgeKind, LinearGraph, PermGraph, SortMap};
use std::collections::HashMap;
use std::sync::Arc;

/// 双向存储的普通边，按插入顺序返回。
#[derive(Default, Clone)]
pub struct EdgeStore(HashMap<u32, Vec<(u32, EdgeKind)>>);

impl EdgeStore {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn clear(&mut self) {
        self.0.clear();
    }
    pub fn add(&mut self, a: u32, b: u32, kind: EdgeKind) {
        for (x, y) in [(a, b), (b, a)] {
            let v = self.0.entry(x).or_default();
            if !v.contains(&(y, kind)) {
                v.push((y, kind));
            }
        }
    }
    pub fn remove(&mut self, a: u32, b: u32, kind: EdgeKind) {
        for (x, y) in [(a, b), (b, a)] {
            if let Some(v) = self.0.get_mut(&x) {
                v.retain(|e| *e != (y, kind));
                if v.is_empty() {
                    self.0.remove(&x);
                }
            }
        }
    }
    pub fn has(&self, a: u32, b: u32) -> bool {
        self.of(a).iter().any(|e| e.0 == b)
    }
    pub fn of(&self, a: u32) -> &[(u32, EdgeKind)] {
        self.0.get(&a).map(|v| v.as_slice()).unwrap_or(&[])
    }
}

/// 永久图 + 可选排序 + 附加虚线 − 隐藏边。LinearBek 与 First Parent 都用它表达。
pub struct WrappedGraph {
    pub perm: Arc<PermGraph>,
    pub sort: Option<Arc<SortMap>>,
    pub dotted: EdgeStore,
    pub hidden: EdgeStore,
}

impl WrappedGraph {
    pub fn new(perm: Arc<PermGraph>, sort: Option<Arc<SortMap>>) -> Self {
        Self { perm, sort, dotted: Default::default(), hidden: Default::default() }
    }
    fn row(&self, id: u32) -> u32 {
        self.sort.as_ref().map_or(id, |s| s.to_row[id as usize])
    }
    /// 不含附加与隐藏的原始邻边。
    fn base_adjacent(&self, row: u32, f: &mut dyn FnMut(Edge)) {
        let Some(s) = &self.sort else { return self.perm.adjacent(row, f) };
        self.perm.adjacent(s.to_id[row as usize], &mut |mut e| {
            e.up = e.up.map(|i| s.to_row[i as usize]);
            e.down = e.down.map(|i| s.to_row[i as usize]);
            f(e)
        });
    }
}

impl LinearGraph for WrappedGraph {
    fn len(&self) -> usize {
        self.perm.len()
    }
    fn node_id(&self, row: u32) -> u32 {
        self.sort.as_ref().map_or(row, |s| s.to_id[row as usize])
    }
    fn row_of(&self, id: u32) -> Option<u32> {
        ((id as usize) < self.perm.len()).then(|| self.row(id))
    }
    fn adjacent(&self, row: u32, f: &mut dyn FnMut(Edge)) {
        if self.dotted.is_empty() && self.hidden.is_empty() {
            return self.base_adjacent(row, f);
        }
        let hidden = self.hidden.of(row);
        let mut g = |e: Edge| {
            let other = e.ends().map(|(u, d)| if u == row { d } else { u });
            if !other.is_some_and(|o| hidden.contains(&(o, e.kind))) {
                f(e);
            }
        };
        for (o, k) in self.dotted.of(row) {
            g(Edge::normal(row, *o, *k));
        }
        self.base_adjacent(row, &mut g);
    }
}

/// 照搬 DottedFilterEdgesGenerator 的近似算法：个别拓扑会漏边，与 IDEA 保持一致，不做修正。
fn filter_edges(g: &impl LinearGraph, vis: impl Fn(u32) -> bool, mut add: impl FnMut(u32, u32)) {
    let n = g.len();
    let mut num = vec![i64::MIN; n];
    for i in 0..n as u32 {
        let (mut near, mut adj) = (i64::MIN, i64::MIN);
        let v = vis(i);
        for u in g.ups(i) {
            match (v, vis(u)) {
                (true, true) => adj = adj.max(num[u as usize]),
                (false, true) => near = near.max(u as i64),
                _ => near = near.max(num[u as usize]),
            }
        }
        num[i as usize] = if v && (near == adj || near == i64::MIN) { adj } else { near };
        if v && near != adj && near != i64::MIN {
            add(i, near as u32);
        }
    }
    num.fill(i64::MAX);
    for i in (0..n as u32).rev() {
        let (mut near, mut adj) = (i64::MAX, i64::MAX);
        let v = vis(i);
        for d in g.downs(i) {
            match (v, vis(d)) {
                (true, true) => adj = adj.min(num[d as usize]),
                (false, true) => near = near.min(d as i64),
                _ => near = near.min(num[d as usize]),
            }
        }
        num[i as usize] = if v && (near == adj || near == i64::MAX) { adj } else { near };
        if v && near != adj && near != i64::MAX {
            add(i, near as u32);
        }
    }
}

const HIDDEN: u32 = u32::MAX;

/// 只显示部分节点的图；行号为可见行。本类型内“delegate 行”指 `inner` 的行号。
pub struct CollapsedGraph {
    pub inner: WrappedGraph,
    /// 初始可见集（delegate 行），展开全部时恢复到它。
    matched: BitSet,
    visible: BitSet,
    /// 端点为 delegate 行。
    pub dotted: EdgeStore,
    rows: Vec<u32>,
    to_row: Vec<u32>,
}

impl CollapsedGraph {
    /// `matched` 以 nodeId 为下标。
    pub fn new(inner: WrappedGraph, matched_ids: &BitSet) -> Self {
        let matched = if inner.sort.is_some() {
            let mut m = BitSet::new(inner.len());
            matched_ids.iter().for_each(|id| m.set(inner.row(id), true));
            m
        } else {
            matched_ids.clone()
        };
        let mut g = Self { inner, visible: matched.clone(), matched, dotted: Default::default(), rows: vec![], to_row: vec![] };
        g.rebuild();
        g
    }
    fn rebuild(&mut self) {
        self.rows = self.visible.iter().collect();
        self.to_row.clear();
        self.to_row.resize(self.inner.len(), HIDDEN);
        for (i, r) in self.rows.iter().enumerate() {
            self.to_row[*r as usize] = i as u32;
        }
    }
    pub fn delegate_row(&self, row: u32) -> u32 {
        self.rows[row as usize]
    }
    pub fn is_matched(&self, delegate: u32) -> bool {
        self.matched.get(delegate)
    }
    /// 修改可见性（delegate 行）并重建行映射。
    pub fn update_visibility(&mut self, f: impl FnOnce(&mut BitSet)) {
        f(&mut self.visible);
        self.rebuild();
    }
    /// 恢复初始可见性并清除附加虚线。
    pub fn reset(&mut self) {
        self.dotted.clear();
        self.visible = self.matched.clone();
        self.rebuild();
    }
    fn compiled(&self, delegate: u32) -> Option<u32> {
        Some(self.to_row[delegate as usize]).filter(|r| *r != HIDDEN)
    }

    /// 用虚线连接过滤后“最近的可见祖先/后代”。
    pub fn add_filter_edges(&mut self) {
        let mut dotted = std::mem::take(&mut self.dotted);
        filter_edges(&self.inner, |i| self.visible.get(i), |a, b| dotted.add(a, b, EdgeKind::Dotted));
        self.dotted = dotted;
    }

    /// 在当前显示的图上再隐藏几行（可见行号），断开处以虚线相连。
    /// IDEA 只在文件历史中用它隐藏平凡合并；日志没有对应的菜单，仅保留算法与用例。
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn hide_inplace(&mut self, hide: &[u32]) {
        let mut add = vec![];
        filter_edges(self, |r| !hide.contains(&r), |a, b| add.push((self.delegate_row(a), self.delegate_row(b))));
        add.into_iter().for_each(|(a, b)| self.dotted.add(a, b, EdgeKind::Dotted));
        let gone: Vec<u32> = hide.iter().map(|r| self.delegate_row(*r)).collect();
        self.update_visibility(|v| gone.iter().for_each(|r| v.set(*r, false)));
    }

    /// 仅第一父提交。第一父未加载时在该处停止，而不是误走第二父。
    pub fn first_parent(perm: Arc<PermGraph>, starts: impl IntoIterator<Item = u32>, matched: Option<&BitSet>) -> Self {
        let mut visible = BitSet::new(perm.len());
        let mut seen = BitSet::new(perm.len());
        let mut inner = WrappedGraph::new(perm.clone(), None);
        for s in starts {
            let mut node = s;
            while seen.insert(node) {
                if matched.is_none_or(|m| m.get(node)) {
                    visible.set(node, true);
                }
                let Some((first, rest)) = perm.parents(node).split_first() else { break };
                for d in rest.iter().filter(|d| **d >= 0) {
                    inner.hidden.add(node, *d as u32, EdgeKind::Usual);
                }
                if *first < 0 {
                    break;
                }
                node = *first as u32;
            }
        }
        let mut g = Self::new(inner, &visible);
        if matched.is_some() {
            g.add_filter_edges();
        }
        g
    }
}

impl LinearGraph for CollapsedGraph {
    fn len(&self) -> usize {
        self.rows.len()
    }
    fn node_id(&self, row: u32) -> u32 {
        self.inner.node_id(self.delegate_row(row))
    }
    fn row_of(&self, id: u32) -> Option<u32> {
        self.compiled(self.inner.row_of(id)?)
    }
    fn adjacent(&self, row: u32, f: &mut dyn FnMut(Edge)) {
        let dr = self.delegate_row(row);
        self.inner.adjacent(dr, &mut |mut e| {
            for end in [&mut e.up, &mut e.down] {
                if let Some(r) = *end {
                    let Some(c) = self.compiled(r) else { return };
                    *end = Some(c);
                }
            }
            f(e);
        });
        for (o, k) in self.dotted.of(dr) {
            if let Some(o) = self.compiled(*o) {
                f(Edge::normal(row, o, *k));
            }
        }
    }
}
