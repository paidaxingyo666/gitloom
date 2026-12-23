//! 把图的若干行转换为可绘制元素。
use super::{Edge, EdgeKind, Element, LinearGraph};
use std::collections::{HashMap, HashSet};

/// 长边截断参数。
#[derive(Clone, Copy)]
pub struct PrintConfig {
    pub long_edge: u32,
    pub visible_part: u32,
    pub arrow_edge: u32,
}

impl PrintConfig {
    pub fn new(show_long_edges: bool) -> Self {
        if show_long_edges {
            Self { long_edge: 1000, visible_part: 250, arrow_edge: 30 }
        } else {
            Self { long_edge: 30, visible_part: 1, arrow_edge: u32::MAX }
        }
    }
}

/// 向上、向下扫描活跃边的范围；大于任何配置的可见部分即可保证结果完整。
const WALK_SIZE: u32 = 1000;
const SAMPLE_SIZE: usize = 20000;
const K: f64 = 0.1;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ElementKind {
    Node,
    Edge { other_pos: u32, up: bool, arrow: bool, terminal: bool },
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PrintElement {
    pub pos: u32,
    pub kind: ElementKind,
    pub element: Element,
}

pub struct Printer<'a, G, L> {
    pub graph: &'a G,
    /// 行 → layoutIndex（测试可注入任意值）。
    pub layout: L,
    pub cfg: PrintConfig,
}

impl<G: LinearGraph, L: Fn(u32) -> i64> Printer<'_, G, L> {
    fn visible(&self, (u, d): (u32, u32), r: u32) -> bool {
        d - u < self.cfg.long_edge || (r - u).min(d - r) <= self.cfg.visible_part
    }

    /// `Some(true)` 表示向上的箭头。
    fn arrow(&self, e: &Edge, r: u32) -> Option<bool> {
        if let Some((u, d)) = e.ends() {
            let (du, dd) = (r.wrapping_sub(u), d.wrapping_sub(r));
            for (min, part) in [(self.cfg.long_edge, self.cfg.visible_part), (self.cfg.arrow_edge, 1)] {
                if d - u >= min {
                    if du == part {
                        return Some(false);
                    }
                    if dd == part {
                        return Some(true);
                    }
                }
            }
            return None;
        }
        match e.kind {
            EdgeKind::DottedArrowUp => (e.down == Some(r + 1)).then_some(true),
            _ => (e.up.map(|u| u + 1) == Some(r)).then_some(false),
        }
    }

    /// 边相对节点的位置；负数表示边在左。
    fn edge_vs_node(&self, e: &Edge, v: u32) -> i64 {
        let li = &self.layout;
        match e.ends() {
            None => li(e.any_end()) - li(v),
            Some((u, d)) => {
                let diff = li(u).max(li(d)) - li(v);
                if diff != 0 { diff } else { u as i64 - v as i64 }
            }
        }
    }

    fn compare(&self, a: &Element, b: &Element) -> i64 {
        match (a, b) {
            (Element::Node(_), Element::Node(_)) => 0,
            (Element::Edge(a), Element::Node(b)) => self.edge_vs_node(a, *b),
            (Element::Node(a), Element::Edge(b)) => -self.edge_vs_node(b, *a),
            (Element::Edge(a), Element::Edge(b)) => {
                let Some((au, ad)) = a.ends() else { return -self.edge_vs_node(b, a.any_end()) };
                let Some((bu, bd)) = b.ends() else { return self.edge_vs_node(a, b.any_end()) };
                if au == bu {
                    if ad < bd { -self.edge_vs_node(b, ad) } else { self.edge_vs_node(a, bd) }
                } else if au < bu {
                    self.edge_vs_node(a, bu)
                } else {
                    -self.edge_vs_node(b, au)
                }
            }
        }
    }

    /// 稳定的二分插入排序。比较器不保证全序，标准库排序遇到这种情况可能 panic。
    fn sort(&self, v: &mut [Element]) {
        for i in 1..v.len() {
            let x = v[i];
            let k = v[..i].partition_point(|y| self.compare(y, &x) <= 0);
            v.copy_within(k..i, k + 1);
            v[k] = x;
        }
    }

    /// 行 `from..to` 中每行穿过的可见普通边，按 (up, down, kind) 排列以保证结果确定。
    fn edges_in_rows(&self, from: u32, to: u32) -> Vec<Vec<Edge>> {
        let g = self.graph;
        let mut out = vec![vec![]; (to - from) as usize];
        let mut keep = |r: u32, set: &HashSet<Edge>| {
            if r >= from && r < to {
                out[(r - from) as usize].extend(set.iter().filter(|e| self.visible(e.ends().unwrap(), r)));
            }
        };
        let start = from.saturating_sub(WALK_SIZE);
        let mut active = HashSet::new();
        for r in start..to {
            let edges = g.edges(r);
            for e in &edges {
                if e.ends().is_some_and(|(_, d)| d == r) {
                    active.remove(e);
                }
            }
            keep(r, &active);
            active.extend(edges.into_iter().filter(|e| e.ends().is_some_and(|(u, _)| u == r)));
        }
        if start > 0 {
            // 上端在扫描窗口之外的边只可能从下方看到。
            active.clear();
            for r in (from..(to + WALK_SIZE).min(g.len() as u32)).rev() {
                keep(r, &active);
                active.extend(g.edges(r).into_iter().filter(|e| e.ends().is_some_and(|(u, d)| d == r && u < start)));
            }
        }
        out.iter_mut().for_each(|v| v.sort_unstable());
        out
    }

    /// 行 `from..to` 的可见元素，下标即列位置。
    fn elements(&self, from: u32, to: u32) -> Vec<Vec<Element>> {
        let g = self.graph;
        let n = g.len() as u32;
        let edges = self.edges_in_rows(from, to);
        edges
            .into_iter()
            .zip(from..to)
            .map(|(edges, r)| {
                let mut v = vec![Element::Node(r)];
                v.extend(edges.into_iter().map(Element::Edge));
                if r > 0 {
                    g.adjacent(r - 1, &mut |e| {
                        if !e.kind.is_normal() && e.up == Some(r - 1) {
                            v.push(Element::Edge(e));
                        }
                    });
                }
                if r + 1 < n {
                    g.adjacent(r + 1, &mut |e| {
                        if !e.kind.is_normal() && e.down == Some(r + 1) {
                            v.push(Element::Edge(e));
                        }
                    });
                }
                self.sort(&mut v);
                v
            })
            .collect()
    }

    /// 生成行 `from..to` 的绘制元素；节点排在最后，盖在线上。
    pub fn rows(&self, from: u32, to: u32) -> Vec<Vec<PrintElement>> {
        let n = self.graph.len() as u32;
        let to = to.min(n);
        if from >= to {
            return vec![];
        }
        let lo = from.saturating_sub(1);
        let elements = self.elements(lo, (to + 1).min(n));
        let positions: Vec<HashMap<Element, u32>> =
            elements.iter().map(|v| v.iter().enumerate().map(|(i, e)| (*e, i as u32)).collect()).collect();
        let end_pos = |r: Option<u32>, e: &Edge, end: Option<u32>| -> Option<u32> {
            let m = positions.get((r?.checked_sub(lo)?) as usize)?;
            m.get(&Element::Edge(*e)).or_else(|| m.get(&Element::Node(end?))).copied()
        };
        (from..to)
            .map(|r| {
                let mut out = vec![];
                let mut node = None;
                let mut push_edge = |pos: u32, e: Edge, terminal: bool| {
                    let arrow = self.arrow(&e, r);
                    for up in [false, true] {
                        let other = if up { end_pos(r.checked_sub(1), &e, e.up) } else { end_pos(Some(r + 1), &e, e.down) };
                        let has_arrow = arrow == Some(up);
                        let kind = match other {
                            Some(other_pos) => ElementKind::Edge { other_pos, up, arrow: has_arrow, terminal: false },
                            None if terminal && has_arrow => ElementKind::Edge { other_pos: pos, up, arrow: true, terminal: true },
                            None => continue,
                        };
                        out.push(PrintElement { pos, kind, element: Element::Edge(e) });
                    }
                };
                for (pos, x) in elements[(r - lo) as usize].iter().enumerate() {
                    match x {
                        Element::Node(_) => {
                            node = Some(PrintElement { pos: pos as u32, kind: ElementKind::Node, element: *x });
                            self.graph.adjacent(r, &mut |e| push_edge(pos as u32, e, false));
                        }
                        Element::Edge(e) => push_edge(pos as u32, *e, true),
                    }
                }
                out.extend(node);
                out
            })
            .collect()
    }

    /// 图列的建议宽度：前若干行宽度的加权均值加标准差。
    pub fn recommended_width(&self) -> u32 {
        let total = self.graph.len();
        if total <= 1 {
            return total as u32;
        }
        let n = total.min(SAMPLE_SIZE);
        // 用差分数组代替逐行维护活跃边集合：长边只在两端可见。
        let mut diff = vec![0i32; n + 1];
        let mut arrows = vec![(0i32, 0i32); n];
        let mut add = |a: u32, b: u32| {
            let (a, b) = ((a as usize).min(n), (b as usize).min(n));
            diff[a] += 1;
            diff[b] -= 1;
        };
        for i in 0..n as u32 {
            self.graph.adjacent(i, &mut |e| match e.ends() {
                Some((u, d)) if u == i => {
                    let part = self.cfg.visible_part;
                    if d - u < self.cfg.long_edge || d - u <= part * 2 + 1 {
                        add(u, d);
                    } else {
                        add(u, u + part + 1);
                        add(d - part, d);
                    }
                }
                Some(_) => {}
                None if e.kind == EdgeKind::DottedArrowUp => arrows[i as usize].0 += 1,
                None => arrows[i as usize].1 += 1,
            });
        }
        let (mut sum, mut squares, mut prev, mut now) = (0.0, 0.0, 0, 0);
        for i in 0..n {
            now += diff[i];
            let width = (prev + arrows[i].0).max(now + arrows[i].1) as f64;
            let weight = 2.0 / (n as f64 * (K + 1.0)) * (1.0 + (K - 1.0) * i as f64 / (n as f64 - 1.0));
            sum += width * weight;
            squares += width * width * weight;
            prev = now;
        }
        (sum + (squares - sum * sum).max(0.0).sqrt()).round() as u32
    }
}
