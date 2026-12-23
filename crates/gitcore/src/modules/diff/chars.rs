//! 字符分类、比较策略与裁剪原语。文本统一用 UTF-16 code unit 表示，偏移可直接交给前端。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Default,
    Trim,
    Ignore,
}

/// 两侧区间 `[s1,e1) - [s2,e2)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub s1: usize,
    pub e1: usize,
    pub s2: usize,
    pub e2: usize,
}

impl Range {
    pub fn new(s1: usize, e1: usize, s2: usize, e2: usize) -> Self {
        Self { s1, e1, s2, e2 }
    }
    pub fn is_empty(&self) -> bool {
        self.s1 == self.e1 && self.s2 == self.e2
    }
}

/// 三方区间，1/2/3 = left/base/right。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergeRange {
    pub s: [usize; 3],
    pub e: [usize; 3],
}

impl MergeRange {
    pub fn is_empty(&self) -> bool {
        self.s == self.e
    }
    pub fn len(&self, side: usize) -> usize {
        self.e[side] - self.s[side]
    }
}

pub fn to_u16(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

pub fn is_space(c: u16) -> bool {
    c == 0x20 || c == 0x0a || c == 0x09
}

/// `_` 属于单词。
pub fn is_punctuation(c: u32) -> bool {
    c != 95 && matches!(c, 33..=47 | 58..=64 | 91..=96 | 123..=126)
}

fn is_space_cp(c: u32) -> bool {
    c == 0x20 || c == 0x0a || c == 0x09
}

pub fn is_alpha(c: u32) -> bool {
    !is_space_cp(c) && !is_punctuation(c)
}

/// BMP 内 Nd 类区段的首字符，每段 10 个。
const DIGIT_STARTS: [u32; 37] = [
    0x0030, 0x0660, 0x06F0, 0x07C0, 0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6, 0x0D66, 0x0DE6, 0x0E50, 0x0ED0,
    0x0F20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80, 0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50, 0xA620, 0xA8D0, 0xA900,
    0xA9D0, 0xA9F0, 0xAA50, 0xABF0, 0xFF10,
];

/// 不以空格分词的文字：逐字成词。
pub fn is_continuous_script(c: u32) -> bool {
    if c < 128 || DIGIT_STARTS.iter().any(|&s| c >= s && c < s + 10) {
        return false;
    }
    if c >= 0x10000 {
        return true;
    }
    if !char::from_u32(c).is_some_and(char::is_alphabetic) {
        return true;
    }
    matches!(c,
        0x3006..=0x3007 | 0x3021..=0x3029 | 0x3038..=0x303a | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfa6d | 0xfa70..=0xfad9
        | 0x3041..=0x3096 | 0x309d..=0x309f
        | 0x30a1..=0x30fa | 0x30fd..=0x30ff | 0x31f0..=0x31ff | 0x32d0..=0x32fe | 0x3300..=0x3357 | 0xff66..=0xff6f | 0xff71..=0xff9d
        | 0x0e01..=0x0e3a | 0x0e40..=0x0e5b
        | 0xa980..=0xa9cd | 0xa9d0..=0xa9d9 | 0xa9de..=0xa9df)
}

/// 返回码点及其占用的 code unit 数；落单的代理项按自身值处理。
pub fn code_point_at(t: &[u16], i: usize) -> (u32, usize) {
    let hi = t[i] as u32;
    if (0xd800..0xdc00).contains(&hi) {
        if let Some(&lo) = t.get(i + 1) {
            if (0xdc00..0xe000).contains(&lo) {
                return (0x10000 + ((hi - 0xd800) << 10) + (lo as u32 - 0xdc00), 2);
            }
        }
    }
    (hi, 1)
}

pub fn char_count(c: u32) -> usize {
    if c >= 0x10000 {
        2
    } else {
        1
    }
}

pub fn trim_start(t: &[u16], mut s: usize, e: usize) -> usize {
    while s < e && is_space(t[s]) {
        s += 1;
    }
    s
}

pub fn trim_end(t: &[u16], s: usize, mut e: usize) -> usize {
    while s < e && is_space(t[e - 1]) {
        e -= 1;
    }
    e
}

pub fn trimmed(t: &[u16]) -> &[u16] {
    let s = trim_start(t, 0, t.len());
    &t[s..trim_end(t, s, t.len())]
}

pub fn equals_ignore_ws(a: &[u16], b: &[u16]) -> bool {
    a.iter().filter(|c| !is_space(**c)).eq(b.iter().filter(|c| !is_space(**c)))
}

/// Trim 策略按行裁剪，且要求行数相同。
pub fn equal_texts(a: &[u16], b: &[u16], p: Policy) -> bool {
    match p {
        Policy::Default => a == b,
        Policy::Ignore => equals_ignore_ws(a, b),
        Policy::Trim => {
            let (mut x, mut y) = (a.split(|c| *c == 10), b.split(|c| *c == 10));
            loop {
                match (x.next(), y.next()) {
                    (None, None) => return true,
                    (Some(p), Some(q)) if trimmed(p) == trimmed(q) => {}
                    _ => return false,
                }
            }
        }
    }
}

pub fn expand_forward(r: Range, eq: impl Fn(usize, usize) -> bool) -> usize {
    let mut n = 0;
    while r.s1 + n < r.e1 && r.s2 + n < r.e2 && eq(r.s1 + n, r.s2 + n) {
        n += 1;
    }
    n
}

pub fn expand_backward(r: Range, eq: impl Fn(usize, usize) -> bool) -> usize {
    let mut n = 0;
    while r.s1 + n < r.e1 && r.s2 + n < r.e2 && eq(r.e1 - 1 - n, r.e2 - 1 - n) {
        n += 1;
    }
    n
}

pub fn expand(mut r: Range, eq: impl Fn(usize, usize) -> bool) -> Range {
    let a = expand_forward(r, &eq);
    r.s1 += a;
    r.s2 += a;
    let b = expand_backward(r, &eq);
    r.e1 -= b;
    r.e2 -= b;
    r
}

/// 三方同时向内收缩两端相同的空白。
pub fn expand_ws3_forward(t: [&[u16]; 3], r: &MergeRange) -> usize {
    let mut n = 0;
    while (0..3).all(|k| r.s[k] + n < r.e[k]) {
        let c = t[0][r.s[0] + n];
        if !is_space(c) || t[1][r.s[1] + n] != c || t[2][r.s[2] + n] != c {
            break;
        }
        n += 1;
    }
    n
}

pub fn expand_ws3_backward(t: [&[u16]; 3], r: &MergeRange) -> usize {
    let mut n = 0;
    while (0..3).all(|k| r.s[k] + n < r.e[k]) {
        let c = t[0][r.e[0] - 1 - n];
        if !is_space(c) || t[1][r.e[1] - 1 - n] != c || t[2][r.e[2] - 1 - n] != c {
            break;
        }
        n += 1;
    }
    n
}
