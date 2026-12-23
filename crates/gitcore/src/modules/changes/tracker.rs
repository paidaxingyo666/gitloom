//! 部分变更列表的行块跟踪：一个文件的改动块分属不同 changelist，
//! 工作区或 HEAD 变化后用行偏移把旧块映射到新内容上。思路取自 IDEA 的 DocumentTracker。
use crate::modules::diff::line_hunks;
use crate::selection::split_lines;
use crate::types::{LineRange, LineSelection};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Block {
    pub base: LineRange,
    pub work: LineRange,
    pub list: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Tracker {
    /// HEAD blob 的对象 id，未变时无需重新读取内容。
    pub base_oid: String,
    pub base_text: String,
    pub work_text: String,
    pub blocks: Vec<Block>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Side {
    Base,
    Work,
}

/// 合成结果中的一行来自哪一侧。
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Src {
    Base(usize),
    Work(usize),
}

fn overlaps(a: LineRange, b: LineRange) -> bool {
    a.0.max(b.0) < a.1.min(b.1)
}
fn touches(a: LineRange, b: LineRange) -> bool {
    a.0 <= b.1 && b.0 <= a.1
}

impl Tracker {
    pub fn new(base_oid: String, base_text: String, work_text: String, list: &str) -> Self {
        let blocks = whole(&base_text, &work_text, list);
        Self { base_oid, base_text, work_text, blocks }
    }

    pub fn lists(&self) -> Vec<String> {
        let mut v: Vec<String> = vec![];
        for b in &self.blocks {
            if !v.contains(&b.list) {
                v.push(b.list.clone());
            }
        }
        v
    }

    /// 内容变化后重新映射。没有前身的新块归入活动列表。
    pub fn update(&mut self, base_oid: &str, base: String, work: String, active: &str) {
        if base != self.base_text || work != self.work_text {
            let mut b = edit(&self.blocks, Side::Base, &line_hunks(&self.base_text, &base), active);
            b = edit(&b, Side::Work, &line_hunks(&self.work_text, &work), active);
            self.blocks = canonicalize(&base, &work, &b, active);
            self.base_text = base;
            self.work_text = work;
        }
        self.base_oid = base_oid.to_string();
    }

    /// 部分提交后换成新基准。提交内容会改变差异的块边界，沿用旧边界会让下次合成把行序写反。
    pub fn rebase(&mut self, base: String, remaining: &[Block], active: &str) {
        self.blocks = canonicalize(&base, &self.work_text, remaining, active);
        self.base_text = base;
    }

    /// 把给定区间移到 `to`；区间只覆盖块的一部分时先拆块。返回是否命中任何块。
    pub fn move_ranges(&mut self, ranges: &[(LineRange, LineRange)], to: &str) -> bool {
        let mut hit = false;
        for (rb, rw) in ranges {
            let mut out: Vec<Block> = vec![];
            for b in std::mem::take(&mut self.blocks) {
                let exact = b.base == *rb && b.work == *rw;
                if !exact && !overlaps(b.base, *rb) && !overlaps(b.work, *rw) {
                    out.push(b);
                    continue;
                }
                hit = true;
                let clamp = |r: LineRange, to: LineRange| {
                    let s = r.0.clamp(to.0, to.1);
                    (s, r.1.clamp(s, to.1))
                };
                let (cb, cw) = (clamp(*rb, b.base), clamp(*rw, b.work));
                for (base, work, list) in [
                    ((b.base.0, cb.0), (b.work.0, cw.0), b.list.as_str()),
                    (cb, cw, to),
                    ((cb.1, b.base.1), (cw.1, b.work.1), b.list.as_str()),
                ] {
                    if base.0 < base.1 || work.0 < work.1 {
                        out.push(Block { base, work, list: list.to_string() });
                    }
                }
            }
            self.blocks = merge_same(out);
        }
        hit
    }
}

/// 全部改动块归入同一列表。
pub fn whole(base: &str, work: &str, list: &str) -> Vec<Block> {
    line_hunks(base, work).into_iter().map(|(base, work)| Block { base, work, list: list.to_string() }).collect()
}

/// 紧邻且同列表的块合并，避免反复拆分后产生碎片。
fn merge_same(v: Vec<Block>) -> Vec<Block> {
    let mut out: Vec<Block> = vec![];
    for b in v {
        match out.last_mut() {
            Some(p) if p.list == b.list && p.base.1 == b.base.0 && p.work.1 == b.work.0 => {
                p.base.1 = b.base.1;
                p.work.1 = b.work.1;
            }
            _ => out.push(b),
        }
    }
    out
}

/// 在某一侧依次重放编辑（旧区间 → 新区间）：受影响的块合并，之后的块平移。
fn edit(blocks: &[Block], side: Side, edits: &[(LineRange, LineRange)], active: &str) -> Vec<Block> {
    let get = |b: &Block| if side == Side::Base { (b.base, b.work) } else { (b.work, b.base) };
    let make = |s: LineRange, o: LineRange, list: String| match side {
        Side::Base => Block { base: s, work: o, list },
        Side::Work => Block { base: o, work: s, list },
    };
    let mut cur = blocks.to_vec();
    // 从后往前处理，前面的坐标不受影响。
    for (old, new) in edits.iter().rev() {
        let (start, end) = *old;
        let delta = (new.1 - new.0) as isize - (end - start) as isize;
        let add = |v: usize| (v as isize + delta) as usize;
        let inside = cur.iter().position(|b| {
            let s = get(b).0;
            overlaps(s, *old) && s.0 <= start && end <= s.1
        });
        // 编辑完全落在某块内部时，不牵连紧邻的其他列表的块。
        let (first, last) = match inside {
            Some(i) => (i, i + 1),
            None => {
                let f = cur.iter().position(|b| touches(get(b).0, *old)).unwrap_or(usize::MAX);
                let l = cur.iter().rposition(|b| touches(get(b).0, *old)).map(|i| i + 1).unwrap_or(0);
                (f, l)
            }
        };
        let mut out: Vec<Block> = vec![];
        if first == usize::MAX {
            let n = cur.iter().take_while(|b| get(b).0 .1 < start).count();
            let shift = n.checked_sub(1).map(|i| get(&cur[i])).map(|(s, o)| o.1 as isize - s.1 as isize).unwrap_or(0);
            out.extend_from_slice(&cur[..n]);
            let other = ((start as isize + shift) as usize, (end as isize + shift) as usize);
            out.push(make((start, add(end)), other, active.to_string()));
            for b in &cur[n..] {
                let (s, o) = get(b);
                out.push(make((add(s.0), add(s.1)), o, b.list.clone()));
            }
        } else {
            let (fs, fo) = get(&cur[first]);
            let (ls, lo) = get(&cur[last - 1]);
            let (s, e) = (start.min(fs.0), end.max(ls.1));
            let other = (fo.0 - (fs.0 - s), lo.1 + (e - ls.1));
            let list = cur[first].list.clone();
            let same = cur[first..last].iter().all(|b| b.list == list);
            out.extend_from_slice(&cur[..first]);
            out.push(make((s, add(e)), other, if same { list } else { active.to_string() }));
            for b in &cur[last..] {
                let (s, o) = get(b);
                out.push(make((add(s.0), add(s.1)), o, b.list.clone()));
            }
        }
        cur = out;
    }
    cur
}

/// 以标准差异结果为准确定最终块，归属继承自映射后的旧块。
/// 与差异视图用同一套块边界，前端才能把勾选和列表归属对上。
fn canonicalize(base: &str, work: &str, prov: &[Block], active: &str) -> Vec<Block> {
    let mut out = vec![];
    for (cb, cw) in line_hunks(base, work) {
        let mut m: Vec<&Block> = prov.iter().filter(|p| overlaps(p.base, cb) || overlaps(p.work, cw)).collect();
        if m.is_empty() {
            m = prov.iter().filter(|p| touches(p.base, cb) && touches(p.work, cw)).collect();
        }
        let uniform = m.windows(2).all(|w| w[0].list == w[1].list);
        if let (Some(f), true) = (m.first(), uniform) {
            out.push(Block { base: cb, work: cw, list: f.list.clone() });
            continue;
        }
        // 映射后的旧块可能比差异块宽（多出的行两侧已相同），裁到差异块内再判断能否铺满。
        let clip = |r: LineRange, to: LineRange| (r.0.clamp(to.0, to.1), r.1.clamp(to.0, to.1));
        let m: Vec<Block> = m.into_iter().map(|p| Block { base: clip(p.base, cb), work: clip(p.work, cw), list: p.list.clone() }).filter(|p| p.base.0 < p.base.1 || p.work.0 < p.work.1).collect();
        let tiles = !m.is_empty()
            && (m[0].base.0, m[0].work.0) == (cb.0, cw.0)
            && m.last().map(|l| (l.base.1, l.work.1)) == Some((cb.1, cw.1))
            && m.windows(2).all(|w| w[0].base.1 == w[1].base.0 && w[0].work.1 == w[1].work.0);
        if tiles {
            out.extend(merge_same(m));
        } else {
            out.push(Block { base: cb, work: cw, list: active.to_string() });
        }
    }
    out
}

pub struct Composed {
    pub lines: Vec<Src>,
    /// 未被完整应用的块，`base` 坐标已换算到合成后的文本。
    pub remaining: Vec<Block>,
    /// 有任何一行被应用。
    pub any: bool,
}

/// 以 HEAD 为底逐块应用选中的行；`selected=false` 时应用未选中的行（回滚用）。
/// 逐块处理而不是整段处理，拆开的相邻块才能保持各自的先后顺序。
pub fn compose(base_len: usize, blocks: &[Block], sel: &LineSelection, selected: bool) -> Composed {
    let has = |rs: &[LineRange], i: usize| rs.iter().any(|r| r.0 <= i && i < r.1) == selected;
    let mut lines = vec![];
    let mut remaining = vec![];
    let (mut bi, mut any) = (0, false);
    for b in blocks {
        lines.extend((bi..b.base.0).map(Src::Base));
        let start = lines.len();
        let kept: Vec<Src> = (b.base.0..b.base.1).filter(|i| !has(&sel.base, *i)).map(Src::Base).collect();
        let added: Vec<Src> = (b.work.0..b.work.1).filter(|i| has(&sel.work, *i)).map(Src::Work).collect();
        let touched = kept.len() < b.base.1 - b.base.0 || !added.is_empty();
        let full = kept.is_empty() && added.len() == b.work.1 - b.work.0;
        any |= touched;
        lines.extend(kept);
        lines.extend(added);
        if !full {
            remaining.push(Block { base: (start, lines.len()), work: b.work, list: b.list.clone() });
        }
        bi = b.base.1;
    }
    lines.extend((bi..base_len).map(Src::Base));
    Composed { lines, remaining, any }
}

/// 合成为 `\n` 文本。
pub fn render(lines: &[Src], base: &str, work: &str) -> String {
    let (b, w) = (split_lines(base), split_lines(work));
    lines.iter().map(|s| match s {
        Src::Base(i) => b[*i],
        Src::Work(i) => w[*i],
    }).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(base: LineRange, work: LineRange, list: &str) -> Block {
        Block { base, work, list: list.into() }
    }
    fn tracker(base: &str, work: &str, list: &str) -> Tracker {
        Tracker::new("o".into(), base.into(), work.into(), list)
    }
    fn sel(base: &[LineRange], work: &[LineRange]) -> LineSelection {
        LineSelection { base: base.to_vec(), work: work.to_vec(), work_hash: String::new() }
    }

    #[test]
    fn new_hunk_goes_to_active_and_old_shifts() {
        let mut t = tracker("1\n2\n3\n4\n5\n6\n", "1\n2\n3\n4\n5x\n6\n", "B");
        t.update("o", t.base_text.clone(), "0\n1\n2\n3\n4\n5x\n6\n".into(), "A");
        assert_eq!(t.blocks, vec![b((0, 0), (0, 1), "A"), b((4, 5), (5, 6), "B")]);
        // 在 B 的块内继续编辑，归属不变。
        t.update("o", t.base_text.clone(), "0\n1\n2\n3\n4\n5y\n5z\n6\n".into(), "A");
        assert_eq!(t.blocks[1], b((4, 5), (5, 7), "B"));
        // 还原 A 的块后只剩 B。
        t.update("o", t.base_text.clone(), "1\n2\n3\n4\n5y\n5z\n6\n".into(), "A");
        assert_eq!(t.blocks, vec![b((4, 5), (4, 6), "B")]);
    }

    #[test]
    fn edit_spanning_two_lists_falls_back_to_active() {
        let mut t = tracker("1\n2\n3\n4\n5\n", "1\n2x\n3\n4x\n5\n", "B");
        assert!(t.move_ranges(&[((3, 4), (3, 4))], "C"));
        assert_eq!(t.lists(), ["B", "C"]);
        t.update("o", t.base_text.clone(), "1\nall new\n5\n".into(), "A");
        assert_eq!(t.lists(), ["A"]);
    }

    #[test]
    fn base_change_keeps_lists() {
        let mut t = tracker("1\n2\n3\n4\n5\n", "1x\n2\n3\n4\n5x\n", "B");
        t.move_ranges(&[((0, 1), (0, 1))], "A");
        // HEAD 前移：A 的块已提交，并在文件开头多了一行。
        t.update("p", "0\n1x\n2\n3\n4\n5\n".into(), "0\n1x\n2\n3\n4\n5x\n".into(), "A");
        assert_eq!(t.blocks, vec![b((5, 6), (5, 6), "B")]);
    }

    #[test]
    fn split_block_survives_and_composes_in_order() {
        let mut t = tracker("a\nb\nz", "A\nB\nz", "X");
        assert_eq!(t.blocks.len(), 1);
        assert!(t.move_ranges(&[((0, 1), (0, 1))], "Y"));
        assert_eq!(t.blocks, vec![b((0, 1), (0, 1), "Y"), b((1, 2), (1, 2), "X")]);
        // 只选第一段：新行在前，未选的旧行在后。
        let c = compose(3, &t.blocks, &sel(&[(0, 1)], &[(0, 1)]), true);
        assert_eq!(render(&c.lines, &t.base_text, &t.work_text), "A\nb\nz");
        assert_eq!(c.remaining, vec![b((1, 2), (1, 2), "X")]);
        // 其他位置的编辑不影响拆分。
        t.update("o", t.base_text.clone(), "A\nB\nz\nend".into(), "X");
        assert_eq!(t.lists(), ["Y", "X"]);
        assert!(!t.move_ranges(&[((50, 51), (50, 51))], "Y"));
    }

    /// 一块分属两个列表，只提交后一列表的一行：剩余部分的归属都要保留。
    #[test]
    fn rebase_keeps_lists_of_split_block() {
        let mut t = tracker("a\nb\nz", "A\nB\nz", "X");
        t.move_ranges(&[((0, 1), (0, 1))], "Y");
        // 只提交新增行 B，删除行 b 留待以后。
        let c = compose(3, &t.blocks, &sel(&[], &[(1, 2)]), true);
        let base = render(&c.lines, &t.base_text, &t.work_text);
        assert_eq!(base, "a\nb\nB\nz");
        t.rebase(base, &c.remaining, "M");
        assert_eq!(t.blocks, vec![b((0, 1), (0, 1), "Y"), b((1, 2), (1, 1), "X")]);
        let all = compose(4, &t.blocks, &sel(&[(0, 9)], &[(0, 9)]), true);
        assert_eq!(render(&all.lines, &t.base_text, &t.work_text), t.work_text);
    }

    #[test]
    fn partial_lines_put_added_after_kept() {
        let bl = whole("1\n2\n3", "1\nx\ny\n3", "L");
        let c = compose(3, &bl, &sel(&[], &[(1, 2)]), true);
        assert_eq!(render(&c.lines, "1\n2\n3", "1\nx\ny\n3"), "1\n2\nx\n3");
        assert_eq!(c.remaining, vec![b((1, 3), (1, 3), "L")]);
        // IDEA GitPartialCommitTest 的样例。
        for (s, want) in [(sel(&[(2, 3)], &[(2, 3)]), "A\nB\nZ"), (sel(&[(0, 1)], &[(0, 1)]), "X\nB\nC")] {
            let c = compose(3, &whole("A\nB\nC", "X\nB\nZ", ""), &s, true);
            assert_eq!(render(&c.lines, "A\nB\nC", "X\nB\nZ"), want);
        }
    }

    #[test]
    fn random_edits_keep_blocks_consistent() {
        let mut seed = 7u32;
        let mut rnd = |n: u32| {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
            (seed >> 16) % n
        };
        let base: Vec<String> = (0..30).map(|i| format!("l{i}")).collect();
        let base = base.join("\n");
        let mut t = tracker(&base, &base, "A");
        let mut work: Vec<String> = base.split('\n').map(|s| s.to_string()).collect();
        for step in 0..400 {
            let at = rnd(work.len() as u32) as usize;
            match rnd(4) {
                0 if work.len() > 2 => {
                    work.remove(at);
                }
                1 => work[at] = format!("e{step}"),
                2 => work[at] = format!("l{at}"),
                _ => work.insert(at, format!("n{step}")),
            }
            t.update("o", base.clone(), work.join("\n"), "A");
            if step % 7 == 0 {
                if let Some(b) = t.blocks.get(rnd(t.blocks.len().max(1) as u32) as usize).cloned() {
                    t.move_ranges(&[(b.base, b.work)], "B");
                }
            }
            // 不变量：应用全部块必须得到工作区内容。
            let all = sel(&[(0, 1000)], &[(0, 1000)]);
            let c = compose(split_lines(&t.base_text).len(), &t.blocks, &all, true);
            assert_eq!(render(&c.lines, &t.base_text, &t.work_text), t.work_text);
        }
    }
}
