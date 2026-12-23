//! 把一个大改动块按匹配上的换行或行首单词切成若干小块。
use super::by_word::Chunk;
use super::chars::{equals_ignore_ws, Range};
use super::lcs::Diff;

#[derive(Debug, Clone, Copy)]
pub struct WordBlock {
    pub words: Range,
    pub offsets: Range,
}

struct Pending {
    block: WordBlock,
    equal_words: bool,
    has_words: bool,
    equal_ws: bool,
}

pub fn split(t1: &[u16], t2: &[u16], w1: &[Chunk], w2: &[Chunk], d: &Diff) -> Vec<WordBlock> {
    let mut s = Splitter { t1, t2, w1, w2, last: (0, 0), pending: None, out: vec![] };
    let mut equal = false;
    let first = |w: &[Chunk], i: usize| i == 0 || w[i - 1].is_newline();
    for (i, j) in d.pairs() {
        if w1[i].is_newline() && w2[j].is_newline() {
            s.add(i + 1, j + 1, equal);
            equal = false;
        } else {
            if first(w1, i) && first(w2, j) {
                s.add(i, j, equal);
            }
            equal = true;
        }
    }
    s.add(w1.len() + 1, w2.len() + 1, equal);
    s.out.extend(s.pending.map(|p| p.block));
    s.out
}

struct Splitter<'a> {
    t1: &'a [u16],
    t2: &'a [u16],
    w1: &'a [Chunk],
    w2: &'a [Chunk],
    /// 上一块末尾之后的单词下标；文本末尾记为 `len + 1`。
    last: (usize, usize),
    pending: Option<Pending>,
    out: Vec<WordBlock>,
}

impl Splitter<'_> {
    fn add(&mut self, e1: usize, e2: usize, equal_words: bool) {
        if self.last.0 > e1 || self.last.1 > e2 {
            return;
        }
        let offset = |w: &[Chunk], t: &[u16], i: usize| match i {
            0 => 0,
            i if i > w.len() => t.len(),
            i => w[i - 1].e,
        };
        let (s1, s2) = self.last;
        let offsets = Range::new(offset(self.w1, self.t1, s1), offset(self.w1, self.t1, e1), offset(self.w2, self.t2, s2), offset(self.w2, self.t2, e2));
        if offsets.is_empty() {
            return;
        }
        self.last = (e1, e2);
        let words = Range::new(s1.min(self.w1.len()), e1.min(self.w1.len()), s2.min(self.w2.len()), e2.min(self.w2.len()));
        let has = |w: &[Chunk]| w.iter().any(|c| !c.is_newline());
        let next = Pending {
            block: WordBlock { words, offsets },
            equal_words,
            has_words: has(&self.w1[words.s1..words.e1]) || has(&self.w2[words.s2..words.e2]),
            equal_ws: equals_ignore_ws(&self.t1[offsets.s1..offsets.e1], &self.t2[offsets.s2..offsets.e2]),
        };
        self.pending = Some(match self.pending.take() {
            None => next,
            Some(p) if should_merge(&p, &next) => join(p, next),
            Some(p) => {
                self.out.push(p.block);
                next
            }
        });
    }
}

/// 只靠换行匹配、只差空白、或不含单词的块不单独成块。
fn should_merge(a: &Pending, b: &Pending) -> bool {
    (!a.equal_words && !b.equal_words) || (a.equal_ws && b.equal_ws) || !a.has_words || !b.has_words
}

fn join(a: Pending, b: Pending) -> Pending {
    let j = |x: Range, y: Range| Range::new(x.s1, y.e1, x.s2, y.e2);
    Pending {
        block: WordBlock { words: j(a.block.words, b.block.words), offsets: j(a.block.offsets, b.block.offsets) },
        equal_words: a.equal_words || b.equal_words,
        has_words: a.has_words || b.has_words,
        equal_ws: a.equal_ws && b.equal_ws,
    }
}
