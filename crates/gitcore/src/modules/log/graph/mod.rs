//! 提交图算法，移植自 IntelliJ IDEA 的 vcs-log/graph（Apache 2.0）。
//!
//! 三种编号必须分清：
//! - nodeId：永久图下标；未加载提交为负数，从 -2 递减；
//! - delegate 行号：排序后、过滤/折叠前的行号；
//! - 可见行号：用户看到的行号。
mod bek;
mod collapsed;
mod fragments;
mod linear_bek;
mod permanent;
mod print;
mod visible;
#[cfg(test)]
mod tests;

pub use bek::SortMap;
pub use permanent::{BitSet, PermGraph};
pub use print::{ElementKind, PrintElement};
pub use visible::{GraphSpec, Hover, Sort, VisibleGraph};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub enum EdgeKind {
    Usual,
    Dotted,
    /// 指向未加载的父提交。
    NotLoaded,
    DottedArrowUp,
    /// 目前没有选项会产生它，保留以便与 IDEA 的绘制用例对照。
    #[cfg_attr(not(test), allow(dead_code))]
    DottedArrowDown,
}

impl EdgeKind {
    pub fn is_normal(self) -> bool {
        matches!(self, EdgeKind::Usual | EdgeKind::Dotted)
    }
}

/// 图中的边，端点为所在图的行号。普通边两端都有；特殊边只有一端，另一端见 `target`。
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub struct Edge {
    pub up: Option<u32>,
    pub down: Option<u32>,
    pub target: Option<i32>,
    pub kind: EdgeKind,
}

impl Edge {
    pub fn normal(a: u32, b: u32, kind: EdgeKind) -> Self {
        Self { up: Some(a.min(b)), down: Some(a.max(b)), target: None, kind }
    }
    pub fn special(row: u32, target: i32, kind: EdgeKind) -> Self {
        let (up, down) = if kind == EdgeKind::DottedArrowUp { (None, Some(row)) } else { (Some(row), None) };
        Self { up, down, target: Some(target), kind }
    }
    /// 普通边的 (上端, 下端)。
    pub fn ends(&self) -> Option<(u32, u32)> {
        if self.kind.is_normal() { self.up.zip(self.down) } else { None }
    }
    pub fn any_end(&self) -> u32 {
        self.up.or(self.down).unwrap_or(0)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Element {
    Node(u32),
    Edge(Edge),
}

/// 按行号访问的图。`adjacent` 的回调顺序是语义的一部分：布局与箭头都依赖它。
pub trait LinearGraph {
    fn len(&self) -> usize;
    fn node_id(&self, row: u32) -> u32;
    fn row_of(&self, id: u32) -> Option<u32>;
    fn adjacent(&self, row: u32, f: &mut dyn FnMut(Edge));

    fn edges(&self, row: u32) -> Vec<Edge> {
        let mut v = vec![];
        self.adjacent(row, &mut |e| v.push(e));
        v
    }
    /// 普通上邻（子提交）行。
    fn ups(&self, row: u32) -> Vec<u32> {
        let mut v = vec![];
        self.adjacent(row, &mut |e| {
            if let Some((u, d)) = e.ends() {
                if d == row {
                    v.push(u);
                }
            }
        });
        v
    }
    /// 普通下邻（父提交）行。
    fn downs(&self, row: u32) -> Vec<u32> {
        let mut v = vec![];
        self.adjacent(row, &mut |e| {
            if let Some((u, d)) = e.ends() {
                if u == row {
                    v.push(d);
                }
            }
        });
        v
    }
}
