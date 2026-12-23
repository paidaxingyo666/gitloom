//! `tests_ported.json` 由 IDEA 自带的比较算法用例（Apache 2.0）机械转换而来。
use super::chars::{equal_texts, to_u16, Policy, Range};
use super::fragments::{self, Inner, Offsets};
use super::lcs;
use super::*;
use rand::{rngs::StdRng, Rng, SeedableRng};
use std::collections::BTreeSet;

#[derive(Debug, Deserialize)]
struct Case {
    k: String,
    #[serde(default)]
    p: String,
    t: Vec<String>,
    m: Option<Vec<String>>,
    c: Option<Vec<Vec<(usize, usize)>>>,
    #[serde(default)]
    squash: bool,
    #[serde(default)]
    trim: bool,
    r: Option<String>,
}

fn line_mask(mask: &str) -> BTreeSet<usize> {
    mask.split_inclusive(['_', '*']).enumerate().filter(|(_, l)| l.chars().any(|c| c != ' ' && c != '_')).map(|(i, _)| i).collect()
}

fn char_mask(mask: &str) -> BTreeSet<usize> {
    mask.chars().filter(|c| *c != '.').enumerate().filter(|(_, c)| *c != ' ').map(|(i, _)| i).collect()
}

fn run(c: &Case) -> Vec<Vec<(usize, usize)>> {
    let policy = match c.p.as_str() {
        "T" => Policy::Trim,
        "I" => Policy::Ignore,
        _ => Policy::Default,
    };
    let t: Vec<Vec<u16>> = c.t.iter().map(|s| to_u16(s)).collect();
    let two = |v: Vec<Range>| v.into_iter().map(|r| vec![(r.s1, r.e1), (r.s2, r.e2)]).collect();
    let three = |v: Vec<chars::MergeRange>| v.into_iter().map(|r| (0..3).map(|i| (r.s[i], r.e[i])).collect()).collect();
    match c.k.as_str() {
        "lines" => two(fragments::compare_lines(&t[0], &t[1], policy).unwrap().changes),
        "lines_diff" | "lines_merge" => {
            let l: Vec<Vec<&[u16]>> = t.iter().map(|t| by_line::split(t)).collect();
            let [a, b, d] = by_line::intern([&l[0], &l[1], &l[2]], policy);
            three(by_line::compare3(&a, &b, &d, policy, c.k == "lines_merge").unwrap())
        }
        "splitter" => two(fragments::compare(&t[0], &t[1], policy, Inner::Words, c.squash, c.trim).unwrap().into_iter().map(|f| f.lines).collect()),
        "lines_inner" => {
            let words = by_word::compare(&t[0], &t[1], policy).unwrap();
            let f = fragments::compare(&t[0], &t[1], policy, Inner::Words, true, false).unwrap();
            assert_eq!(f.len(), 1, "{c:?}");
            if let (Some(v), Some(m)) = (&f[0].inner, &c.m) {
                let set: [BTreeSet<usize>; 2] = [v.iter().flat_map(|r| r.s1..r.e1).collect(), v.iter().flat_map(|r| r.s2..r.e2).collect()];
                assert_eq!(set, [char_mask(&m[0]), char_mask(&m[1])], "{c:?}");
            }
            two(words)
        }
        "words" if t.len() == 3 => three(by_word::compare3([&t[0], &t[1], &t[2]], policy).unwrap()),
        "words" => two(by_word::compare(&t[0], &t[1], policy).unwrap()),
        "chars_raw" => two(by_char::compare(&t[0], &t[1]).unwrap().changes),
        "chars3" => three(merge::build(&by_char::compare(&t[1], &t[0]).unwrap(), &by_char::compare(&t[1], &t[2]).unwrap(), None)),
        "chars" | "chars_smart" => two(
            match policy {
                Policy::Default => by_char::compare_two_step(&t[0], &t[1]),
                Policy::Trim => by_char::compare_trim(&t[0], &t[1]),
                Policy::Ignore => by_char::compare_ignore_ws(&t[0], &t[1]),
            }
            .unwrap()
            .changes,
        ),
        k => panic!("{k}"),
    }
}

#[test]
fn ported_cases() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("tests_ported.json")).unwrap();
    assert!(cases.len() > 700);
    let mut failed = 0;
    for c in &cases {
        if c.k == "resolve" {
            if resolve(&c.t[0], &c.t[1], &c.t[2]) != c.r {
                failed += 1;
                println!("{c:?}\n  got {:?}", resolve(&c.t[0], &c.t[1], &c.t[2]));
            }
            continue;
        }
        let got = run(c);
        let by_line = c.k.starts_with("lines") && c.k != "lines_inner";
        let mask_ok = c.m.as_ref().is_none_or(|m| {
            m.iter().enumerate().all(|(i, m)| {
                let set: BTreeSet<usize> = got.iter().flat_map(|r| r[i].0..r[i].1).collect();
                set == if by_line { line_mask(m) } else { char_mask(m) }
            })
        });
        if !mask_ok || c.c.as_ref().is_some_and(|e| *e != got) {
            failed += 1;
            println!("{c:?}\n  got {got:?}");
        }
    }
    assert_eq!(failed, 0);
}

fn random_text(r: &mut StdRng, max: usize) -> String {
    const PARTS: [&str; 16] = ["a", "b", "foo", " ", "  ", "\n", "\n", "\n", "{", "}", ".", ",", "汉", "\t", "😂", "x = y;"];
    (0..r.random_range(0..max)).map(|_| PARTS[r.random_range(0..PARTS.len())]).collect()
}

/// 在原文基础上做少量改动，比完全独立的随机文本更接近真实输入。
fn mutate(r: &mut StdRng, t: &str) -> String {
    let mut v: Vec<char> = t.chars().collect();
    for _ in 0..r.random_range(0..4) {
        let at = r.random_range(0..=v.len());
        let end = (at + r.random_range(0..6)).min(v.len());
        let ins = random_text(r, 6);
        v.splice(at..end, ins.chars());
    }
    v.into_iter().collect()
}

fn rebuild(a: &[u16], b: &[u16], changes: &[Range]) -> Vec<u16> {
    let (mut out, mut at) = (vec![], 0);
    for c in changes {
        out.extend_from_slice(&a[at..c.s1]);
        out.extend_from_slice(&b[c.s2..c.e2]);
        at = c.e1;
    }
    out.extend_from_slice(&a[at..]);
    out
}

fn rebuild_lines(left: &str, right: &str, changes: &[(LineRange, LineRange)]) -> String {
    let (la, lb): (Vec<_>, Vec<_>) = (left.split('\n').collect(), right.split('\n').collect());
    let (mut out, mut at) = (vec![], 0);
    for (x, y) in changes {
        out.extend_from_slice(&la[at..x.0]);
        out.extend_from_slice(&lb[y.0..y.1]);
        at = x.1;
    }
    out.extend_from_slice(&la[at..]);
    out.join("\n")
}

#[test]
fn random_fragments_rebuild_right_text() {
    let mut r = StdRng::seed_from_u64(7);
    for n in 0..2000 {
        let left = random_text(&mut r, 60);
        let right = if n % 3 == 0 { random_text(&mut r, 60) } else { mutate(&mut r, &left) };
        let (a, b) = (to_u16(&left), to_u16(&right));
        let (oa, ob) = (Offsets::new(&a), Offsets::new(&b));
        for policy in [Policy::Default, Policy::Trim, Policy::Ignore] {
            let d = fragments::compare_lines(&a, &b, policy).unwrap();
            let (la, lb) = (by_line::split(&a), by_line::split(&b));
            for u in d.unchanged() {
                assert_eq!(u.e1 - u.s1, u.e2 - u.s2);
                assert!((0..u.e1 - u.s1).all(|i| equal_texts(la[u.s1 + i], lb[u.s2 + i], policy)));
            }
            for w in d.changes.windows(2) {
                assert!(w[0].e1 < w[1].s1 || w[0].e2 < w[1].s2, "相邻改动块必须被未改动行隔开");
            }
        }
        assert_eq!(rebuild_lines(&left, &right, &line_hunks(&left, &right)), right);

        for inner in [Inner::Words, Inner::Chars] {
            for squash in [false, true] {
                let v = fragments::compare(&a, &b, Policy::Default, inner, squash, false).unwrap();
                let lines: Vec<_> = v.iter().map(|f| ((f.lines.s1, f.lines.e1), (f.lines.s2, f.lines.e2))).collect();
                assert_eq!(rebuild_lines(&left, &right, &lines), right);
                for f in v {
                    let (p, q) = (oa.range(f.lines.s1, f.lines.e1), ob.range(f.lines.s2, f.lines.e2));
                    assert_eq!(f.offsets, Range::new(p.0, p.1, q.0, q.1));
                    if let Some(v) = f.inner {
                        assert_eq!(rebuild(&a[p.0..p.1], &b[q.0..q.1], &v), b[q.0..q.1], "{left:?} {right:?} {inner:?} {squash}");
                    }
                }
            }
        }
        let w = by_word::compare(&a, &b, Policy::Default).unwrap();
        assert_eq!(rebuild(&a, &b, &w), b);
    }
}

#[test]
fn random_three_way() {
    let mut r = StdRng::seed_from_u64(11);
    for _ in 0..1500 {
        let base = random_text(&mut r, 50);
        let (left, right) = (mutate(&mut r, &base), mutate(&mut r, &base));
        for policy in [Policy::Default, Policy::Trim, Policy::Ignore] {
            for c in fragments::compare3([&left, &base, &right], policy, true).unwrap() {
                assert!(c.ty.left || c.ty.right);
            }
        }
        assert_eq!(merge_texts(&left, &base, &base).as_deref(), Some(&*left));
        assert_eq!(merge_texts(&base, &base, &right).as_deref(), Some(&*right));
        assert_eq!(merge_texts(&left, &base, &left).as_deref(), Some(&*left));
        resolve(&left, &base, &right);
    }
}

#[test]
fn random_lcs_is_consistent() {
    let mut r = StdRng::seed_from_u64(3);
    for _ in 0..20000 {
        let k = r.random_range(1..9);
        let mut v = || (0..r.random_range(0..30)).map(|_| r.random_range(0..k)).collect::<Vec<u32>>();
        let (a, b) = (v(), v());
        for u in lcs::diff(&a, &b).unwrap().unchanged() {
            assert_eq!(a[u.s1..u.e1], b[u.s2..u.e2]);
        }
    }
}

#[test]
fn highlight_policies() {
    let o = |i, h| Options { ignore_policy: i, highlight_policy: h };
    let run = |i, h| serde_json::to_value(compare("a b\nx", "a c\nx", o(i, h)).unwrap()).unwrap();
    use HighlightPolicy as H;
    use IgnorePolicy as I;
    assert_eq!(run(I::Default, H::Words), json!([{"left": [0, 1], "right": [0, 1], "inner": [{"left": [2, 3], "right": [2, 3]}]}]));
    assert_eq!(run(I::Default, H::Lines), json!([{"left": [0, 1], "right": [0, 1], "inner": null}]));
    assert_eq!(run(I::Default, H::None), json!([]));
    let blank = compare("a\n\n\nb", "a\nb", o(I::IgnoreWhitespaceEmptyLines, H::Lines)).unwrap();
    assert!(blank.is_empty());
    assert_eq!(compare("a\n\n\nb", "a\nb", o(I::IgnoreWhitespace, H::Lines)).unwrap().len(), 1);
}

#[test]
fn too_different_falls_back_to_whole_block() {
    // 每行都不唯一且顺序完全打乱，超出编辑距离上限。
    let mut r = StdRng::seed_from_u64(5);
    let mut gen = |n: usize| (0..n).map(|_| format!("line {}", r.random_range(0..200))).collect::<Vec<_>>().join("\n");
    let (a, b) = (gen(20000), gen(20000));
    let h = line_hunks(&a, &b);
    assert_eq!(rebuild_lines(&a, &b, &h), b);
    println!("tooBig: {:?}, {} hunks", fragments::compare_lines(&to_u16(&a), &to_u16(&b), Policy::Default).is_err(), h.len());
}

/// 2 万行、约 5% 改动；上限只在 release 下检查。
#[test]
fn large_file_is_fast() {
    let mut r = StdRng::seed_from_u64(1);
    let left: Vec<String> = (0..20000).map(|i| if i % 7 == 0 { "    }".into() } else { format!("    let value_{} = compute({i});", i % 977) }).collect();
    let mut right = left.clone();
    for _ in 0..1000 {
        let i = r.random_range(0..right.len());
        match r.random_range(0..3) {
            0 => right[i].push_str(" // changed"),
            1 => drop(right.remove(i)),
            _ => right.insert(i, "    }".into()),
        }
    }
    let (a, b) = (left.join("\n"), right.join("\n"));
    let t = std::time::Instant::now();
    let v = compare(&a, &b, Options { ignore_policy: IgnorePolicy::Default, highlight_policy: HighlightPolicy::Words }).unwrap();
    let el = t.elapsed();
    println!("20k lines: {el:?}, {} fragments", v.len());
    assert!(v.len() > 500);
    if !cfg!(debug_assertions) {
        assert!(el.as_millis() < 200, "{el:?}");
    }
}
