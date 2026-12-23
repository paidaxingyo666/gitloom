//! 三方比较：由两组“基准 → 某侧”的差异合成三方块，并判定块类型、尝试自动解决冲突。
use super::by_word;
use super::chars::{equal_texts, MergeRange, Policy, Range};
use super::lcs::{Diff, TooBig};

/// 仅当下标三元组内容真正相同时返回 true。
pub type Same<'a> = &'a dyn Fn(usize, usize, usize) -> bool;

/// `d1`、`d2` 的左侧均为基准。`same` 存在时额外输出“策略相等但内容不同”的块。
pub fn build(d1: &Diff, d2: &Diff, same: Option<Same>) -> Vec<MergeRange> {
    let (u1, u2) = (d1.unchanged(), d2.unchanged());
    let mut b = Builder { out: vec![], idx: [0; 3], tail: [0; 3], same };
    let (mut i, mut j) = (0, 0);
    while i < u1.len() && j < u2.len() {
        let (x, y): (Range, Range) = (u1[i], u2[j]);
        if x.e1 <= y.s1 {
            i += 1;
            continue;
        }
        if y.e1 <= x.s1 {
            j += 1;
            continue;
        }
        let s = x.s1.max(y.s1);
        let n = x.e1.min(y.e1) - s;
        b.equal([x.s2 + s - x.s1, s, y.s2 + s - y.s1], n);
        if x.e1 <= y.e1 {
            i += 1;
        } else {
            j += 1;
        }
    }
    b.change([d1.len2, d1.len1, d2.len2]);
    b.out
}

struct Builder<'a> {
    out: Vec<MergeRange>,
    idx: [usize; 3],
    /// 上一个改动块的结尾，即当前未改动段的起点。
    tail: [usize; 3],
    same: Option<Same<'a>>,
}

impl Builder<'_> {
    fn equal(&mut self, s: [usize; 3], n: usize) {
        self.change(s);
        self.idx = s.map(|v| v + n);
    }
    fn change(&mut self, end: [usize; 3]) {
        if let Some(same) = self.same {
            let s = self.tail;
            let n = self.idx[1] - s[1];
            let mut first = None;
            for i in 0..=n {
                let ignored = i < n && !same(s[0] + i, s[1] + i, s[2] + i);
                match (ignored, first) {
                    (true, None) => first = Some(i),
                    (false, Some(f)) => {
                        self.push(s.map(|v| v + f), s.map(|v| v + i));
                        first = None;
                    }
                    _ => {}
                }
            }
        }
        self.push(self.idx, end);
        self.tail = end;
    }
    fn push(&mut self, s: [usize; 3], e: [usize; 3]) {
        if s != e {
            self.out.push(MergeRange { s, e });
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Inserted,
    Deleted,
    Modified,
    Conflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergeType {
    pub kind: ChangeKind,
    pub left: bool,
    pub right: bool,
    pub resolvable: bool,
}

pub const LEFT: usize = 0;
pub const BASE: usize = 1;
pub const RIGHT: usize = 2;

/// `equal(a, b, 严格)`：两侧内容是否相等；严格指逐字比较。
pub fn merge_type(r: &MergeRange, equal: &dyn Fn(usize, usize, bool) -> bool, resolve: &dyn Fn() -> bool) -> MergeType {
    use ChangeKind::*;
    let t = |kind, left, right| MergeType { kind, left, right, resolvable: false };
    let empty = |s: usize| r.len(s) == 0;
    if empty(BASE) {
        return match (empty(LEFT), empty(RIGHT)) {
            (true, _) => t(Inserted, false, true),
            (_, true) => t(Inserted, true, false),
            _ if equal(LEFT, RIGHT, false) => t(Inserted, true, true),
            _ => t(Conflict, true, true),
        };
    }
    if empty(LEFT) && empty(RIGHT) {
        return t(Deleted, true, true);
    }
    match (equal(BASE, LEFT, false), equal(BASE, RIGHT, false)) {
        (true, true) => t(Modified, !equal(BASE, LEFT, true), !equal(BASE, RIGHT, true)),
        (true, false) => t(if empty(RIGHT) { Deleted } else { Modified }, false, true),
        (false, true) => t(if empty(LEFT) { Deleted } else { Modified }, true, false),
        _ if equal(LEFT, RIGHT, false) => t(Modified, true, true),
        _ => MergeType { resolvable: !empty(LEFT) && !empty(RIGHT) && resolve(), ..t(Conflict, true, true) },
    }
}

/// 逐行比较两段行内容；行数不同即不等。
pub fn lines_equal(a: &[&[u16]], b: &[&[u16]], p: Policy) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| equal_texts(x, y, p))
}

/// 尝试按词自动合并一个冲突块；存在真冲突或差异过大时返回 None。
pub fn try_resolve(left: &[u16], base: &[u16], right: &[u16]) -> Option<Vec<u16>> {
    let t = [left, base, right];
    match simple_resolve(t, Policy::Default) {
        Ok(Some(r)) => Some(r),
        Ok(None) => simple_resolve(t, Policy::Ignore).ok().flatten(),
        Err(TooBig) => None,
    }
}

fn simple_resolve(t: [&[u16]; 3], policy: Policy) -> Result<Option<Vec<u16>>, TooBig> {
    let mut out = vec![];
    let mut last = [0; 3];
    let part = |r: &MergeRange, s: usize| &t[s][r.s[s]..r.e[s]];
    let kind = |r: &MergeRange, p: Policy| merge_type(r, &|a, b, strict| equal_texts(part(r, a), part(r, b), if strict { Policy::Default } else { p }), &|| false);
    // 未改动段可能含被忽略的空白改动，按逐字比较取改动的一侧。
    let append_base = |r: MergeRange, out: &mut Vec<u16>| {
        if r.is_empty() {
            return;
        }
        let k = kind(&r, Policy::Default);
        out.extend_from_slice(part(&r, if k.left { LEFT } else if k.right { RIGHT } else { BASE }));
    };
    for f in by_word::compare3(t, policy)? {
        append_base(MergeRange { s: last, e: f.s }, &mut out);
        last = f.e;
        let k = kind(&f, policy);
        if k.kind == ChangeKind::Conflict {
            return Ok(None);
        }
        out.extend_from_slice(part(&f, if k.left { LEFT } else { RIGHT }));
    }
    append_base(MergeRange { s: last, e: t.map(|x| x.len()) }, &mut out);
    Ok(Some(out))
}
