//! 用例与期望值取自 IDEA 的 vcs-log/graph 测试（testdata 目录原样复制，dsl.txt 由其 Kotlin 用例转换）。
use super::collapsed::{CollapsedGraph, WrappedGraph};
use super::fragments::middle_nodes;
use super::print::{PrintConfig, Printer};
use super::*;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

macro_rules! data {
    ($n:literal) => {
        (include_str!(concat!("testdata/", $n, "_in.txt")), include_str!(concat!("testdata/", $n, "_out.txt")))
    };
}

fn lines(s: &str) -> Vec<&str> {
    s.lines().filter(|l| !l.is_empty()).collect()
}

/// 解析 `hash|-p1 p2`；未加载父按出现顺序分配 -2, -3…
fn parse(input: &str) -> (Vec<&str>, Vec<u32>, Vec<i32>) {
    let rows: Vec<(&str, Vec<&str>)> = lines(input).into_iter().map(|l| l.split_once("|-").map(|(a, b)| (a, b.split_whitespace().collect())).unwrap()).collect();
    let index: HashMap<&str, i32> = rows.iter().enumerate().map(|(i, r)| (r.0, i as i32)).collect();
    let mut missing: HashMap<&str, i32> = HashMap::new();
    let (mut off, mut ps) = (vec![0], vec![]);
    for (_, parents) in &rows {
        for p in parents {
            let next = -2 - missing.len() as i32;
            ps.push(index.get(p).copied().unwrap_or_else(|| *missing.entry(p).or_insert(next)));
        }
        off.push(ps.len() as u32);
    }
    (rows.iter().map(|r| r.0).collect(), off, ps)
}

fn build(input: &str) -> PermGraph {
    let (hashes, off, ps) = parse(input);
    PermGraph::build(off, ps, [], |a, b| hashes[*a as usize].cmp(hashes[*b as usize]))
}

#[test]
fn graph_builder() {
    for (i, o) in [
        data!("graphBuilder/duplicateParents"),
        data!("graphBuilder/manyDownNodes"),
        data!("graphBuilder/manyNodes"),
        data!("graphBuilder/manyUpNodes"),
        data!("graphBuilder/notFullGraph"),
        data!("graphBuilder/oneNodeNotFullGraph"),
        data!("graphBuilder/oneNode"),
        data!("graphBuilder/parentsOrder"),
        data!("graphBuilder/simple"),
    ] {
        let g = build(i);
        // 未加载节点的编号由各测试自定，只比较结构。
        let norm = |s: &str| if s.ends_with("_N") { format!("{}:N", s.rsplit_once(':').unwrap().0) } else { s.to_string() };
        let expected: Vec<Vec<String>> = lines(o).iter().map(|l| l.split_once("|-").unwrap().1.split_whitespace().map(norm).collect()).collect();
        let actual: Vec<Vec<String>> = (0..g.len() as u32).map(|r| g.edges(r).iter().map(|e| norm(&edge_str(e))).collect()).collect();
        assert_eq!(actual, expected);
    }
}

fn opt(v: Option<impl ToString>) -> String {
    v.map_or("n".into(), |v| v.to_string())
}
fn edge_str(e: &Edge) -> String {
    let t = match e.kind {
        EdgeKind::Usual => 'U',
        EdgeKind::Dotted => 'D',
        EdgeKind::NotLoaded => 'N',
        EdgeKind::DottedArrowUp => 'P',
        EdgeKind::DottedArrowDown => 'O',
    };
    format!("{}:{}:{}_{t}", opt(e.up), opt(e.down), opt(e.target))
}

#[test]
fn layout_builder() {
    for (i, o) in [
        data!("layoutBuilder/headsOrder"),
        data!("layoutBuilder/manyNodes"),
        data!("layoutBuilder/notFullGraph"),
        data!("layoutBuilder/oneNodeNotFullGraph"),
        data!("layoutBuilder/oneNode"),
    ] {
        let g = build(i);
        let actual: Vec<String> = (0..g.len() as u32).map(|r| format!("{}|-{}", g.layout(r), g.head_of(r))).collect();
        assert_eq!(actual, lines(o));
    }
}

#[test]
fn layout_heads_order() {
    let heads = |g: &str, branches: [u32; 2], order: &[u32]| {
        let t = TestGraph::dsl(g);
        let (off, ps) = t.parents();
        let at = |x: &u32| order.iter().position(|o| o == x).map_or(-1, |p| p as i32);
        let p = PermGraph::build(off, ps, branches, |a, b| at(a).cmp(&at(b)));
        (0..p.len() as u32).map(|i| p.head_of(i)).collect::<Vec<_>>()
    };
    let g = "0(1) 1(2) 2(3) 3()";
    assert_eq!(heads(g, [0, 2], &[0, 2]), [0, 0, 0, 0]);
    assert_eq!(heads(g, [0, 2], &[2, 0]), [0, 0, 2, 2]);
    let g = "0(2) 1(3) 2(3) 3(4) 4()";
    for (order, expected) in [
        ([0, 1, 2], [0, 1, 0, 0, 0]),
        ([0, 2, 1], [0, 1, 0, 0, 0]),
        ([1, 0, 2], [0, 1, 0, 1, 1]),
        ([1, 2, 0], [0, 1, 2, 1, 1]),
        ([2, 0, 1], [0, 1, 2, 2, 2]),
        ([2, 1, 0], [0, 1, 2, 2, 2]),
    ] {
        assert_eq!(heads(g, [0, 2], &order), expected);
    }
}

#[test]
fn containing_branches() {
    for (i, o) in [
        data!("containingBranches/manyNodes"),
        data!("containingBranches/notFullGraph"),
        data!("containingBranches/oneNodeNotFullGraph"),
        data!("containingBranches/oneNode"),
        data!("containingBranches/simple"),
    ] {
        let i = i.replace("\r\n", "\n");
        let (graph, branches) = i.split_once("\nBRANCH NODES:\n").unwrap();
        let g = build(graph);
        let branches: BTreeSet<u32> = branches.split_whitespace().map(|s| s.parse().unwrap()).collect();
        let actual: Vec<String> = (0..g.len() as u32)
            .map(|r| {
                let mut found = BTreeSet::new();
                g.walk_up(r, |n| {
                    if branches.contains(&n) {
                        found.insert(n);
                    }
                });
                if found.is_empty() { "none".into() } else { join(found) }
            })
            .collect();
        assert_eq!(actual, lines(o));
    }
}

fn join(v: impl IntoIterator<Item = u32>) -> String {
    v.into_iter().map(|x| x.to_string()).collect::<Vec<_>>().join(" ")
}

/// 可含任意类型边的测试图。
struct TestGraph {
    ids: Vec<u32>,
    hidden: Vec<bool>,
    /// 每行的下行边与特殊边，端点为行号。
    down: Vec<Vec<Edge>>,
}

impl TestGraph {
    /// 形如 `0(1,2.dot) 1.UNM(2) 2()`。
    fn dsl(s: &str) -> Self {
        let nodes: Vec<(u32, bool, Vec<&str>)> = s
            .split_whitespace()
            .map(|t| {
                let (id, rest) = t.split_once('(').unwrap();
                let (id, hidden) = id.strip_suffix(".UNM").map_or((id, false), |i| (i, true));
                (id.parse().unwrap(), hidden, rest.trim_end_matches(')').split(',').filter(|x| !x.is_empty()).collect())
            })
            .collect();
        let ids: Vec<u32> = nodes.iter().map(|n| n.0).collect();
        let row = |id: &str| ids.iter().position(|i| *i == id.parse::<u32>().unwrap()).unwrap() as u32;
        let down = nodes
            .iter()
            .enumerate()
            .map(|(r, n)| {
                n.2.iter()
                    .map(|e| match e.strip_suffix(".dot") {
                        Some(e) => Edge::normal(r as u32, row(e), EdgeKind::Dotted),
                        None => Edge::normal(r as u32, row(e), EdgeKind::Usual),
                    })
                    .collect()
            })
            .collect();
        Self { hidden: nodes.iter().map(|n| n.1).collect(), down, ids }
    }

    /// 形如 `0_U|-1_U 12_N`。
    fn text(s: &str) -> Self {
        let rows = lines(s);
        let down: Vec<Vec<Edge>> = rows
            .iter()
            .enumerate()
            .map(|(r, l)| {
                l.split_once("|-")
                    .unwrap()
                    .1
                    .split_whitespace()
                    .map(|e| {
                        let (id, t) = e.split_once('_').unwrap();
                        let id: i32 = id.parse().unwrap();
                        let r = r as u32;
                        match t {
                            "U" => Edge::normal(r, id as u32, EdgeKind::Usual),
                            "D" => Edge::normal(r, id as u32, EdgeKind::Dotted),
                            "N" => Edge::special(r, id, EdgeKind::NotLoaded),
                            "P" => Edge::special(r, id, EdgeKind::DottedArrowUp),
                            _ => Edge::special(r, id, EdgeKind::DottedArrowDown),
                        }
                    })
                    .collect()
            })
            .collect();
        Self { ids: (0..rows.len() as u32).collect(), hidden: vec![false; rows.len()], down }
    }

    fn parents(&self) -> (Vec<u32>, Vec<i32>) {
        let (mut off, mut ps) = (vec![0], vec![]);
        for d in &self.down {
            ps.extend(d.iter().filter_map(|e| e.ends()).map(|e| e.1 as i32));
            off.push(ps.len() as u32);
        }
        (off, ps)
    }
    fn perm(&self) -> Arc<PermGraph> {
        let (off, ps) = self.parents();
        Arc::new(PermGraph::build(off, ps, [], |a, b| a.cmp(b)))
    }
    fn show(&self) -> String {
        show(self, |r| self.ids[r as usize], false)
    }
}

impl LinearGraph for TestGraph {
    fn len(&self) -> usize {
        self.ids.len()
    }
    fn node_id(&self, row: u32) -> u32 {
        row
    }
    fn row_of(&self, id: u32) -> Option<u32> {
        Some(id)
    }
    fn adjacent(&self, row: u32, f: &mut dyn FnMut(Edge)) {
        self.down[..row as usize].iter().flatten().filter(|e| e.ends().is_some_and(|x| x.1 == row)).for_each(|e| f(*e));
        self.down[row as usize].iter().for_each(|e| f(*e));
    }
}

/// 输出与 `TestGraph::dsl` 相同的写法。`sorted` 与否决定父的次序是否参与比较。
fn show(g: &impl LinearGraph, id: impl Fn(u32) -> u32, keep_order: bool) -> String {
    (0..g.len() as u32)
        .map(|r| {
            let mut v: Vec<(u32, String)> = g
                .edges(r)
                .iter()
                .filter_map(|e| e.ends().filter(|x| x.0 == r).map(|x| (id(x.1), if e.kind == EdgeKind::Dotted { ".dot" } else { "" })))
                .map(|(i, s)| (i, format!("{i}{s}")))
                .collect();
            if !keep_order {
                v.sort();
            }
            format!("{}({})", id(r), v.into_iter().map(|x| x.1).collect::<Vec<_>>().join(","))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[test]
fn dsl_cases() {
    let nums = |s: &str| s.split_whitespace().map(|x| x.parse().unwrap()).collect::<Vec<u32>>();
    let mut count = 0;
    for l in lines(include_str!("testdata/dsl.txt")) {
        let [kind, name, input, arg, expected] = l.split('|').collect::<Vec<_>>()[..] else { panic!("{l}") };
        count += 1;
        let src = TestGraph::dsl(input);
        let perm = src.perm();
        let actual = match kind {
            "bek" => {
                let s = Arc::new(SortMap::bek(&perm, |_| 0));
                let g = WrappedGraph::new(perm, Some(s));
                show(&g, |r| g.node_id(r), false)
            }
            "linear" | "expand" => {
                let mut g = WrappedGraph::new(perm, None);
                linear_bek::collapse_all(&mut g);
                if kind == "expand" {
                    let a = nums(arg);
                    linear_bek::expand_edge(&mut g, a[0], a[1]);
                }
                show(&g, |r| r, false)
            }
            "dotted" | "inplace" => {
                let mut vis = BitSet::new(perm.len());
                src.hidden.iter().enumerate().filter(|h| !h.1).for_each(|h| vis.set(h.0 as u32, true));
                let mut g = CollapsedGraph::new(WrappedGraph::new(perm, None), &vis);
                g.add_filter_edges();
                if kind == "inplace" {
                    let rows: Vec<u32> = (0..g.len() as u32).filter(|r| nums(arg).contains(&src.ids[g.node_id(*r) as usize])).collect();
                    g.hide_inplace(&rows);
                }
                show(&g, |r| src.ids[g.node_id(r) as usize], false)
            }
            "first" => {
                let (starts, matched) = arg.split_once(';').unwrap();
                let matched = (!matched.is_empty()).then(|| {
                    let mut m = BitSet::new(perm.len());
                    nums(matched).iter().for_each(|i| m.set(*i, true));
                    m
                });
                let g = CollapsedGraph::first_parent(perm, nums(starts), matched.as_ref());
                show(&g, |r| g.node_id(r), false)
            }
            k => panic!("{k}"),
        };
        assert_eq!(actual, TestGraph::dsl(expected).show(), "{kind} {name}");
    }
    assert_eq!(count, 43);
}

#[test]
fn linear_bek_repeated_collapse() {
    let mut g = WrappedGraph::new(TestGraph::dsl("0(4,1) 1(2) 2(6,3) 3(9) 4(6,5) 5(8) 6(8) 7(8) 8(9) 9()").perm(), None);
    linear_bek::collapse_all(&mut g);
    linear_bek::expand_edge(&mut g, 5, 6);
    linear_bek::collapse_one(&mut g, 4);
    linear_bek::expand_edge(&mut g, 3, 4);
    assert_eq!(show(&g, |r| r, false), TestGraph::dsl("0(4,1) 1(2) 2(6,3) 3(9) 4(5) 5(6.dot) 6(8) 7(8) 8(9) 9()").show());
    // 展开后折叠时隐藏的虚线应一并恢复。
    let src = "0(3,1) 1(3,2) 2(4) 3(4) 4()";
    let mut g = WrappedGraph::new(TestGraph::dsl(src).perm(), None);
    linear_bek::collapse_all(&mut g);
    linear_bek::expand_edge(&mut g, 2, 3);
    assert_eq!(show(&g, |r| r, false), TestGraph::dsl(src).show());
}

#[test]
fn middle() {
    let m = |g: &str, u, d| join(middle_nodes(&TestGraph::dsl(g), u, d, false));
    let down = "0(1,2) 1(3,4) 2(4,5) 3() 4() 5()";
    let up = "0(3) 1(3,4) 2(4) 3(5) 4(5) 5()";
    let difficult = "0(1,2) 1(3,4) 2(6) 3(5) 4(6) 5(7,8) 6(7,8) 7() 8()";
    assert_eq!(m("0(1,2) 1(2) 2()", 0, 2), "0 1 2");
    assert_eq!(m("0(2) 1(2) 2()", 0, 1), "");
    assert_eq!(m(down, 0, 4), "0 1 2 4");
    assert_eq!(m(up, 1, 5), "1 3 4 5");
    assert_eq!(m(difficult, 1, 7), "1 3 4 5 6 7");
    assert_eq!(m(difficult, 0, 5), "0 1 3 5");
    assert_eq!(m(difficult, 1, 8), "1 3 4 5 6 8");
}

#[test]
fn print_elements() {
    let base = PrintConfig { long_edge: 7, visible_part: 2, arrow_edge: 10 };
    for ((i, o), cfg) in [
        (data!("elementGenerator/oneNode"), base),
        (data!("elementGenerator/manyNodes"), base),
        (data!("elementGenerator/longEdges"), base),
        (data!("elementGenerator/specialElements"), base),
        (data!("elementGenerator/oneUpOneDown1"), PrintConfig { visible_part: 1, ..base }),
        (data!("elementGenerator/oneUpOneDown2"), PrintConfig { long_edge: 10, visible_part: 1, ..base }),
    ] {
        let g = TestGraph::text(i);
        let types: Vec<char> = lines(i).iter().map(|l| l.split_once("|-").unwrap().0.chars().last().unwrap()).collect();
        // 布局遍历包含虚线边，与源测试一致。
        let perm = g.perm();
        let p = Printer { graph: &g, layout: |r| perm.layout(r) as i64, cfg };
        let show = |r: u32, e: &PrintElement| {
            let key;
            let text = match (e.kind, e.element) {
                (ElementKind::Edge { other_pos, up, arrow, .. }, Element::Edge(edge)) => {
                    key = 1024 * e.pos + if up { 64 } else { 128 } + other_pos;
                    let color = edge.ends().map_or(edge.any_end(), |(u, d)| u + d);
                    let style = if matches!(edge.kind, EdgeKind::Usual | EdgeKind::NotLoaded) { "SOLID" } else { "DASHED" };
                    let dir = if up { "UP" } else { "DOWN" };
                    let arrow = if arrow { "_ARROW" } else { "" };
                    format!("Edge:{dir}{arrow}:{style}|-{r}:{}:{other_pos}|-{color}:Unselect({})", e.pos, edge_str(&edge))
                }
                _ => {
                    key = 1024 * e.pos;
                    format!("Node|-{r}:{}|-{r}:Unselect({r}_{})", e.pos, types[r as usize])
                }
            };
            (key, text)
        };
        let n = g.len() as u32;
        let all = p.rows(0, n);
        let actual: Vec<String> = all
            .iter()
            .zip(0..)
            .flat_map(|(v, r)| {
                let mut v: Vec<_> = v.iter().map(|e| show(r, e)).collect();
                v.sort_by_key(|x| x.0);
                v.into_iter().map(|x| x.1)
            })
            .collect();
        assert_eq!(actual, lines(o).iter().map(|l| l.trim()).collect::<Vec<_>>());
        // 分块读取必须与整体读取一致。
        for r in 0..n {
            assert_eq!(p.rows(r, r + 1)[0], all[r as usize]);
        }
    }
}

/// 伪随机图：分块绘制、排序合法性与折叠/展开的往返。
#[test]
fn random_graphs() {
    let mut seed = 7u64;
    let mut rnd = |n: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    for round in 0..10 {
        let n = if round == 0 { 2500u32 } else { 300 };
        let (mut off, mut ps) = (vec![0], vec![]);
        for i in 0..n {
            let count = [1, 1, 1, 1, 2, 2, 3, 0][rnd(8) as usize];
            for _ in 0..count {
                let span = if rnd(10) == 0 { n as u64 - 100 } else { 12 };
                let p = i + 1 + rnd(span) as u32;
                ps.push(if p < n { p as i32 } else { -2 - i as i32 });
            }
            off.push(ps.len() as u32);
        }
        let branches: Vec<u32> = (0..10).map(|_| rnd(n as u64) as u32).collect();
        let g = Arc::new(PermGraph::build(off, ps, branches.iter().copied(), |a, b| a.cmp(b)));
        let map = Arc::new(SortMap::bek(&g, |i| (n - i) as i64 * 3_600_000));
        for i in 0..n {
            for p in g.parents(i).iter().filter(|p| **p >= 0) {
                assert!(map.to_row[i as usize] < map.to_row[*p as usize]);
            }
        }
        let mut pinned = BitSet::new(n as usize);
        branches.iter().for_each(|b| pinned.set(*b, true));
        let pinned = Arc::new(pinned);
        for sort in [Sort::Normal, Sort::Bek(map.clone()), Sort::LinearBek(map.clone()), Sort::FirstParent] {
            for heads in [None, Some(vec![branches[0], branches[1]])] {
                let spec = GraphSpec { sort: sort.clone(), heads, matched: None, branch_nodes: pinned.clone(), show_long_edges: true };
                let mut v = VisibleGraph::new(g.clone(), spec);
                let len = v.len() as u32;
                let all = v.print(0, len);
                for from in (0..len).step_by(len as usize / 4 + 1) {
                    assert_eq!(v.print(from, from + 50), all[from as usize..(from + 50).min(len) as usize]);
                }
                assert!(v.recommended_width() < n);
                for row in all.iter().step_by(37) {
                    for e in row {
                        v.hover(e);
                    }
                }
                let before = v.len();
                if v.collapse_all() {
                    assert!(v.len() <= before);
                    v.expand_all();
                    assert_eq!(v.len(), before);
                    let e = v.print(20.min(len - 1), len)[0].clone();
                    for x in e {
                        if v.click(&x) == Err(true) {
                            break;
                        }
                    }
                    v.expand_all();
                    assert_eq!(v.len(), before);
                }
            }
        }
    }
}

#[test]
fn collapse_and_expand_linear_fragment() {
    // 0-1-2-3 一条直线，分支引用在 0 与 3。
    let src = TestGraph::dsl("0(1) 1(2) 2(3) 3(4) 4()");
    let mut pinned = BitSet::new(5);
    pinned.set(0, true);
    pinned.set(3, true);
    let spec = |matched| GraphSpec { sort: Sort::Normal, heads: None, matched, branch_nodes: Arc::new(pinned.clone()), show_long_edges: false };
    let mut g = VisibleGraph::new(src.perm(), spec(None));
    let node = |g: &VisibleGraph, r: u32| *g.print(r, r + 1)[0].last().unwrap();
    assert_eq!(g.hover(&node(&g, 1)), Hover::Rows(BTreeSet::from([0, 1, 2, 3])));
    assert_eq!(g.click(&node(&g, 1)), Err(true));
    assert_eq!((0..g.len() as u32).map(|r| g.node_id(r)).collect::<Vec<_>>(), [0, 3, 4]);
    // 点虚线端点展开。
    assert_eq!(g.hover(&node(&g, 0)), Hover::Rows(BTreeSet::from([0, 1])));
    assert_eq!(g.click(&node(&g, 0)), Err(true));
    assert_eq!(g.len(), 5);
    assert!(g.collapse_all());
    assert_eq!((0..g.len() as u32).map(|r| g.node_id(r)).collect::<Vec<_>>(), [0, 3, 4]);
    assert!(g.expand_all());
    assert_eq!(g.len(), 5);

    let mut m = BitSet::new(5);
    m.set(0, true);
    m.set(4, true);
    let mut g = VisibleGraph::new(src.perm(), spec(Some(&m)));
    assert_eq!(g.len(), 2);
    assert!(!g.can_collapse() && !g.collapse_all());
    assert_eq!(g.click(&node(&g, 0)), Err(false));
    assert_eq!(g.hover(&node(&g, 0)), Hover::None);
    assert_eq!(g.adjacent_rows(0, true), [1]);
}

#[test]
fn long_edges_become_arrows() {
    // 0 -> 1 -> … -> 59，另有一条 0 -> 59 的长边。
    let s: Vec<String> = (0..60).map(|i| if i == 0 { "0(1,59)".into() } else if i == 59 { "59()".into() } else { format!("{i}({})", i + 1) }).collect();
    let src = TestGraph::dsl(&s.join(" "));
    let spec = |long| GraphSpec { sort: Sort::Normal, heads: None, matched: None, branch_nodes: Arc::new(BitSet::new(60)), show_long_edges: long };
    let mut g = VisibleGraph::new(src.perm(), spec(false));
    let arrow = |v: &[PrintElement]| v.iter().find(|e| matches!(e.kind, ElementKind::Edge { arrow: true, .. })).copied();
    assert_eq!(arrow(&g.print(0, 1)[0]), None);
    let down = arrow(&g.print(1, 2)[0]).unwrap();
    assert!(matches!(down.kind, ElementKind::Edge { up: false, terminal: true, .. }));
    assert_eq!(g.click(&down), Ok(59));
    assert_eq!(g.hover(&down), Hover::Arrow(59));
    assert_eq!(g.click(&arrow(&g.print(58, 59)[0]).unwrap()), Ok(0));
    assert_eq!(g.print(30, 31)[0].iter().filter(|e| e.kind != ElementKind::Node).count(), 2);
    g.set_long_edges(true);
    assert_eq!(g.print(30, 31)[0].iter().filter(|e| e.kind != ElementKind::Node).count(), 4);
}
