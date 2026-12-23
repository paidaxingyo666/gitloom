//! BEK 排序：合并提交下方紧跟被并入的提交，然后才是主线。只改行序，不改布局与颜色。
use super::{BitSet, LinearGraph, PermGraph};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

const MAX_BLOCK_SIZE: usize = 20;
const MAX_DELTA_TIME: i64 = 3 * 24 * 3600 * 1000;
const SMALL_DELTA_TIME: i64 = 4 * 3600 * 1000;

/// 行号 ↔ nodeId 的双向表。
pub struct SortMap {
    pub to_id: Vec<u32>,
    pub to_row: Vec<u32>,
}

impl SortMap {
    fn new(to_id: Vec<u32>) -> Self {
        let mut to_row = vec![0; to_id.len()];
        for (r, id) in to_id.iter().enumerate() {
            to_row[*id as usize] = r as u32;
        }
        Self { to_id, to_row }
    }

    /// `time` 返回提交时间（毫秒）。
    pub fn bek(g: &PermGraph, time: impl Fn(u32) -> i64) -> Self {
        let (branches, restrictions) = create_branches(g);
        let order = Merger { g, time, branches, restrictions }.run();
        Self::new(order.unwrap_or_else(|| (0..g.len() as u32).collect()))
    }
}

/// “up 必须先于 down 输出”的限制；反向拼接时，down 未插入则 up 不能插入。
#[derive(Default)]
struct Restrictions {
    up2down: HashMap<u32, Vec<u32>>,
    down2up: HashMap<u32, Vec<u32>>,
}

impl Restrictions {
    fn add(&mut self, up: u32, down: u32) {
        let v = self.up2down.entry(up).or_default();
        if !v.contains(&down) {
            v.push(down);
            self.down2up.entry(down).or_default().push(up);
        }
    }
    fn has(&self, up: u32) -> bool {
        self.up2down.contains_key(&up)
    }
    /// 移除所有以 `down` 为下端的限制，返回因此完全解除的节点。
    fn remove(&mut self, down: u32, freed: &mut Vec<u32>) {
        for up in self.down2up.remove(&down).unwrap_or_default() {
            if let Some(v) = self.up2down.get_mut(&up) {
                v.retain(|d| *d != down);
                if v.is_empty() {
                    self.up2down.remove(&up);
                    freed.push(up);
                }
            }
        }
    }
}

struct Branch {
    nodes: Vec<u32>,
    /// 尚未插入的前缀长度。
    size: usize,
    /// 准备好插入的段起点，段为 `[part, size)`。
    part: Option<usize>,
}

fn create_branches(g: &PermGraph) -> (Vec<Branch>, Restrictions) {
    let mut done = BitSet::new(g.len());
    let mut res = Restrictions::default();
    let mut out = vec![];
    for &h in g.important_heads() {
        if !done.insert(h) {
            continue;
        }
        let mut nodes = vec![h];
        let start = g.layout(h);
        let mut stack = vec![h];
        'walk: while let Some(&c) = stack.last() {
            // 倒序：先走并入的分支。
            for &d in g.parents(c).iter().rev().filter(|p| **p >= 0) {
                let d = d as u32;
                if done.get(d) {
                    if g.layout(d) < start {
                        res.add(c, d);
                    }
                } else if g.layout(c) <= g.layout(d) && !g.children(d).iter().any(|u| !done.get(*u) && g.layout(*u) <= g.layout(d)) {
                    done.insert(d);
                    nodes.push(d);
                    stack.push(d);
                    continue 'walk;
                }
            }
            stack.pop();
        }
        out.push(Branch { size: nodes.len(), nodes, part: None });
    }
    (out, res)
}

struct Merger<'a, F> {
    g: &'a PermGraph,
    time: F,
    branches: Vec<Branch>,
    restrictions: Restrictions,
}

impl<F: Fn(u32) -> i64> Merger<'_, F> {
    /// 成功准备出一段时返回其首节点时间；仍被别的分支压着时返回 None。
    fn prepare(&mut self, i: usize) -> Option<i64> {
        let b = &self.branches[i];
        if self.restrictions.has(b.nodes[b.size - 1]) {
            return None;
        }
        let mut k = b.size - 1;
        while k > 0 {
            let (u, d) = (b.nodes[k - 1], b.nodes[k]);
            if self.restrictions.has(u) {
                break;
            }
            let downs = self.g.parents(u);
            let connected = downs.contains(&(d as i32));
            // 合并提交总与其内容相连。
            if !(connected && downs.iter().filter(|p| **p >= 0).count() > 1) {
                if !connected {
                    break;
                }
                let dt = ((self.time)(u) - (self.time)(d)).abs();
                if dt > MAX_DELTA_TIME || (k + MAX_BLOCK_SIZE < b.size && dt > SMALL_DELTA_TIME) {
                    break;
                }
            }
            k -= 1;
        }
        let t = (self.time)(b.nodes[k]);
        self.branches[i].part = Some(k);
        Some(t)
    }

    /// 从旧到新倒着拼接。源码每步扫描全部分支；这里用堆与“解除限制”通知得到同样的次序。
    fn run(mut self) -> Option<Vec<u32>> {
        let n = self.g.len();
        let mut heap = BinaryHeap::new();
        // 被压住的分支，键为其当前末尾节点。
        let mut blocked: HashMap<u32, usize> = HashMap::new();
        for i in 0..self.branches.len() {
            match self.prepare(i) {
                Some(t) => heap.push(Reverse((t, i))),
                None => {
                    blocked.insert(*self.branches[i].nodes.last().unwrap(), i);
                }
            }
        }
        let mut inverse = Vec::with_capacity(n);
        let mut freed = vec![];
        while let Some(Reverse((_, i))) = heap.pop() {
            let b = &mut self.branches[i];
            let from = b.part.take()?;
            let to = std::mem::replace(&mut b.size, from);
            for k in (from..to).rev() {
                inverse.push(b.nodes[k]);
                self.restrictions.remove(b.nodes[k], &mut freed);
            }
            let mut retry: Vec<usize> = freed.drain(..).filter_map(|u| blocked.remove(&u)).collect();
            if from > 0 {
                retry.push(i);
            }
            for j in retry {
                match self.prepare(j) {
                    Some(t) => heap.push(Reverse((t, j))),
                    None => {
                        let b = &self.branches[j];
                        blocked.insert(b.nodes[b.size - 1], j);
                    }
                }
            }
        }
        inverse.reverse();
        (inverse.len() == n).then_some(inverse)
    }
}
