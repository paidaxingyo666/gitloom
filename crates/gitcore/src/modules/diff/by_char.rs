//! 按字符比较。
use super::by_word::trim_spaces;
use super::chars::{char_count, code_point_at, expand_forward, is_alpha, is_punctuation, is_space, Range};
use super::lcs::{diff, ChangeBuilder, Diff, TooBig};

/// 码点及其起始偏移。
struct Points {
    cp: Vec<u32>,
    at: Vec<usize>,
}

impl Points {
    fn collect(t: &[u16], keep: impl Fn(u32) -> bool) -> Self {
        let mut p = Points { cp: vec![], at: vec![] };
        let mut i = 0;
        while i < t.len() {
            let (c, n) = code_point_at(t, i);
            if keep(c) {
                p.cp.push(c);
                p.at.push(i);
            }
            i += n;
        }
        p
    }
    fn end(&self, i: usize) -> usize {
        self.at[i] + char_count(self.cp[i])
    }
    /// 第 i 个码点之前一个码点的结尾。
    fn end_before(&self, i: usize) -> usize {
        if i == 0 {
            0
        } else {
            self.end(i - 1)
        }
    }
}

fn non_space(t: &[u16]) -> Points {
    Points::collect(t, |c| is_alpha(c) || is_punctuation(c))
}

pub fn compare(a: &[u16], b: &[u16]) -> Result<Diff, TooBig> {
    let (p1, p2) = (Points::collect(a, |_| true), Points::collect(b, |_| true));
    let mut builder = ChangeBuilder::new(a.len(), b.len());
    for (i, j) in diff(&p1.cp, &p2.cp)?.pairs() {
        builder.mark(p1.at[i], p2.at[j], p1.end(i), p2.end(j));
    }
    Ok(builder.finish())
}

/// 先匹配非空白字符，再在空隙中匹配空白。
pub fn compare_two_step(a: &[u16], b: &[u16]) -> Result<Diff, TooBig> {
    let (p1, p2) = (non_space(a), non_space(b));
    let mut builder = ChangeBuilder::new(a.len(), b.len());
    let mut last = (0, 0);
    let gap = |builder: &mut ChangeBuilder, (s1, s2): (usize, usize), (e1, e2): (usize, usize)| -> Result<(), TooBig> {
        for c in compare(&a[s1..e1], &b[s2..e2])?.unchanged() {
            builder.mark_n(s1 + c.s1, s2 + c.s2, c.e1 - c.s1);
        }
        Ok(())
    };
    for (i, j) in diff(&p1.cp, &p2.cp)?.pairs() {
        gap(&mut builder, last, (p1.at[i], p2.at[j]))?;
        last = (p1.end(i), p2.end(j));
        builder.mark(p1.at[i], p2.at[j], last.0, last.1);
    }
    gap(&mut builder, last, (a.len(), b.len()))?;
    Ok(builder.finish())
}

pub fn compare_trim(a: &[u16], b: &[u16]) -> Result<Diff, TooBig> {
    Ok(trim_spaces(&compare_two_step(a, b)?, a, b))
}

pub fn compare_ignore_ws(a: &[u16], b: &[u16]) -> Result<Diff, TooBig> {
    let (p1, p2) = (non_space(a), non_space(b));
    let d = diff(&p1.cp, &p2.cp)?;
    let changes = d.changes.iter().map(|c| {
        // 插入点前移到相同空白之后，避免把已匹配的空白划进改动。
        let shift = || {
            let r = Range::new(p1.end_before(c.s1), a.len(), p2.end_before(c.s2), b.len());
            (r, expand_forward(r, |i, j| a[i] == b[j] && is_space(a[i])))
        };
        let (s1, e1) = if c.s1 == c.e1 {
            let (r, n) = shift();
            (r.s1 + n, r.s1 + n)
        } else {
            (p1.at[c.s1], p1.end(c.e1 - 1))
        };
        let (s2, e2) = if c.s2 == c.e2 {
            let (r, n) = shift();
            (r.s2 + n, r.s2 + n)
        } else {
            (p2.at[c.s2], p2.end(c.e2 - 1))
        };
        Range::new(s1, e1, s2, e2)
    });
    Ok(Diff::new(changes.collect(), a.len(), b.len()))
}

/// 只匹配标点，返回相等字符的下标对。
pub fn punctuation_pairs(a: &[u16], b: &[u16]) -> Result<Vec<(usize, usize)>, TooBig> {
    let pick = |t: &[u16]| -> (Vec<u32>, Vec<usize>) { t.iter().enumerate().filter(|(_, c)| is_punctuation(**c as u32)).map(|(i, c)| (*c as u32, i)).unzip() };
    let ((c1, o1), (c2, o2)) = (pick(a), pick(b));
    Ok(diff(&c1, &c2)?.pairs().map(|(i, j)| (o1[i], o2[j])).collect())
}
