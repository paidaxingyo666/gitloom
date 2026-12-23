//! 线性片段查找：折叠、悬停共用。
use super::{Element, LinearGraph};
use std::collections::{BTreeSet, HashSet};

const SHORT_FRAGMENT_MAX_SIZE: usize = 10;
const MAX_SEARCH_SIZE: usize = 10;
/// 悬停时片段向上下延伸的上限。
pub const HOVER_BOUND: u32 = 500;

/// `pinned`：分支引用所在行，不能处于片段中间。
pub struct Fragments<'a, G, P> {
    pub graph: &'a G,
    pub pinned: P,
}

impl<G: LinearGraph, P: Fn(u32) -> bool> Fragments<'_, G, P> {
    fn next(&self, r: u32, down: bool) -> Vec<u32> {
        if down { self.graph.downs(r) } else { self.graph.ups(r) }
    }

    /// 从 start 出发、所有路径重新汇合到的单一节点。
    fn short(&self, start: u32, down: bool) -> Option<u32> {
        let mut black = vec![start];
        let mut gray: BTreeSet<u32> = self.next(start, down).into_iter().collect();
        while black.len() < SHORT_FRAGMENT_MAX_SIZE {
            let x = *gray.iter().find(|x| self.next(**x, !down).iter().all(|p| black.contains(p)))?;
            if gray.len() == 1 {
                return Some(x);
            }
            let next = self.next(x, down);
            if next.is_empty() || (self.pinned)(x) {
                return None;
            }
            black.push(x);
            gray.remove(&x);
            gray.extend(next);
        }
        None
    }

    fn relative(&self, el: Element) -> Option<(u32, u32)> {
        let (mut u, d) = match el {
            Element::Node(r) => (r, r),
            Element::Edge(e) => e.ends()?,
        };
        for _ in 0..MAX_SEARCH_SIZE {
            if let Some(x) = self.short(u, true).filter(|x| *x >= d) {
                return Some((u, x));
            }
            let [up] = self.graph.ups(u)[..] else { return None };
            u = up;
        }
        None
    }

    fn long(&self, (fu, fd): (u32, u32), bound: u32) -> Option<(u32, u32)> {
        let mut d = fd;
        while !(self.pinned)(d) {
            let Some(x) = self.short(d, true) else { break };
            d = x;
            if d - fd > bound {
                break;
            }
        }
        let mut u = fu;
        while !(self.pinned)(u) {
            let Some(x) = self.short(u, false) else { break };
            u = x;
            if fu - u > bound {
                break;
            }
        }
        if (u, d) != (fu, fd) {
            Some((u, d))
        } else {
            // 单个菱形也可折叠；只有一条普通边则没有可折叠的内容。
            (self.graph.downs(fu).len() != 1).then_some((fu, fd))
        }
    }

    pub fn of_element(&self, el: Element, bound: u32) -> Option<(u32, u32)> {
        self.long(self.relative(el)?, bound)
    }
    pub fn down_from(&self, row: u32) -> Option<(u32, u32)> {
        self.long((row, self.short(row, true)?), u32::MAX)
    }
}

/// 同时是 `up` 的后代方向与 `down` 的祖先方向可达的行；`strict` 时不含两端。
pub fn middle_nodes<G: LinearGraph>(g: &G, up: u32, down: u32, strict: bool) -> BTreeSet<u32> {
    let walk = |start: u32, to_down: bool| {
        let mut seen = HashSet::from([start]);
        let mut stack = vec![start];
        while let Some(c) = stack.pop() {
            for x in if to_down { g.downs(c) } else { g.ups(c) } {
                if x >= up && x <= down && seen.insert(x) {
                    stack.push(x);
                }
            }
        }
        seen
    };
    if up > down {
        return BTreeSet::new();
    }
    let a = walk(up, true);
    let b = walk(down, false);
    a.intersection(&b).copied().filter(|x| !strict || (*x != up && *x != down)).collect()
}
