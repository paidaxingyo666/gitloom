//! 行片段：行级比较结果、行内差异、相邻块合并与空白块裁剪。
use super::chars::{equal_texts, equals_ignore_ws, to_u16, MergeRange, Policy, Range};
use super::lcs::{Diff, TooBig};
use super::merge::{self, ChangeKind, MergeType, BASE, LEFT, RIGHT};
use super::{by_char, by_line, by_word};

/// 连续这么多块过大后不再尝试行内比较。
const MAX_BAD_LINES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Inner {
    None,
    Words,
    Chars,
}

/// 按 `\n` 分行的偏移表；空文本为 1 行，末尾换行会多出一个空行。
pub struct Offsets {
    starts: Vec<usize>,
    len: usize,
}

impl Offsets {
    pub fn new(t: &[u16]) -> Self {
        let mut starts = vec![0];
        starts.extend(t.iter().enumerate().filter(|(_, c)| **c == 10).map(|(i, _)| i + 1));
        Self { starts, len: t.len() }
    }
    /// 行区间对应的文本区间，含行尾换行；空区间取该行起点。
    pub fn range(&self, s: usize, e: usize) -> (usize, usize) {
        let at = |i: usize| self.starts.get(i).copied().unwrap_or(self.len);
        (at(s), at(e))
    }
    /// 不含最后一行的换行。
    pub fn content(&self, s: usize, e: usize) -> (usize, usize) {
        let (a, b) = self.range(s, e);
        (a, if s < e && e < self.starts.len() { b - 1 } else { b })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fragment {
    pub lines: Range,
    pub offsets: Range,
    /// None 表示整块改动；空列表表示在当前策略下相等。
    pub inner: Option<Vec<Range>>,
}

impl Fragment {
    fn new(lines: Range, offsets: Range, inner: Option<Vec<Range>>) -> Self {
        let whole = Range::new(0, offsets.e1 - offsets.s1, 0, offsets.e2 - offsets.s2);
        // 行内差异恰好覆盖整块时没有额外信息。
        Self { lines, offsets, inner: inner.filter(|v| v.as_slice() != [whole]) }
    }
}

pub fn compare_lines(t1: &[u16], t2: &[u16], policy: Policy) -> Result<Diff, TooBig> {
    let (l1, l2) = (by_line::split(t1), by_line::split(t2));
    let [a, b] = by_line::intern([&l1, &l2], policy);
    by_line::compare(&a, &b, policy)
}

pub fn compare(t1: &[u16], t2: &[u16], policy: Policy, inner: Inner, squash: bool, trim: bool) -> Result<Vec<Fragment>, TooBig> {
    let d = compare_lines(t1, t2, policy)?;
    let (o1, o2) = (Offsets::new(t1), Offsets::new(t2));
    let mut out = vec![];
    let mut bad = 0;
    for r in &d.changes {
        let ((s1, e1), (s2, e2)) = (o1.range(r.s1, r.e1), o2.range(r.s2, r.e2));
        let f = Fragment::new(*r, Range::new(s1, e1, s2, e2), None);
        match inner_fragments(&f, t1, t2, policy, inner, bad < MAX_BAD_LINES) {
            Ok(v) => out.extend(v),
            Err(TooBig) => {
                bad += 1;
                out.push(f);
            }
        }
    }
    Ok(process_blocks(out, t1, t2, policy, squash, trim))
}

fn inner_fragments(f: &Fragment, t1: &[u16], t2: &[u16], policy: Policy, inner: Inner, try_inner: bool) -> Result<Vec<Fragment>, TooBig> {
    let (l, o) = (f.lines, f.offsets);
    let (s1, s2) = (&t1[o.s1..o.e1], &t2[o.s2..o.e2]);
    if inner == Inner::None {
        return Ok(vec![f.clone()]);
    }
    if l.s1 == l.e1 || l.s2 == l.e2 {
        let v = equal_texts(s1, s2, policy).then(Vec::new);
        return Ok(vec![Fragment::new(l, o, v)]);
    }
    if !try_inner {
        return Ok(vec![f.clone()]);
    }
    if inner == Inner::Chars {
        let d = match policy {
            Policy::Default => by_char::compare_two_step(s1, s2)?,
            Policy::Trim => by_char::compare_trim(s1, s2)?,
            Policy::Ignore => by_char::compare_ignore_ws(s1, s2)?,
        };
        return Ok(vec![Fragment::new(l, o, Some(d.changes))]);
    }
    let blocks = by_word::compare_and_split(s1, s2, policy)?;
    let n = blocks.len();
    let (mut a, mut b) = (l.s1, l.s2);
    let it = blocks.into_iter().enumerate().map(|(i, block)| {
        // 最后一块直接收到片段末尾，避免末行没有换行时少算一行。
        let (ea, eb) = if i + 1 == n { (l.e1, l.e2) } else { (a + block.newlines.0, b + block.newlines.1) };
        let p = block.offsets;
        let offsets = Range::new(p.s1 + o.s1, p.e1 + o.s1, p.s2 + o.s2, p.e2 + o.s2);
        let f = Fragment::new(Range::new(a, ea, b, eb), offsets, Some(block.fragments));
        (a, b) = (ea, eb);
        f
    });
    Ok(it.collect())
}

fn process_blocks(list: Vec<Fragment>, t1: &[u16], t2: &[u16], policy: Policy, squash: bool, trim: bool) -> Vec<Fragment> {
    if !squash && !trim {
        return list;
    }
    let touching = |a: &Fragment, b: &Fragment| (a.lines.e1, a.lines.e2, a.offsets.e1, a.offsets.e2) == (b.lines.s1, b.lines.s2, b.offsets.s1, b.offsets.s2);
    let blank = |f: &Fragment| {
        let o = f.offsets;
        f.inner.as_ref().is_some_and(Vec::is_empty) || equals_ignore_ws(&t1[o.s1..o.e1], &t2[o.s2..o.e2])
    };
    let mut out = vec![];
    for group in list.chunk_by(touching) {
        let mut g = group;
        if trim && policy == Policy::Ignore {
            while g.first().is_some_and(blank) {
                g = &g[1..];
            }
            while g.last().is_some_and(blank) {
                g = &g[..g.len() - 1];
            }
        }
        match g {
            [] => {}
            [one] => out.push(one.clone()),
            _ if squash => out.push(join(g)),
            _ => out.extend_from_slice(g),
        }
    }
    out
}

fn join(g: &[Fragment]) -> Fragment {
    let (first, last) = (&g[0], &g[g.len() - 1]);
    let cat = |a: Range, b: Range| Range::new(a.s1, b.e1, a.s2, b.e2);
    let mut inner: Vec<Range> = vec![];
    for f in g {
        let (d1, d2) = (f.offsets.s1 - first.offsets.s1, f.offsets.s2 - first.offsets.s2);
        let whole = [Range::new(0, f.offsets.e1 - f.offsets.s1, 0, f.offsets.e2 - f.offsets.s2)];
        for r in f.inner.as_deref().unwrap_or(&whole) {
            let r = Range::new(r.s1 + d1, r.e1 + d1, r.s2 + d2, r.e2 + d2);
            match inner.last_mut() {
                Some(p) if p.e1 == r.s1 && p.e2 == r.s2 => (p.e1, p.e2) = (r.e1, r.e2),
                _ => inner.push(r),
            }
        }
    }
    Fragment::new(cat(first.lines, last.lines), cat(first.offsets, last.offsets), Some(inner))
}

/// 三方块；`inner` 依次为 left/base/right 内的改动区间。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk3 {
    pub range: MergeRange,
    pub ty: MergeType,
    pub inner: Option<[Vec<(usize, usize)>; 3]>,
}

pub fn compare3(texts: [&str; 3], policy: Policy, words: bool) -> Result<Vec<Chunk3>, TooBig> {
    let t = texts.map(to_u16);
    let lines = [0, 1, 2].map(|i| by_line::split(&t[i]));
    let offs = [0, 1, 2].map(|i| Offsets::new(&t[i]));
    let [l, b, r] = by_line::intern([&lines[0], &lines[1], &lines[2]], policy);
    let part = |r: &MergeRange, s: usize| &lines[s][r.s[s]..r.e[s]];
    let text = |r: &MergeRange, s: usize, newline: bool| {
        let (x, y) = if newline { offs[s].range(r.s[s], r.e[s]) } else { offs[s].content(r.s[s], r.e[s]) };
        &t[s][x..y]
    };
    let mut out = vec![];
    for r in by_line::compare3(&l, &b, &r, policy, true)? {
        let equal = |x: usize, y: usize, strict: bool| merge::lines_equal(part(&r, x), part(&r, y), if strict { Policy::Default } else { policy });
        let ty = merge::merge_type(&r, &equal, &|| merge::try_resolve(text(&r, LEFT, false), text(&r, BASE, false), text(&r, RIGHT, false)).is_some());
        if !ty.left && !ty.right {
            continue;
        }
        let inner = if words {
            let pick = |s: usize, changed: bool| (changed && r.len(s) > 0).then(|| text(&r, s, false));
            match inner3([pick(LEFT, ty.left), pick(BASE, true), pick(RIGHT, ty.right)], policy) {
                Ok(v) => v,
                Err(TooBig) => None,
            }
        } else {
            None
        };
        out.push(Chunk3 { range: r, ty, inner });
    }
    debug_assert!(out.iter().all(|c| c.ty.kind != ChangeKind::Conflict || (c.ty.left && c.ty.right)));
    Ok(out)
}

type Inner3 = Option<[Vec<(usize, usize)>; 3]>;

fn inner3(c: [Option<&[u16]>; 3], policy: Policy) -> Result<Inner3, TooBig> {
    let or = |i: usize| c[i].unwrap_or(&[]);
    if policy == Policy::Ignore && equals_ignore_ws(or(0), or(1)) && equals_ignore_ws(or(0), or(2)) {
        return Ok(Some(Default::default()));
    }
    let cmp = |a: &[u16], b: &[u16]| -> Result<(Vec<_>, Vec<_>), TooBig> { Ok(by_word::compare(a, b, policy)?.iter().map(|r| ((r.s1, r.e1), (r.s2, r.e2))).unzip()) };
    Ok(match c {
        [Some(l), Some(b), Some(r)] => {
            let (mut base, left) = cmp(b, l)?;
            let (base2, right) = cmp(b, r)?;
            base.extend(base2);
            Some([left, base, right])
        }
        [Some(l), Some(b), None] => {
            let (x, y) = cmp(l, b)?;
            Some([x, y, vec![]])
        }
        [Some(l), None, Some(r)] => {
            let (x, y) = cmp(l, r)?;
            Some([x, vec![], y])
        }
        [None, Some(b), Some(r)] => {
            let (x, y) = cmp(b, r)?;
            Some([vec![], x, y])
        }
        _ => None,
    })
}
