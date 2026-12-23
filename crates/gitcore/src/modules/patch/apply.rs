//! 把 hunk 应用到文本：先严格匹配，失败后容错定位。
//! 移植自 `PlainSimplePatchApplier` 与 `GenericPatchApplier`，行区间沿用原实现的闭区间 `[start, end]`。
use super::{PatchHunk, PatchLine};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Success,
    AlreadyApplied,
    /// 所有 hunk 都有着落，但其中一部分原本就已应用。
    Partial,
    Failure,
}

const MAX_WALK: isize = 1000;

pub fn apply(text: &str, hunks: &[PatchHunk]) -> (Option<String>, Status) {
    match locate(text, hunks) {
        // 只差末尾换行的补丁在已应用的文件上也能严格匹配，但结果没有变化。
        (Some(t), Status::Success) if t == text && !hunks.is_empty() => (Some(t), Status::AlreadyApplied),
        r => r,
    }
}

fn locate(text: &str, hunks: &[PatchHunk]) -> (Option<String>, Status) {
    if let Some(t) = strict(text, hunks) {
        return (Some(t), Status::Success);
    }
    let Some(mut g) = Generic::new(text, hunks) else { return (None, Status::Failure) };
    if g.execute().is_none() || !g.not_exact.is_empty() {
        return (None, Status::Failure);
    }
    match g.after() {
        Some(t) => (Some(t), g.status()),
        None => (None, Status::Failure),
    }
}

/// 补丁对不上又没有基准时的三方合并输入 `(base, patched)`：每个块放到内容最相近的位置，
/// base 在该处是补丁之前的内容，patched 是之后的内容。这样只有本地改动过的行才成为冲突。
pub fn guess_sides(text: &str, hunks: &[PatchHunk]) -> (String, String) {
    let newline = text.ends_with('\n');
    let mut lines: Vec<&str> = text.split('\n').collect();
    if newline || text.is_empty() {
        lines.pop();
    }
    let (mut base, mut patched): (Vec<&str>, Vec<&str>) = (vec![], vec![]);
    let (mut at, mut shift) = (0, 0isize);
    for h in hunks {
        let side = |old: bool| -> Vec<&str> {
            let keep = h.lines.iter().filter(|l| !matches!((l, old), (PatchLine::Add(_), true) | (PatchLine::Remove(_), false)));
            keep.map(|(PatchLine::Context(t) | PatchLine::Remove(t) | PatchLine::Add(t))| t.as_str()).collect()
        };
        let before = side(true);
        let expected = (h.old_start as isize + shift).clamp(at as isize, lines.len() as isize) as usize;
        let score = |s: usize| before.iter().zip(&lines[s..]).filter(|(a, b)| a == b && !a.trim().is_empty()).count();
        let found = (at..lines.len()).map(|s| (score(s), s)).filter(|x| x.0 > 0).max_by_key(|(n, s)| (*n, std::cmp::Reverse(s.abs_diff(expected))));
        let (start, end) = found.map_or((expected, expected), |(_, s)| (s, (s + before.len()).min(lines.len())));
        if found.is_some() {
            shift = start as isize - h.old_start as isize;
        }
        for (out, block) in [(&mut base, before), (&mut patched, side(false))] {
            out.extend(&lines[at..start]);
            out.extend(block);
        }
        at = end;
    }
    let [base, patched] = [base, patched].map(|mut v| {
        v.extend(&lines[at..]);
        v.join("\n") + if newline && !v.is_empty() { "\n" } else { "" }
    });
    (base, patched)
}

/// 前若干个 hunk 中能在附近找到上下文的个数，用于在同名文件中挑选目标。
pub fn weight_context(text: &str, hunks: &[PatchHunk]) -> usize {
    let Some(mut g) = Generic::new(text, hunks) else { return 0 };
    let mut n = 0;
    for h in hunks.iter().flat_map(SplitHunk::read).map(|h| h.with_all_context()).filter(|h| !h.is_insertion()).take(5) {
        n += (g.partial(&h, 100, None) == Some(true)) as usize;
    }
    n
}

fn strict(text: &str, hunks: &[PatchHunk]) -> Option<String> {
    if hunks.is_empty() {
        return Some(text.to_string());
    }
    let base: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<&str> = Vec::with_capacity(base.len());
    let mut at = 0;
    for h in hunks {
        let end = h.old_start + h.old_lines;
        if h.old_start < at || end > base.len() {
            return None;
        }
        out.extend_from_slice(&base[at..h.old_start]);
        if out.len() != h.new_start {
            return None;
        }
        let mut i = h.old_start;
        for l in &h.lines {
            let (PatchLine::Context(t) | PatchLine::Remove(t) | PatchLine::Add(t)) = l;
            if !matches!(l, PatchLine::Add(_)) {
                if i >= end || base[i] != t {
                    return None;
                }
                i += 1;
            }
            if !matches!(l, PatchLine::Remove(_)) {
                out.push(t);
            }
        }
        if i != end || out.len() != h.new_start + h.new_lines {
            return None;
        }
        at = end;
    }
    // 补丁触及文件末行时，末尾换行由补丁决定；否则保留原样。
    let last = hunks.last()?;
    let has_old = last.lines.iter().any(|l| !matches!(l, PatchLine::Add(_)));
    let has_new = last.lines.iter().any(|l| !matches!(l, PatchLine::Remove(_)));
    let touches_end = if has_old {
        (!last.old_no_newline && at + 1 == base.len() && base[at].is_empty()) || (last.old_no_newline && at == base.len())
    } else {
        (at == 0 && text.is_empty()) || (last.new_no_newline && at + 1 == base.len() && base[at].is_empty())
    };
    if touches_end {
        // hunk 没有新行时，新的末行是原来的中间行，本来就带换行。
        let no_newline = has_new && last.new_no_newline;
        let mut s = out.join("\n");
        if !no_newline && !out.is_empty() {
            s.push('\n');
        }
        return Some(s);
    }
    // 未触及末行却声明“没有换行”，说明与当前文件末尾不符。
    if last.old_no_newline && has_old {
        return None;
    }
    // 有上下文而末尾没有，说明原本改到文件末尾；现在后面还有内容，可能是这个块已经应用过。
    if is_tail(last) {
        return None;
    }
    out.extend_from_slice(&base[at..]);
    Some(out.join("\n"))
}

/// 块原本位于文件末尾。`-U0` 的补丁没有任何上下文，无从判断；上下文也可能只在两处改动之间。
fn is_tail(h: &PatchHunk) -> bool {
    h.lines.iter().any(|l| matches!(l, PatchLine::Context(_))) && !matches!(h.lines.last(), Some(PatchLine::Context(_)))
}

#[derive(Debug, Clone, Default)]
struct Step {
    before: Vec<String>,
    after: Vec<String>,
    tail: bool,
    /// 旧/新侧必须正好落在没有换行的文件末尾。
    eof: (bool, bool),
}

#[derive(Debug, Clone)]
struct SplitHunk {
    start: isize,
    context_before: Vec<String>,
    steps: Vec<Step>,
    context_after: Vec<String>,
}

impl SplitHunk {
    /// 以上下文为界切成最小的块；相邻两块共用中间的上下文。
    fn read(h: &PatchHunk) -> Vec<SplitHunk> {
        let mut out = vec![];
        let mut i = 0;
        let mut inherited: Vec<String> = vec![];
        let mut added = 0;
        while i < h.lines.len() {
            let start = h.old_start as isize + i as isize - inherited.len() as isize - added;
            let mut s = SplitHunk { start, context_before: std::mem::take(&mut inherited), steps: vec![], context_after: vec![] };
            while let Some(PatchLine::Context(t)) = h.lines.get(i) {
                s.context_before.push(t.clone());
                i += 1;
            }
            let add_first = matches!(h.lines.get(i), Some(PatchLine::Add(_)));
            let mut cur = Step::default();
            loop {
                match h.lines.get(i) {
                    Some(PatchLine::Add(t)) => {
                        if add_first && !cur.before.is_empty() {
                            s.steps.push(std::mem::take(&mut cur));
                        }
                        cur.after.push(t.clone());
                        added += 1;
                    }
                    Some(PatchLine::Remove(t)) => {
                        if !add_first && !cur.after.is_empty() {
                            s.steps.push(std::mem::take(&mut cur));
                        }
                        cur.before.push(t.clone());
                    }
                    _ => break,
                }
                i += 1;
            }
            if !cur.before.is_empty() || !cur.after.is_empty() {
                s.steps.push(cur);
            }
            while let Some(PatchLine::Context(t)) = h.lines.get(i) {
                s.context_after.push(t.clone());
                i += 1;
            }
            inherited = s.context_after.clone();
            if i == h.lines.len() && s.context_after.is_empty() {
                if let Some(l) = s.steps.last_mut() {
                    l.eof = (h.old_no_newline, h.new_no_newline);
                    l.tail = is_tail(h);
                }
            }
            if !s.steps.is_empty() {
                out.push(s);
            }
        }
        out
    }

    fn is_insertion(&self) -> bool {
        self.steps.len() == 1 && self.steps[0].before.is_empty()
    }

    fn after_all(&self) -> Vec<String> {
        self.steps.iter().flat_map(|s| s.after.iter().cloned()).collect()
    }

    /// 上下文并入首尾步骤后的等价块。
    fn with_all_context(&self) -> SplitHunk {
        let mut c = SplitHunk { start: self.start, context_before: vec![], steps: self.steps.clone(), context_after: vec![] };
        if let Some(f) = c.steps.first_mut() {
            f.before.splice(0..0, self.context_before.iter().cloned());
            f.after.splice(0..0, self.context_before.iter().cloned());
        }
        if let Some(l) = c.steps.last_mut() {
            l.before.extend(self.context_after.iter().cloned());
            l.after.extend(self.context_after.iter().cloned());
        }
        c
    }

    fn take_before(&mut self) -> bool {
        let Some(l) = self.context_before.pop() else { return false };
        self.steps[0].before.insert(0, l.clone());
        self.steps[0].after.insert(0, l);
        true
    }

    fn take_after(&mut self) -> bool {
        if self.context_after.is_empty() {
            return false;
        }
        let l = self.context_after.remove(0);
        if let Some(s) = self.steps.last_mut() {
            s.before.push(l.clone());
            s.after.push(l);
        }
        true
    }

    /// 纯插入/纯删除的首尾步骤各借一行上下文，否则无从定位。
    fn complement(&mut self) {
        let empty = |s: &Step| s.before.is_empty() || s.after.is_empty();
        let (first, last) = (empty(&self.steps[0]), empty(&self.steps[self.steps.len() - 1]));
        if first {
            self.take_before();
        }
        if last {
            self.take_after();
        }
    }
}

struct Applied {
    lines: Vec<String>,
    already: bool,
}

/// 用第一步的首行寻找落点。
struct Probe {
    line: String,
    before: bool,
}

struct Point {
    distance: usize,
    context_distance: usize,
    common: isize,
    already: bool,
    range: (isize, isize),
}

impl Point {
    fn better(&self, o: &Point) -> bool {
        if self.common <= 1 && o.common > 1 {
            return false;
        }
        if o.common <= 1 && self.common > 1 {
            return true;
        }
        self.distance < o.distance || (self.distance == 0 && o.distance == 0 && self.context_distance < o.context_distance)
    }
    fn ideal(&self) -> bool {
        self.distance == 0 && self.context_distance == 0
    }
}

struct Generic {
    lines: Vec<String>,
    ends_with_newline: bool,
    suppress_newline: bool,
    /// 起始行 → (结束行, 替换内容)。结束行可小于起始行，表示重复输出其间的行。
    changes: BTreeMap<isize, (isize, Applied)>,
    had_already: bool,
    /// 内部状态自相矛盾（区间重叠等），结果不可信。
    broken: bool,
    not_exact: Vec<SplitHunk>,
    not_bound: Vec<SplitHunk>,
}

impl Generic {
    fn new(text: &str, hunks: &[PatchHunk]) -> Option<Self> {
        let mut lines: Vec<String> = text.split('\n').map(String::from).collect();
        if lines.last().is_some_and(|l| l.is_empty()) {
            lines.pop();
        }
        Some(Self {
            lines,
            ends_with_newline: text.ends_with('\n'),
            suppress_newline: hunks.last()?.new_no_newline,
            changes: BTreeMap::new(),
            had_already: false,
            broken: false,
            not_exact: hunks.iter().flat_map(SplitHunk::read).collect(),
            not_bound: vec![],
        })
    }

    fn len(&self) -> isize {
        self.lines.len() as isize
    }

    fn line(&self, i: isize) -> Option<&str> {
        usize::try_from(i).ok().and_then(|i| self.lines.get(i)).map(String::as_str)
    }

    fn status(&self) -> Status {
        let real = self.changes.values().any(|c| !c.1.already);
        let already = self.had_already || self.changes.values().any(|c| c.1.already);
        match (already, real) {
            (true, false) => Status::AlreadyApplied,
            (true, true) => Status::Partial,
            _ => Status::Success,
        }
    }

    /// 返回 None 表示内部出错。未能定位的块留在 `not_exact`。
    fn execute(&mut self) -> Option<()> {
        let mut rest = vec![];
        for h in std::mem::take(&mut self.not_exact) {
            if !self.exact(&h.with_all_context(), &h)? {
                rest.push(h);
            }
        }
        let mut third = vec![];
        for h in rest {
            let copy = h.with_all_context();
            if copy.is_insertion() || !self.partial(&copy, MAX_WALK, Some(&h))? {
                third.push(h);
            }
        }
        for mut h in third {
            let original = h.clone();
            h.complement();
            if h.is_insertion() || !self.partial(&h, MAX_WALK, Some(&original))? {
                self.not_exact.push(h);
            }
        }
        (!self.broken).then_some(())
    }

    /// 在补丁声明的位置逐步比较；每一步允许已是应用后的样子。
    fn exact(&mut self, h: &SplitHunk, original: &SplitHunk) -> Option<bool> {
        if h.is_insertion() {
            let empty = self.lines.is_empty() || (self.lines.len() == 1 && self.lines[0].trim().is_empty());
            if empty {
                self.not_bound.push(h.clone());
            }
            return Some(empty);
        }
        let mut n = 0;
        let mut already = false;
        for s in &h.steps {
            if self.len() <= h.start {
                return Some(false);
            }
            if s.before.is_empty() {
                continue;
            }
            let (d, before) = self.match_step(h.start + n, s, false);
            // 没有上下文的纯删除对不上原文时，“应用后的样子”是空的，不能据此认定已应用。
            if d > 0 || (!before && h.steps.iter().all(|s| s.after.is_empty())) {
                return Some(false);
            }
            already |= !before;
            n += if before { s.before.len() } else { s.after.len() } as isize;
        }
        self.put((h.start, h.start + n - 1), Some(original), h.after_all(), already)?;
        Some(true)
    }

    /// 从 `start` 向下首尾连续比较，返回未匹配的行数。
    fn distance(&self, start: isize, side: &[String]) -> usize {
        side.len() - side.iter().enumerate().take_while(|(i, l)| self.line(start + *i as isize) == Some(l)).count()
    }

    /// 比较一步的某一侧。`eof` 限定的一侧若不在文件末尾，视为多一行不匹配，
    /// 否则“补上末尾换行”之类的补丁会在已应用的文件上重复应用。
    fn side_distance(&self, at: isize, s: &Step, before: bool) -> usize {
        let side = if before { &s.before } else { &s.after };
        let at_end = at + side.len() as isize == self.len() && !self.ends_with_newline;
        self.distance(at, side) + ((if before { s.eof.0 } else { s.eof.1 }) && !side.is_empty() && !at_end) as usize
    }

    fn distance_back(&self, start: isize, side: &[String]) -> usize {
        side.len() - side.iter().rev().enumerate().take_while(|(i, l)| self.line(start - *i as isize) == Some(l)).count()
    }

    /// 在文件末尾追加的行已经在那里了。旧内容是新内容的开头，两侧都对得上，只看旧侧会再追加一遍。
    fn appended(&self, at: isize, s: &Step) -> bool {
        s.tail && s.after.len() > s.before.len() && s.after.starts_with(&s.before) && self.side_distance(at, s, false) == 0
    }

    fn match_step(&self, at: isize, s: &Step, mismatch: bool) -> (usize, bool) {
        if self.appended(at, s) {
            return (0, false);
        }
        let (b, a) = (self.side_distance(at, s, true), self.side_distance(at, s, false));
        if !mismatch {
            return if b > 0 && a == 0 { (0, false) } else { (b, true) };
        }
        let (cb, ca) = (s.before.len().saturating_sub(b), s.after.len().saturating_sub(a));
        let use_after = if cb > 0 && ca > 0 {
            (cb == 1 && s.before.len() == 1 && ca > 1) || (!(ca == 1 && s.after.len() == 1 && cb > 1) && cb < ca)
        } else {
            ca > 0
        };
        if use_after {
            (a, false)
        } else {
            (b, true)
        }
    }

    /// 从第一步的首行出发；它可能是应用前或应用后的样子。
    fn probes(h: &SplitHunk) -> Vec<Probe> {
        let s = &h.steps[0];
        [(&s.before, true), (&s.after, false)].into_iter().filter_map(|(side, before)| Some(Probe { line: side.first()?.clone(), before })).collect()
    }

    fn is_seized(&self, i: isize) -> bool {
        self.changes.range(..=i).next_back().is_some_and(|(s, (e, _))| i.max(*s) <= i.min(*e))
    }

    fn can_use(&self, r: (isize, isize)) -> bool {
        !self.changes.range(r.0..).next().is_some_and(|(s, (e, _))| r.0.max(*s) <= r.1.min(*e))
    }

    /// 在声明位置附近寻找落点。
    fn partial(&mut self, h: &SplitHunk, walk: isize, original: Option<&SplitHunk>) -> Option<bool> {
        if h.is_insertion() || h.steps.is_empty() {
            return Some(false);
        }
        let mut best: Option<Point> = None;
        'probes: for p in Self::probes(h) {
            let start = h.start;
            // 先向下找，再向上找。
            for i in (start..(start + walk).min(self.len())).chain((0.max(start - walk)..start.min(self.len()).max(0)).rev()) {
                if self.line(i) != Some(&p.line) || self.is_seized(i) {
                    continue;
                }
                if let Some(q) = self.point(h, &p, i).filter(|q| self.can_use(q.range)) {
                    if best.as_ref().is_none_or(|b| q.better(b)) {
                        best = Some(q);
                    }
                }
                if best.as_ref().is_some_and(Point::ideal) {
                    break 'probes;
                }
            }
        }
        let Some(b) = best else { return Some(false) };
        let context = h.context_before.len() + h.context_after.len();
        if b.distance > 0 || (b.common < 2 && context == b.context_distance) {
            return Some(false);
        }
        self.put(b.range, original, h.after_all(), b.already)?;
        Some(true)
    }

    fn point(&self, h: &SplitHunk, p: &Probe, at: isize) -> Option<Point> {
        let s = &h.steps[0];
        if p.before && self.appended(at, s) {
            return None;
        }
        let side = if p.before { &s.before } else { &s.after };
        let missing = self.distance(at, side);
        let mut range = (at, at + (side.len() - missing) as isize - 1);
        let mut distance = missing;
        if missing == 0 {
            distance += self.side_distance(at, s, p.before).min(1);
        }
        let mut already = !p.before;
        if h.steps.len() > 1 && missing == 0 {
            let (d, n, a) = self.walk_steps(range.1 + 1, &h.steps[1..]);
            already |= a;
            range.1 += n;
            distance += d;
        }
        let common = range.1 - range.0 + 1;
        let context_distance = if distance == 0 || common < 2 {
            self.distance_back(range.0 - 1, &h.context_before) + self.distance(range.1 + 1, &h.context_after)
        } else {
            0
        };
        Some(Point { distance, context_distance, common, already, range })
    }

    /// 从某处起依次匹配后续步骤，返回（未匹配行数，占用行数，是否含已应用的步骤）。
    fn walk_steps(&self, start: isize, steps: &[Step]) -> (usize, isize, bool) {
        let (mut distance, mut used, mut already) = (0, 0isize, false);
        for s in steps {
            if distance > 0 {
                distance += s.before.len();
                continue;
            }
            if s.before.is_empty() {
                continue;
            }
            let (d, before) = self.match_step(start + used, s, true);
            let len = if before { s.before.len() } else { s.after.len() };
            distance = d;
            used += len.saturating_sub(d) as isize;
            already |= !before;
        }
        (distance, used, already)
    }

    /// 去掉替换内容与原文相同的首尾后登记。
    fn put(&mut self, range: (isize, isize), original: Option<&SplitHunk>, list: Vec<String>, already: bool) -> Option<()> {
        // 触及文件末行时保留末行，末尾换行才会按补丁输出。
        let eof = range.1 == self.len() - 1 && original.is_some_and(|o| o.context_after.is_empty() && !o.after_all().is_empty());
        let n = list.len() as isize;
        let (mut i, mut cnt) = (range.1, n - 1);
        if !eof {
            while i > range.0 && cnt >= 0 && self.line(i)? == list[cnt as usize] {
                i -= 1;
                cnt -= 1;
            }
        }
        let end = (cnt + 1).min(n);
        let (mut j, mut start) = (range.0, 0);
        if end > 0 {
            let limit = if eof { n - 1 } else { n };
            while j < range.1 && start < limit && self.line(j)? == list[start as usize] {
                j += 1;
                start += 1;
            }
        }
        let cut = |a: isize, b: isize| list.get(usize::try_from(a).ok()?..usize::try_from(b).ok()?).map(<[String]>::to_vec);
        if j == range.0 && i == range.1 {
            self.insert(range, list, already);
        } else if start >= end {
            if n == range.1 - range.0 + 1 {
                self.had_already |= already;
            } else {
                self.insert((j, i + start - end), vec![], already);
            }
        } else if i < j {
            self.insert((i, i), cut(start - (j - i), end)?, already);
        } else {
            self.insert((j, i), cut(start, end)?, already);
        }
        Some(())
    }

    fn insert(&mut self, (s, e): (isize, isize), lines: Vec<String>, already: bool) {
        self.broken |= self.changes.insert(s, (e, Applied { lines, already })).is_some();
    }

    fn after(&self) -> Option<String> {
        let mut out = String::new();
        for h in &self.not_bound {
            join_lines(&mut out, &h.after_all(), true);
        }
        let last = self.len() - 1;
        let copy = |out: &mut String, s: isize, e: isize| -> Option<()> {
            if e >= s {
                let v = self.lines.get(usize::try_from(s).ok()?..usize::try_from(e + 1).ok()?)?;
                join_lines(out, v, e != last || self.ends_with_newline);
            }
            Some(())
        };
        let mut next = 0;
        for (s, (e, a)) in &self.changes {
            // 区间重叠会丢掉或重复用户的内容，宁可判为失败。
            if *s < next {
                return None;
            }
            copy(&mut out, next, s - 1)?;
            join_lines(&mut out, &a.lines, *e != last || !self.suppress_newline);
            next = e + 1;
        }
        copy(&mut out, next, last)?;
        // 删掉文件末尾时，新的末行按“非末行”带上了换行。
        let cut_end = self.changes.values().next_back().is_some_and(|(e, a)| *e == last && a.lines.is_empty());
        if cut_end && self.suppress_newline && out.ends_with('\n') {
            out.pop();
        }
        Some(out)
    }
}

fn join_lines(out: &mut String, lines: &[String], newline: bool) {
    out.push_str(&lines.join("\n"));
    if !lines.is_empty() && newline {
        out.push('\n');
    }
}
