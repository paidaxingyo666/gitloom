//! 按词比较：先匹配单词，再匹配夹在其间的标点，最后按策略处理空白。
use super::by_char::punctuation_pairs;
use super::chars::*;
use super::lcs::{diff, ChangeBuilder, Diff, TooBig};
use super::merge;
use super::optimize::optimize;
use super::splitter;
use std::collections::HashMap;

/// 单词或换行符。
#[derive(Debug, Clone, Copy)]
pub struct Chunk {
    pub s: usize,
    pub e: usize,
    pub id: u32,
}

/// 换行符的固定编号。
const NEWLINE: u32 = 0;

impl Chunk {
    pub fn is_newline(&self) -> bool {
        self.id == NEWLINE
    }
}

#[derive(Default)]
pub struct Words<'a>(HashMap<&'a [u16], u32>);

impl<'a> Words<'a> {
    pub fn chunks(&mut self, t: &'a [u16]) -> Vec<Chunk> {
        let mut out = vec![];
        let mut add = |s: usize, e: usize, newline: bool| {
            let next = self.0.len() as u32 + 1;
            let id = if newline { NEWLINE } else { *self.0.entry(&t[s..e]).or_insert(next) };
            out.push(Chunk { s, e, id });
        };
        let mut start = None;
        let mut i = 0;
        while i < t.len() {
            let (c, n) = code_point_at(t, i);
            let alpha = is_alpha(c);
            if alpha && !is_continuous_script(c) {
                start.get_or_insert(i);
            } else {
                if let Some(s) = start.take() {
                    add(s, i, false);
                }
                if alpha {
                    add(i, i + n, false);
                } else if c == 10 {
                    add(i, i + 1, true);
                }
            }
            i += n;
        }
        if let Some(s) = start {
            add(s, t.len(), false);
        }
        out
    }
}

fn match_words(t1: &[u16], t2: &[u16], w1: &[Chunk], w2: &[Chunk]) -> Result<Diff, TooBig> {
    let ids = |w: &[Chunk]| w.iter().map(|c| c.id).collect::<Vec<_>>();
    let (i1, i2) = (ids(w1), ids(w2));
    let d = diff(&i1, &i2)?;
    Ok(optimize(&i1, &i2, &d, |touch_left, fwd, bwd, _, r2| {
        let (t, w, start) = if touch_left { (t1, w1, r2.s1) } else { (t2, w2, r2.s2) };
        let separated = |i: usize| {
            let (a, b) = (&w[i - 1], &w[i]);
            a.is_newline() || b.is_newline() || t[a.e..b.s].iter().any(|c| is_space(*c))
        };
        if separated(start) {
            return 0;
        }
        if let Some(i) = (1..=fwd).find(|i| separated(start + i)) {
            return i as isize;
        }
        (1..=bwd).find(|i| separated(start - i)).map_or(0, |i| -(i as isize))
    }))
}

pub fn compare(t1: &[u16], t2: &[u16], policy: Policy) -> Result<Vec<Range>, TooBig> {
    let mut words = Words::default();
    let (w1, w2) = (words.chunks(t1), words.chunks(t2));
    let d = match_words(t1, t2, &w1, &w2)?;
    let d = match_punctuation(t1, t2, &w1, &w2, &d)?;
    Ok(correct(&d, t1, t2, policy).changes)
}

pub fn compare3(t: [&[u16]; 3], policy: Policy) -> Result<Vec<MergeRange>, TooBig> {
    let mut words = Words::default();
    let w = t.map(|x| words.chunks(x));
    let side = |k: usize| -> Result<Diff, TooBig> {
        let d = match_words(t[1], t[k], &w[1], &w[k])?;
        match_punctuation(t[1], t[k], &w[1], &w[k], &d)
    };
    let ranges = merge::build(&side(0)?, &side(2)?, None);
    let equal = |r: &MergeRange, p: Policy| [0, 2].iter().all(|&k| equal_texts(&t[1][r.s[1]..r.e[1]], &t[k][r.s[k]..r.e[k]], p));
    let shrink = |mut r: MergeRange| {
        let n = expand_ws3_backward(t, &r);
        r.e = r.e.map(|v| v - n);
        let n = expand_ws3_forward(t, &r);
        r.s = r.s.map(|v| v + n);
        r
    };
    let out = ranges.into_iter().filter_map(|r| match policy {
        Policy::Default => Some(shrink(r)).filter(|r| !r.is_empty()),
        Policy::Trim => {
            let mut r = shrink(r);
            if r.is_empty() {
                return None;
            }
            for k in 0..3 {
                (r.s[k], r.e[k]) = trim_edge(t[k], r.s[k], r.e[k]);
            }
            Some(r).filter(|r| !r.is_empty() && !equal(r, Policy::Default))
        }
        Policy::Ignore => {
            let n = expand_ws3_forward(t, &r);
            let mut r = MergeRange { s: r.s.map(|v| v + n), e: r.e };
            let n = expand_ws3_backward(t, &r);
            r.e = r.e.map(|v| v - n);
            for k in 0..3 {
                r.s[k] = trim_start(t[k], r.s[k], r.e[k]);
                r.e[k] = trim_end(t[k], r.s[k], r.e[k]);
            }
            Some(r).filter(|r| !r.is_empty() && !equal(r, Policy::Ignore))
        }
    });
    Ok(out.collect())
}

/// 按行切开的一块及其行内差异。
pub struct LineBlock {
    pub fragments: Vec<Range>,
    pub offsets: Range,
    pub newlines: (usize, usize),
}

pub fn compare_and_split(t1: &[u16], t2: &[u16], policy: Policy) -> Result<Vec<LineBlock>, TooBig> {
    let mut words = Words::default();
    let (w1, w2) = (words.chunks(t1), words.chunks(t2));
    let d = match_words(t1, t2, &w1, &w2)?;
    let mut out = vec![];
    let mut index = 0;
    for b in splitter::split(t1, t2, &w1, &w2, &d) {
        let (w, o) = (b.words, b.offsets);
        while d.changes.get(index).is_some_and(|c| c.e1 < w.s1 || c.e2 < w.s2) {
            index += 1;
        }
        // 把整体的单词差异裁剪到本块。
        let clipped = d.changes[index..]
            .iter()
            .filter(|c| c.e1 >= w.s1 && c.e2 >= w.s2)
            .take_while(|c| c.s1 <= w.e1 && c.s2 <= w.e2)
            .map(|c| Range::new(c.s1.max(w.s1) - w.s1, c.e1.min(w.e1) - w.s1, c.s2.max(w.s2) - w.s2, c.e2.min(w.e2) - w.s2))
            .filter(|r| !r.is_empty())
            .collect();
        let sub = Diff::new(clipped, w.e1 - w.s1, w.e2 - w.s2);
        let rebase = |c: &[Chunk], off: usize| c.iter().map(|c| Chunk { s: c.s - off, e: c.e - off, id: c.id }).collect::<Vec<_>>();
        let (x1, x2) = (rebase(&w1[w.s1..w.e1], o.s1), rebase(&w2[w.s2..w.e2], o.s2));
        let (s1, s2) = (&t1[o.s1..o.e1], &t2[o.s2..o.e2]);
        let p = match_punctuation(s1, s2, &x1, &x2, &sub)?;
        let count = |c: &[Chunk]| c.iter().filter(|c| c.is_newline()).count();
        out.push(LineBlock { fragments: correct(&p, s1, s2, policy).changes, offsets: o, newlines: (count(&x1), count(&x2)) });
    }
    Ok(out)
}

type Gap = Range;

/// 在已匹配单词前后的空隙中匹配标点。
fn match_punctuation(t1: &[u16], t2: &[u16], w1: &[Chunk], w2: &[Chunk], d: &Diff) -> Result<Diff, TooBig> {
    let mut b = ChangeBuilder::new(t1.len(), t2.len());
    // 第 i 个单词之前的空隙。
    let gap = |i: usize, j: usize| -> Gap {
        let g = |w: &[Chunk], i: usize, len: usize| (if i == 0 { 0 } else { w[i - 1].e }, w.get(i).map_or(len, |c| c.s));
        let (s1, e1) = g(w1, i, t1.len());
        let (s2, e2) = g(w2, j, t2.len());
        Range::new(s1, e1, s2, e2)
    };
    let mut last = gap(0, 0);
    for (i, j) in d.pairs() {
        match_gaps(t1, t2, last, gap(i, j), &mut b)?;
        b.mark(w1[i].s, w2[j].s, w1[i].e, w2[j].e);
        last = gap(i + 1, j + 1);
    }
    match_gaps(t1, t2, last, gap(w1.len(), w2.len()), &mut b)?;
    Ok(b.finish())
}

fn match_gaps(t1: &[u16], t2: &[u16], x: Gap, y: Gap, b: &mut ChangeBuilder) -> Result<(), TooBig> {
    let mut simple = |g: Gap| -> Result<(), TooBig> {
        for (i, j) in punctuation_pairs(&t1[g.s1..g.e1], &t2[g.s2..g.e2])? {
            b.mark_n(g.s1 + i, g.s2 + j, 1);
        }
        Ok(())
    };
    if x == y {
        return simple(x);
    }
    if x.s1 < y.s1 && x.s2 < y.s2 {
        simple(x)?;
        return simple(y);
    }
    // 一侧是同一个空隙，另一侧中间夹着未匹配单词：把两段空隙拼起来一起匹配。
    if x.s1 == y.s1 {
        let joined = [&t2[x.s2..x.e2], &t2[y.s2..y.e2]].concat();
        let n = x.e2 - x.s2;
        for (i, j) in punctuation_pairs(&t1[x.s1..x.e1], &joined)? {
            b.mark_n(x.s1 + i, if j < n { x.s2 + j } else { y.s2 + j - n }, 1);
        }
    } else {
        let joined = [&t1[x.s1..x.e1], &t1[y.s1..y.e1]].concat();
        let n = x.e1 - x.s1;
        for (j, i) in punctuation_pairs(&t2[x.s2..x.e2], &joined)? {
            b.mark_n(if i < n { x.s1 + i } else { y.s1 + i - n }, x.s2 + j, 1);
        }
    }
    Ok(())
}

fn correct(d: &Diff, t1: &[u16], t2: &[u16], policy: Policy) -> Diff {
    let ws = |i: usize, j: usize| t1[i] == t2[j] && is_space(t1[i]);
    let default = |d: &Diff| {
        let it = d.changes.iter().map(|r| {
            let mut r = *r;
            let n = expand_backward(r, ws);
            r.e1 -= n;
            r.e2 -= n;
            let n = expand_forward(r, ws);
            r.s1 += n;
            r.s2 += n;
            r
        });
        Diff::new(it.filter(|r| !r.is_empty()).collect(), d.len1, d.len2)
    };
    match policy {
        Policy::Default => default(d),
        Policy::Trim => trim_spaces(&default(d), t1, t2),
        Policy::Ignore => {
            let it = d.changes.iter().map(|r| {
                let r = expand(*r, ws);
                let (s1, s2) = (trim_start(t1, r.s1, r.e1), trim_start(t2, r.s2, r.e2));
                Range::new(s1, trim_end(t1, s1, r.e1), s2, trim_end(t2, s2, r.e2))
            });
            let keep = it.filter(|r| !r.is_empty() && !equals_ignore_ws(&t1[r.s1..r.e1], &t2[r.s2..r.e2]));
            Diff::new(keep.collect(), d.len1, d.len2)
        }
    }
}

/// 该位置的空白是否处于行首或行尾。
fn is_edge_space(t: &[u16], i: usize) -> bool {
    if t.get(i).is_none_or(|c| !is_space(*c)) {
        return false;
    }
    let reaches = |c: Option<&u16>| c.is_none_or(|c| *c == 10);
    reaches(t[..i].iter().rev().find(|c| !is_space(**c) || **c == 10)) || reaches(t[i..].iter().find(|c| !is_space(**c) || **c == 10))
}

fn trim_edge(t: &[u16], mut s: usize, mut e: usize) -> (usize, usize) {
    if is_edge_space(t, s) {
        s = trim_start(t, s, e);
    }
    if e > 0 && is_edge_space(t, e - 1) {
        e = trim_end(t, s, e);
    }
    (s, e)
}

/// 去掉改动两端位于行首、行尾的空白。
pub fn trim_spaces(d: &Diff, t1: &[u16], t2: &[u16]) -> Diff {
    let it = d.changes.iter().map(|r| {
        let (s1, e1) = trim_edge(t1, r.s1, r.e1);
        let (s2, e2) = trim_edge(t2, r.s2, r.e2);
        Range::new(s1, e1, s2, e2)
    });
    let keep = it.filter(|r| !r.is_empty() && t1[r.s1..r.e1] != t2[r.s2..r.e2]);
    Diff::new(keep.collect(), d.len1, d.len2)
}
