//! 一个日志视图看到的图：排序、过滤、折叠状态与图上的交互。
use super::collapsed::{CollapsedGraph, WrappedGraph};
use super::fragments::{middle_nodes, Fragments, HOVER_BOUND};
use super::print::{PrintConfig, Printer};
use super::{linear_bek, BitSet, Edge, EdgeKind, Element, ElementKind, LinearGraph, PermGraph, PrintElement, SortMap};
use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

#[derive(Clone)]
pub enum Sort {
    Normal,
    Bek(Arc<SortMap>),
    LinearBek(Arc<SortMap>),
    FirstParent,
}

/// 构建可见图所需的输入，均以 nodeId 表示。
pub struct GraphSpec<'a> {
    pub sort: Sort,
    /// None 表示所有分支可见。
    pub heads: Option<Vec<u32>>,
    /// None 表示没有条件过滤。
    pub matched: Option<&'a BitSet>,
    pub branch_nodes: Arc<BitSet>,
    pub show_long_edges: bool,
}

enum Kind {
    /// 分支过滤 + 折叠。
    Collapsed(CollapsedGraph),
    /// 条件过滤或 First Parent：不支持折叠。
    Filtered(CollapsedGraph),
    Linear(WrappedGraph, HashSet<u32>),
    LinearBranch(CollapsedGraph, HashSet<u32>),
}

pub struct VisibleGraph {
    kind: Kind,
    perm: Arc<PermGraph>,
    branch_nodes: Arc<BitSet>,
    cfg: PrintConfig,
}

#[derive(Debug, PartialEq)]
pub enum Hover {
    None,
    /// 箭头：只高亮该元素；值为目标 nodeId（未加载为负）。
    Arrow(i32),
    /// 高亮这些可见行构成的片段。
    Rows(BTreeSet<u32>),
}

macro_rules! with_graph {
    ($self:expr, $g:ident => $body:expr) => {
        match &$self.kind {
            Kind::Collapsed($g) | Kind::Filtered($g) | Kind::LinearBranch($g, _) => $body,
            Kind::Linear($g, _) => $body,
        }
    };
}

impl VisibleGraph {
    pub fn new(perm: Arc<PermGraph>, spec: GraphSpec) -> Self {
        let reach = |heads: &Option<Vec<u32>>| match heads {
            Some(h) => perm.reachable(h.iter().copied()),
            None => BitSet::full(perm.len()),
        };
        let filtered = |inner: WrappedGraph, m: &BitSet| {
            let mut vis = reach(&spec.heads);
            vis.and(m);
            let mut g = CollapsedGraph::new(inner, &vis);
            g.add_filter_edges();
            Kind::Filtered(g)
        };
        let kind = match (&spec.sort, spec.matched) {
            (Sort::FirstParent, m) => {
                let starts: Vec<u32> = match &spec.heads {
                    Some(h) => h.clone(),
                    None => spec.branch_nodes.iter().chain((0..perm.len() as u32).filter(|i| perm.children(*i).is_empty())).collect(),
                };
                Kind::Filtered(CollapsedGraph::first_parent(perm.clone(), starts, m))
            }
            (Sort::LinearBek(s), m) => {
                let mut inner = WrappedGraph::new(perm.clone(), Some(s.clone()));
                let merges = linear_bek::collapse_all(&mut inner);
                match m {
                    Some(m) => filtered(inner, m),
                    None if spec.heads.is_some() => Kind::LinearBranch(CollapsedGraph::new(inner, &reach(&spec.heads)), merges),
                    None => Kind::Linear(inner, merges),
                }
            }
            (s, m) => {
                let sort = if let Sort::Bek(s) = s { Some(s.clone()) } else { None };
                let inner = WrappedGraph::new(perm.clone(), sort);
                match m {
                    Some(m) => filtered(inner, m),
                    None => Kind::Collapsed(CollapsedGraph::new(inner, &reach(&spec.heads))),
                }
            }
        };
        Self { kind, perm, branch_nodes: spec.branch_nodes, cfg: PrintConfig::new(spec.show_long_edges) }
    }

    pub fn set_long_edges(&mut self, show: bool) {
        self.cfg = PrintConfig::new(show);
    }
    pub fn len(&self) -> usize {
        with_graph!(self, g => g.len())
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn node_id(&self, row: u32) -> u32 {
        with_graph!(self, g => g.node_id(row))
    }
    pub fn row_of(&self, id: u32) -> Option<u32> {
        with_graph!(self, g => g.row_of(id))
    }
    pub fn can_collapse(&self) -> bool {
        !matches!(self.kind, Kind::Filtered(_))
    }
    /// 可见图中的父/子行，升序。
    pub fn adjacent_rows(&self, row: u32, parents: bool) -> Vec<u32> {
        let mut v = with_graph!(self, g => if parents { g.downs(row) } else { g.ups(row) });
        v.sort_unstable();
        v.dedup();
        v
    }
    pub fn print(&self, from: u32, to: u32) -> Vec<Vec<PrintElement>> {
        with_graph!(self, g => Printer { graph: g, layout: |r| self.perm.layout(g.node_id(r)) as i64, cfg: self.cfg }.rows(from, to))
    }
    pub fn recommended_width(&self) -> u32 {
        with_graph!(self, g => Printer { graph: g, layout: |_| 0, cfg: self.cfg }.recommended_width())
    }

    /// 元素颜色 id。`head_color` 返回图头引用名的颜色（无引用为 0）。
    pub fn color(&self, el: &Element, head_color: impl Fn(u32) -> i32) -> i32 {
        let li = |r: u32| self.perm.layout(self.node_id(r));
        let row = match el {
            Element::Node(r) => *r,
            Element::Edge(e) => match e.ends() {
                Some((u, d)) => if li(u) >= li(d) { u } else { d },
                None => e.any_end(),
            },
        };
        let id = self.node_id(row);
        let (l, head) = (self.perm.layout(id), self.perm.head_of(id));
        if self.perm.layout(head) == l { head_color(head) } else { l as i32 }
    }

    fn arrow_target(&self, p: &PrintElement) -> Option<i32> {
        let (Element::Edge(e), ElementKind::Edge { arrow: true, up, .. }) = (&p.element, p.kind) else { return None };
        if e.kind == EdgeKind::NotLoaded {
            return e.target;
        }
        let (u, d) = e.ends()?;
        Some(self.node_id(if up { u } else { d }) as i32)
    }

    fn dotted_of(g: &impl LinearGraph, el: Element) -> Option<Edge> {
        match el {
            Element::Edge(e) => (e.kind == EdgeKind::Dotted).then_some(e),
            Element::Node(r) => g.edges(r).into_iter().find(|e| e.kind == EdgeKind::Dotted),
        }
    }

    fn fragments<'a, G: LinearGraph>(&'a self, graph: &'a G) -> Fragments<'a, G, impl Fn(u32) -> bool + 'a> {
        Fragments { graph, pinned: move |r| self.branch_nodes.get(graph.node_id(r)) }
    }

    /// 悬停：虚线高亮两端，其余高亮所在的线性片段。
    pub fn hover(&self, p: &PrintElement) -> Hover {
        if let Some(t) = self.arrow_target(p) {
            return Hover::Arrow(t);
        }
        let rows: Option<BTreeSet<u32>> = match &self.kind {
            Kind::Filtered(_) => None,
            Kind::Collapsed(g) => match Self::dotted_of(g, p.element).and_then(|e| e.ends()) {
                Some((u, d)) => Some(BTreeSet::from([u, d])),
                None => self.fragments(g).of_element(p.element, HOVER_BOUND).map(|(u, d)| middle_nodes(g, u, d, false)),
            },
            Kind::Linear(g, merges) => Self::linear_hover(g, merges, p.element),
            Kind::LinearBranch(g, merges) => {
                let rows = Self::linear_hover(&g.inner, merges, Self::to_delegate(g, p.element));
                rows.map(|r| r.into_iter().filter_map(|d| g.row_of(g.inner.node_id(d))).collect())
            }
        };
        rows.map_or(Hover::None, Hover::Rows)
    }

    fn linear_hover(g: &WrappedGraph, merges: &HashSet<u32>, el: Element) -> Option<BTreeSet<u32>> {
        if let Element::Node(r) = el {
            if let Some(rows) = linear_bek::highlight_node(g, merges, r) {
                return Some(rows.into_iter().collect());
            }
        }
        Self::dotted_of(g, el)?.ends().map(|(u, d)| BTreeSet::from([u, d]))
    }

    fn to_delegate(g: &CollapsedGraph, el: Element) -> Element {
        match el {
            Element::Node(r) => Element::Node(g.delegate_row(r)),
            Element::Edge(mut e) => {
                e.up = e.up.map(|r| g.delegate_row(r));
                e.down = e.down.map(|r| g.delegate_row(r));
                Element::Edge(e)
            }
        }
    }

    /// 点击：箭头返回目标 nodeId；否则折叠或展开，返回图是否变化。
    pub fn click(&mut self, p: &PrintElement) -> Result<i32, bool> {
        if let Some(t) = self.arrow_target(p) {
            return Ok(t);
        }
        // 先只读地算出要做的修改，避免与可变借用冲突。
        let fold = match &self.kind {
            Kind::Collapsed(g) => match Self::dotted_of(g, p.element).and_then(|e| e.ends()) {
                Some((u, d)) => {
                    let (u, d) = (g.delegate_row(u), g.delegate_row(d));
                    Some(Fold { show: true, up: u, down: d, middle: middle_nodes(&g.inner, u, d, true), dotted: vec![(u, d)] })
                }
                None => self.fragments(g).of_element(p.element, u32::MAX).map(|(u, d)| {
                    let mid = middle_nodes(g, u, d, true);
                    let dotted = mid.iter().flat_map(|r| g.edges(*r)).filter(|e| e.kind == EdgeKind::Dotted).filter_map(|e| e.ends());
                    Fold {
                        show: false,
                        up: g.delegate_row(u),
                        down: g.delegate_row(d),
                        dotted: dotted.map(|(a, b)| (g.delegate_row(a), g.delegate_row(b))).collect(),
                        middle: mid.iter().map(|r| g.delegate_row(*r)).collect(),
                    }
                }),
            },
            _ => None,
        };
        match &mut self.kind {
            Kind::Collapsed(g) => {
                let Some(f) = fold else { return Err(false) };
                if !f.show {
                    g.dotted.add(f.up, f.down, EdgeKind::Dotted);
                }
                f.dotted.iter().for_each(|(a, b)| g.dotted.remove(*a, *b, EdgeKind::Dotted));
                // 展开时只恢复初始可见集内的节点，被分支过滤掉的不应出现。
                let rows: Vec<u32> = f.middle.into_iter().filter(|r| g.is_matched(*r)).collect();
                g.update_visibility(|v| rows.iter().for_each(|r| v.set(*r, f.show)));
                Err(true)
            }
            Kind::Filtered(_) => Err(false),
            Kind::Linear(g, merges) => Err(Self::linear_click(g, merges, p.element)),
            Kind::LinearBranch(g, merges) => {
                let el = Self::to_delegate(g, p.element);
                Err(Self::linear_click(&mut g.inner, merges, el))
            }
        }
    }

    fn linear_click(g: &mut WrappedGraph, merges: &HashSet<u32>, el: Element) -> bool {
        if let Element::Node(r) = el {
            if linear_bek::collapse_node(g, merges, r) {
                return true;
            }
        }
        match Self::dotted_of(g, el).and_then(|e| e.ends()) {
            Some((u, d)) => {
                linear_bek::expand_edge(g, u, d);
                true
            }
            None => false,
        }
    }

    /// 折叠全部线性分支（线性化模式下为折叠全部合并）。返回是否支持。
    pub fn collapse_all(&mut self) -> bool {
        if let Kind::Collapsed(g) = &mut self.kind {
            g.reset();
        }
        let folds: Vec<(u32, u32, BTreeSet<u32>)> = match &self.kind {
            Kind::Collapsed(g) => {
                let inner = &g.inner;
                let frags = self.fragments(inner);
                let mut hidden = BitSet::new(inner.len());
                let mut out = vec![];
                for i in 0..inner.len() as u32 {
                    if hidden.get(i) || !g.is_matched(i) {
                        continue;
                    }
                    if let Some((u, d)) = frags.down_from(i).filter(|(u, _)| g.is_matched(*u)) {
                        let mid = middle_nodes(inner, u, d, true);
                        mid.iter().for_each(|m| hidden.set(*m, true));
                        out.push((u, d, mid));
                    }
                }
                out
            }
            _ => vec![],
        };
        match &mut self.kind {
            Kind::Collapsed(g) => {
                folds.iter().for_each(|(u, d, _)| g.dotted.add(*u, *d, EdgeKind::Dotted));
                g.update_visibility(|v| folds.iter().flat_map(|f| &f.2).for_each(|r| v.set(*r, false)));
            }
            Kind::Filtered(_) => return false,
            Kind::Linear(g, _) => {
                linear_bek::collapse_all(g);
            }
            Kind::LinearBranch(g, _) => {
                linear_bek::collapse_all(&mut g.inner);
            }
        }
        true
    }

    pub fn expand_all(&mut self) -> bool {
        match &mut self.kind {
            Kind::Collapsed(g) => g.reset(),
            Kind::Filtered(_) => return false,
            Kind::Linear(g, _) => linear_bek::expand_all(g),
            Kind::LinearBranch(g, _) => linear_bek::expand_all(&mut g.inner),
        }
        true
    }

    /// 元素是否属于 `rows` 构成的片段：边要求两端都在其中，指向未加载提交的边不算。
    pub fn in_rows(el: &Element, rows: &BTreeSet<u32>) -> bool {
        match el {
            Element::Node(r) => rows.contains(r),
            Element::Edge(e) => e.ends().is_some_and(|(u, d)| rows.contains(&u) && rows.contains(&d)),
        }
    }
}

struct Fold {
    show: bool,
    up: u32,
    down: u32,
    middle: BTreeSet<u32>,
    /// 需要移除的虚线（delegate 行）。
    dotted: Vec<(u32, u32)>,
}
