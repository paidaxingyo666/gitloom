//! LCS 核心：Myers 线性空间算法，差异过大时降级为 Patience，再不行返回 `TooBig`。
use super::chars::Range;
use std::collections::{HashMap, HashSet};

/// 差异过大，放弃计算。
#[derive(Debug, PartialEq, Eq)]
pub struct TooBig;

/// 改动区间列表；未改动区间由相邻改动之间的空隙得出。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diff {
    pub changes: Vec<Range>,
    pub len1: usize,
    pub len2: usize,
}

impl Diff {
    pub fn new(changes: Vec<Range>, len1: usize, len2: usize) -> Self {
        Self { changes, len1, len2 }
    }
    pub fn from_unchanged(r: &[Range], len1: usize, len2: usize) -> Self {
        Self::new(gaps(r, len1, len2), len1, len2)
    }
    pub fn unchanged(&self) -> Vec<Range> {
        gaps(&self.changes, self.len1, self.len2)
    }
    /// 所有匹配的下标对。
    pub fn pairs(&self) -> impl Iterator<Item = (usize, usize)> {
        self.unchanged().into_iter().flat_map(|r| (r.s1..r.e1).zip(r.s2..r.e2))
    }
}

fn gaps(r: &[Range], len1: usize, len2: usize) -> Vec<Range> {
    let mut out = Vec::with_capacity(r.len() + 1);
    let (mut a, mut b) = (0, 0);
    for c in r {
        let g = Range::new(a, c.s1, b, c.s2);
        if !g.is_empty() {
            out.push(g);
        }
        (a, b) = (c.e1, c.e2);
    }
    let g = Range::new(a, len1, b, len2);
    if !g.is_empty() {
        out.push(g);
    }
    out
}

/// 依次标记相等区间，自动补出其间的改动。
pub struct ChangeBuilder {
    pub i1: usize,
    pub i2: usize,
    len1: usize,
    len2: usize,
    changes: Vec<Range>,
}

impl ChangeBuilder {
    pub fn new(len1: usize, len2: usize) -> Self {
        Self { i1: 0, i2: 0, len1, len2, changes: vec![] }
    }
    pub fn mark(&mut self, s1: usize, s2: usize, e1: usize, e2: usize) {
        if s1 == e1 && s2 == e2 {
            return;
        }
        debug_assert!(self.i1 <= s1 && self.i2 <= s2 && s1 <= e1 && s2 <= e2);
        if self.i1 != s1 || self.i2 != s2 {
            self.changes.push(Range::new(self.i1, s1, self.i2, s2));
        }
        (self.i1, self.i2) = (e1, e2);
    }
    pub fn mark_n(&mut self, s1: usize, s2: usize, n: usize) {
        self.mark(s1, s2, s1 + n, s2 + n);
    }
    pub fn finish(mut self) -> Diff {
        if self.i1 != self.len1 || self.i2 != self.len2 {
            self.changes.push(Range::new(self.i1, self.len1, self.i2, self.len2));
        }
        Diff::new(self.changes, self.len1, self.len2)
    }
}

pub fn diff(a: &[u32], b: &[u32]) -> Result<Diff, TooBig> {
    let pre = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..].iter().rev().zip(b[pre..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (x, y) = (&a[pre..a.len() - suf], &b[pre..b.len() - suf]);
    if x.is_empty() && y.is_empty() {
        return Ok(Diff::new(vec![], a.len(), b.len()));
    }
    let whole = || Ok(Diff::new(vec![Range::new(pre, pre + x.len(), pre, pre + y.len())], a.len(), b.len()));
    if x.is_empty() || y.is_empty() {
        return whole();
    }
    // 只在一侧出现的元素不可能匹配，先剔除以缩小规模。
    let set2: HashSet<u32> = y.iter().copied().collect();
    let idx1: Vec<usize> = (0..x.len()).filter(|&i| set2.contains(&x[i])).collect();
    let set1: HashSet<u32> = idx1.iter().map(|&i| x[i]).collect();
    let idx2: Vec<usize> = (0..y.len()).filter(|&i| set1.contains(&y[i])).collect();
    if idx1.is_empty() && idx2.is_empty() {
        return whole();
    }
    let d1: Vec<u32> = idx1.iter().map(|&i| x[i]).collect();
    let d2: Vec<u32> = idx2.iter().map(|&i| y[i]).collect();
    let (c1, c2) = lcs(&d1, &d2)?;
    // 映射回原下标：未标记为改动的元素按序一一对应。
    let mut builder = ChangeBuilder::new(a.len(), b.len());
    builder.mark_n(0, 0, pre);
    let left = idx1.iter().zip(&c1).filter(|(_, c)| !**c).map(|(i, _)| *i);
    let right = idx2.iter().zip(&c2).filter(|(_, c)| !**c).map(|(i, _)| *i);
    for (i, j) in left.zip(right) {
        builder.mark_n(pre + i, pre + j, 1);
    }
    builder.mark_n(a.len() - suf, b.len() - suf, suf);
    Ok(builder.finish())
}

type Marks = (Vec<bool>, Vec<bool>);

fn lcs(a: &[u32], b: &[u32]) -> Result<Marks, TooBig> {
    let mut m = Myers::new(a, b, (vec![true; a.len()], vec![true; b.len()]));
    if m.run((0, a.len()), (0, b.len()), true).is_ok() {
        return Ok(m.marks);
    }
    let mut p = Patience { a, b, marks: (vec![false; a.len()], vec![false; b.len()]) };
    p.run((0, a.len()), (0, b.len()), 2)?;
    Ok(p.marks)
}

/// 编辑距离上限；测试在未优化构建下运行，用较小的值。
const THRESHOLD: usize = if cfg!(test) { 4000 } else { 20000 };

struct Myers<'a> {
    a: &'a [u32],
    b: &'a [u32],
    fwd: Vec<usize>,
    bwd: Vec<usize>,
    marks: Marks,
}

impl<'a> Myers<'a> {
    fn new(a: &'a [u32], b: &'a [u32], marks: Marks) -> Self {
        Self { a, b, fwd: vec![], bwd: vec![], marks }
    }

    /// 在子区间上执行；`strict` 时超过阈值报错，否则保留未算出部分为整块改动。
    fn run(&mut self, a: (usize, usize), b: (usize, usize), strict: bool) -> Result<(), TooBig> {
        self.marks.0[a.0..a.1].fill(true);
        self.marks.1[b.0..b.1].fill(true);
        let total = a.1 - a.0 + b.1 - b.0;
        if a.0 == a.1 || b.0 == b.1 {
            return Ok(());
        }
        self.fwd = vec![0; total + 2];
        self.bwd = vec![0; total + 2];
        let threshold = THRESHOLD + 10 * (total as f64).sqrt() as usize;
        self.exec(a, b, threshold.min(total), strict)
    }

    fn exec(&mut self, (o0, o1): (usize, usize), (n0, n1): (usize, usize), est: usize, strict: bool) -> Result<(), TooBig> {
        if o0 >= o1 || n0 >= n1 {
            return Ok(());
        }
        let (ol, nl) = (o1 - o0, n1 - n0);
        let (iol, inl) = (ol as isize, nl as isize);
        self.fwd[nl + 1] = 0;
        self.bwd[nl + 1] = 0;
        let half = est.div_ceil(2);
        let odd = (iol - inl) % 2 != 0;
        let mut found: Option<(usize, usize, usize)> = None;
        'outer: for d in 0..=half {
            let di = d as isize;
            let l = (inl + (-di).max(-inl + ((di ^ inl) & 1))) as usize;
            let r = (inl + di.min(iol - ((di ^ iol) & 1))) as usize;
            for k in (l..=r).step_by(2) {
                let mut x = if k == l || (k != r && self.fwd[k - 1] < self.fwd[k + 1]) { self.fwd[k + 1] } else { self.fwd[k - 1] + 1 };
                let y = x + nl - k;
                if x < ol && y < nl {
                    x += self.a[o0 + x..o1].iter().zip(&self.b[n0 + y..n1]).take_while(|(p, q)| p == q).count();
                }
                self.fwd[k] = x;
            }
            if odd {
                for k in (l..=r).step_by(2) {
                    let ki = k as isize;
                    if iol - (di - 1) <= ki && ki < iol + di && self.fwd[k] + self.bwd[nl + ol - k] >= ol {
                        found = Some((self.fwd[k], k, 2 * d - 1));
                        break 'outer;
                    }
                }
            }
            for k in (l..=r).step_by(2) {
                let mut x = if k == l || (k != r && self.bwd[k - 1] < self.bwd[k + 1]) { self.bwd[k + 1] } else { self.bwd[k - 1] + 1 };
                let y = x + nl - k;
                if x < ol && y < nl {
                    x += self.a[o0..o1 - x].iter().rev().zip(self.b[n0..n1 - y].iter().rev()).take_while(|(p, q)| p == q).count();
                }
                self.bwd[k] = x;
            }
            if !odd {
                for k in (l..=r).step_by(2) {
                    let ki = k as isize;
                    if iol - di <= ki && ki <= iol + di && self.fwd[ol + nl - k] + self.bwd[k] >= ol {
                        found = Some((ol - self.bwd[k], ol + nl - k, 2 * d));
                        break 'outer;
                    }
                }
            }
        }
        match found {
            Some((x, k, td)) if td > 1 => {
                let y = x + nl - k;
                let first = td.div_ceil(2);
                if x > 0 && y > 0 {
                    self.exec((o0, o0 + x), (n0, n0 + y), first, strict)?;
                }
                if o0 + x < o1 && n0 + y < n1 {
                    self.exec((o0 + x, o1), (n0 + y, n1), td - first, strict)?;
                }
                Ok(())
            }
            Some(_) => {
                let (mut x, mut y) = (o0, n0);
                while x < o1 && y < n1 {
                    if self.a[x] == self.b[y] {
                        self.marks.0[x] = false;
                        self.marks.1[y] = false;
                        x += 1;
                        y += 1;
                    } else if ol > nl {
                        x += 1;
                    } else {
                        y += 1;
                    }
                }
                Ok(())
            }
            None if strict => Err(TooBig),
            None => Ok(()),
        }
    }
}

struct Patience<'a> {
    a: &'a [u32],
    b: &'a [u32],
    marks: Marks,
}

impl Patience<'_> {
    fn run(&mut self, (mut a0, mut a1): (usize, usize), (mut b0, mut b1): (usize, usize), mut check: i32) -> Result<(), TooBig> {
        if a0 < a1 && b0 < b1 {
            let n = self.a[a0..a1].iter().zip(&self.b[b0..b1]).take_while(|(x, y)| x == y).count();
            a0 += n;
            b0 += n;
            let n = self.a[a0..a1].iter().rev().zip(self.b[b0..b1].iter().rev()).take_while(|(x, y)| x == y).count();
            a1 -= n;
            b1 -= n;
        }
        if a0 == a1 || b0 == b1 {
            self.marks.0[a0..a1].fill(true);
            self.marks.1[b0..b1].fill(true);
            return Ok(());
        }
        if check == 0 {
            self.check_reduction(a1 - a0, b1 - b0)?;
        }
        check = (check - 1).max(-1);
        let anchors = unique_lcs(&self.a[a0..a1], &self.b[b0..b1]);
        if anchors.is_empty() {
            if check >= 0 {
                self.check_reduction(a1 - a0, b1 - b0)?;
            }
            let mut m = Myers::new(self.a, self.b, std::mem::take(&mut self.marks));
            let r = m.run((a0, a1), (b0, b1), false);
            self.marks = m.marks;
            return r;
        }
        let (mut x, mut y) = (a0, b0);
        for (i, j) in anchors {
            self.run((x, a0 + i), (y, b0 + j), check)?;
            (x, y) = (a0 + i + 1, b0 + j + 1);
        }
        self.run((x, a1), (y, b1), check)
    }

    /// 前两层拆分后规模仍过半，说明 Patience 也救不了。
    fn check_reduction(&self, n1: usize, n2: usize) -> Result<(), TooBig> {
        if n1 * 2 < self.a.len() || n2 * 2 < self.b.len() {
            Ok(())
        } else {
            Err(TooBig)
        }
    }
}

/// 两侧各只出现一次的元素的最长递增匹配。
fn unique_lcs(a: &[u32], b: &[u32]) -> Vec<(usize, usize)> {
    let mut map: HashMap<u32, (u32, u32, usize)> = HashMap::with_capacity(a.len());
    for x in a {
        map.entry(*x).or_default().0 += 1;
    }
    for (j, x) in b.iter().enumerate() {
        if let Some(e) = map.get_mut(x) {
            e.1 += 1;
            e.2 = j;
        }
    }
    let mut tails: Vec<(usize, usize)> = vec![];
    let mut prev = vec![usize::MAX; a.len()];
    let mut to = vec![0; a.len()];
    for (i, x) in a.iter().enumerate() {
        let (n1, n2, j) = map[x];
        if n1 != 1 || n2 != 1 {
            continue;
        }
        let p = tails.partition_point(|t| t.0 < j);
        if p > 0 {
            prev[i] = tails[p - 1].1;
        }
        to[i] = j;
        if p == tails.len() {
            tails.push((j, i));
        } else {
            tails[p] = (j, i);
        }
    }
    let mut out = vec![];
    let mut cur = tails.last().map_or(usize::MAX, |t| t.1);
    while cur != usize::MAX {
        out.push((cur, to[cur]));
        cur = prev[cur];
    }
    out.reverse();
    out
}
