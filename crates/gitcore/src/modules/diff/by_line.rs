//! 按行比较：先忽略空白做粗匹配，再按目标策略二次修正。
use super::chars::{expand, is_space, trimmed, MergeRange, Policy, Range};
use super::lcs::{diff, ChangeBuilder, Diff, TooBig};
use super::merge;
use super::optimize::optimize;
use std::borrow::Cow;
use std::collections::HashMap;

/// 非空白字符数不超过该值的行（括号、空行）不参与第一轮匹配。
const UNIMPORTANT: usize = 3;

/// 一侧文本的行：内容驻留为整数后只比较编号。
pub struct Lines {
    /// 目标策略下的编号。
    ids: Vec<u32>,
    /// 忽略空白下的编号。
    iw: Vec<u32>,
    /// 逐字比较的编号，用于判断“仅被忽略的改动”。
    exact: Vec<u32>,
    non_space: Vec<usize>,
}

impl Lines {
    fn len(&self) -> usize {
        self.ids.len()
    }
}

#[derive(Default)]
struct Interner<'a>(HashMap<Cow<'a, [u16]>, u32>);

impl<'a> Interner<'a> {
    fn id(&mut self, k: Cow<'a, [u16]>) -> u32 {
        let n = self.0.len() as u32;
        *self.0.entry(k).or_insert(n)
    }
}

pub fn split(text: &[u16]) -> Vec<&[u16]> {
    text.split(|c| *c == 10).collect()
}

/// 多侧共用同一份编号表。
pub fn intern<const N: usize>(sides: [&[&[u16]]; N], policy: Policy) -> [Lines; N] {
    let (mut exact, mut trim, mut iw) = (Interner::default(), Interner::default(), Interner::default());
    sides.map(|lines| {
        let mut out = Lines { ids: vec![], iw: vec![], exact: vec![], non_space: vec![] };
        for &l in lines {
            let non_space = l.iter().filter(|c| !is_space(**c)).count();
            let e = exact.id(Cow::Borrowed(l));
            let w = iw.id(if non_space == l.len() {
                Cow::Borrowed(l)
            } else {
                Cow::Owned(l.iter().copied().filter(|c| !is_space(*c)).collect())
            });
            out.ids.push(match policy {
                Policy::Default => e,
                Policy::Trim => trim.id(Cow::Borrowed(trimmed(l))),
                Policy::Ignore => w,
            });
            out.exact.push(e);
            out.iw.push(w);
            out.non_space.push(non_space);
        }
        out
    })
}

pub fn compare(a: &Lines, b: &Lines, policy: Policy) -> Result<Diff, TooBig> {
    let smart = compare_smart(a, b)?;
    let d = optimize_lines(a, b, &smart);
    if policy == Policy::Ignore {
        let eq = |i: usize, j: usize| a.ids[i] == b.ids[j];
        let changes = d.changes.iter().map(|r| expand(*r, eq)).filter(|r| !r.is_empty()).collect();
        return Ok(Diff::new(changes, d.len1, d.len2));
    }
    Ok(second_step(a, b, &d))
}

/// `keep_ignored`：把策略下相等、实际内容不同的行也作为独立块保留（合并时需要）。
pub fn compare3(l: &Lines, b: &Lines, r: &Lines, policy: Policy, keep_ignored: bool) -> Result<Vec<MergeRange>, TooBig> {
    // 三方比较始终做二次修正，忽略空白策略下 ids 与 iw 相同，修正等价于不变。
    let d1 = second_step(b, l, &optimize_lines(b, l, &compare_smart(b, l)?));
    let d2 = second_step(b, r, &optimize_lines(b, r, &compare_smart(b, r)?));
    if keep_ignored && policy != Policy::Default {
        let same = |i: usize, j: usize, k: usize| b.exact[j] == l.exact[i] && b.exact[j] == r.exact[k];
        return Ok(merge::build(&d1, &d2, Some(&same)));
    }
    Ok(merge::build(&d1, &d2, None))
}

fn compare_smart(a: &Lines, b: &Lines) -> Result<Diff, TooBig> {
    let big = |l: &Lines| (0..l.len()).filter(|&i| l.non_space[i] > UNIMPORTANT).collect::<Vec<_>>();
    let (i1, i2) = (big(a), big(b));
    let ids = |l: &Lines, idx: &[usize]| idx.iter().map(|&i| l.iw[i]).collect::<Vec<_>>();
    let d = diff(&ids(a, &i1), &ids(b, &i2))?;
    let mut builder = ChangeBuilder::new(a.len(), b.len());
    let mut last = (0, 0);
    let gap = |builder: &mut ChangeBuilder, last: (usize, usize), end: (usize, usize)| -> Result<(), TooBig> {
        let g = Range::new(last.0, end.0, last.1, end.1);
        if g.is_empty() {
            return Ok(());
        }
        let x = expand(g, |i, j| a.iw[i] == b.iw[j]);
        let inner = diff(&a.iw[x.s1..x.e1], &b.iw[x.s2..x.e2])?;
        builder.mark(g.s1, g.s2, x.s1, x.s2);
        for c in inner.unchanged() {
            builder.mark_n(x.s1 + c.s1, x.s2 + c.s2, c.e1 - c.s1);
        }
        builder.mark(x.e1, x.e2, g.e1, g.e2);
        Ok(())
    };
    for (p, q) in d.pairs() {
        let (p, q) = (i1[p], i2[q]);
        gap(&mut builder, last, (p, q))?;
        builder.mark_n(p, q, 1);
        last = (p + 1, q + 1);
    }
    gap(&mut builder, last, (a.len(), b.len()))?;
    Ok(builder.finish())
}

fn optimize_lines(a: &Lines, b: &Lines, d: &Diff) -> Diff {
    optimize(&a.ids, &b.ids, d, |touch_left, fwd, bwd, r1, r2| {
        let (touch, other) = if touch_left { (a, b) } else { (b, a) };
        let start = if touch_left { r2.s1 } else { r2.s2 };
        let (cs, ce) = if touch_left { (r1.e2, r2.s2) } else { (r1.e1, r2.s1) };
        let find = |l: &Lines, f: usize, t: usize, max: usize| -> Option<isize> {
            let next = (0..=fwd).find(|i| l.non_space[f + i] <= max);
            let prev = (0..=bwd).find(|i| l.non_space[t - 1 - i] <= max);
            match (next, prev) {
                (None, None) => None,
                (Some(0), _) | (_, Some(0)) => Some(0),
                (Some(n), _) => Some(n as isize),
                (None, Some(p)) => Some(-(p as isize)),
            }
        };
        [0, UNIMPORTANT]
            .into_iter()
            .find_map(|max| find(touch, start, start, max).or_else(|| find(other, cs, ce, max)))
            .unwrap_or(0)
    })
}

/// 粗匹配只看非空白内容；这里在同内容的行组内挑选真正相等的配对。
fn second_step(a: &Lines, b: &Lines, d: &Diff) -> Diff {
    let mut s = SecondStep { a, b, builder: ChangeBuilder::new(a.len(), b.len()), sample: None, last: (0, 0) };
    for (i, j) in d.pairs() {
        if s.sample == Some(a.iw[i]) {
            continue;
        }
        s.flush(i, j);
        if a.ids[i] == b.ids[j] {
            s.builder.mark_n(i, j, 1);
        } else {
            s.sample = Some(a.iw[i]);
        }
    }
    s.flush(a.len(), b.len());
    let done = s.builder.finish();
    let eq = |i: usize, j: usize| a.ids[i] == b.ids[j];
    let changes = done.changes.iter().map(|r| expand(*r, eq)).filter(|r| !r.is_empty()).collect();
    Diff::new(changes, a.len(), b.len())
}

struct SecondStep<'a> {
    a: &'a Lines,
    b: &'a Lines,
    builder: ChangeBuilder,
    sample: Option<u32>,
    last: (usize, usize),
}

impl SecondStep<'_> {
    fn flush(&mut self, end1: usize, end2: usize) {
        let Some(sample) = self.sample.take() else { return };
        let pick = |l: &Lines, from: usize, to: usize| (from..to).filter(|&i| l.iw[i] == sample).collect::<Vec<_>>();
        let x = pick(self.a, self.last.0.max(self.builder.i1), end1);
        let y = pick(self.b, self.last.1.max(self.builder.i2), end2);
        self.last = (x.last().map_or(self.last.0, |i| i + 1), y.last().map_or(self.last.1, |i| i + 1));
        let eq = |i: usize, j: usize| self.a.ids[i] == self.b.ids[j];
        let n = x.len().min(y.len());
        // 组合数搜索只在小规模时进行（最多约 250 种）。
        let brute = x.len().max(y.len()) <= 10 && x.len() != y.len();
        let map: Vec<usize> = if !brute {
            (0..n).collect()
        } else if x.len() < y.len() {
            best_alignment(n, y.len(), &|i, k| eq(x[i], y[k]))
        } else {
            best_alignment(n, x.len(), &|i, k| eq(x[k], y[i]))
        };
        for (i, &k) in map.iter().enumerate() {
            let (p, q) = if x.len() < y.len() { (x[i], y[k]) } else { (x[k], y[i]) };
            if eq(p, q) {
                self.builder.mark_n(p, q, 1);
            }
        }
    }
}

/// 从 `total` 个候选中按序选 `size` 个，使相等配对最多；并列时取字典序最小。
fn best_alignment(size: usize, total: usize, eq: &dyn Fn(usize, usize) -> bool) -> Vec<usize> {
    fn go(start: usize, comb: &mut Vec<usize>, size: usize, total: usize, best: &mut (usize, Vec<usize>), eq: &dyn Fn(usize, usize) -> bool) {
        if comb.len() == size {
            let w = comb.iter().enumerate().filter(|(i, k)| eq(*i, **k)).count();
            if w > best.0 {
                *best = (w, comb.clone());
            }
            return;
        }
        for i in start..total {
            comb.push(i);
            go(i + 1, comb, size, total, best, eq);
            comb.pop();
        }
    }
    let mut best = (0, (0..size).collect());
    go(0, &mut Vec::new(), size, total, &mut best, eq);
    best.1
}
