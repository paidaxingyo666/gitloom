//! 滑动改动块的位置，使边界落在更自然的地方（空行、括号行、空格处）。
use super::chars::{expand_backward, expand_forward, Range};
use super::lcs::Diff;

/// `shift(接触侧是否为左, 可前移量, 可后移量, 前块, 后块)`：正数把后块的前若干元素并入前块，负数反之。
pub fn optimize(ids1: &[u32], ids2: &[u32], d: &Diff, shift: impl Fn(bool, usize, usize, Range, Range) -> isize) -> Diff {
    let mut out: Vec<Range> = vec![];
    for r in d.unchanged() {
        out.push(r);
        while out.len() >= 2 {
            let (a, b) = (out[out.len() - 2], out[out.len() - 1]);
            if a.e1 != b.s1 && a.e2 != b.s2 {
                break;
            }
            let (n1, n2) = (a.e1 - a.s1, b.e1 - b.s1);
            let eq = |i: usize, j: usize| ids1[i] == ids2[j];
            let fwd = expand_forward(Range::new(a.e1, a.e1 + n2, a.e2, a.e2 + n2), eq);
            let bwd = expand_backward(Range::new(b.s1 - n1, b.s1, b.s2 - n1, b.s2), eq);
            if fwd == 0 && bwd == 0 {
                break;
            }
            if fwd == n2 || bwd == n1 {
                out.truncate(out.len() - 2);
                out.push(if fwd == n2 {
                    Range::new(a.s1, a.e1 + n2, a.s2, a.e2 + n2)
                } else {
                    Range::new(b.s1 - n1, b.e1, b.s2 - n1, b.e2)
                });
                continue;
            }
            let k = shift(a.e1 == b.s1, fwd, bwd, a, b);
            if k != 0 {
                let mv = |x: usize| x.wrapping_add_signed(k);
                let n = out.len();
                (out[n - 2].e1, out[n - 2].e2) = (mv(a.e1), mv(a.e2));
                (out[n - 1].s1, out[n - 1].s2) = (mv(b.s1), mv(b.s2));
            }
            break;
        }
    }
    Diff::from_unchanged(&out, d.len1, d.len2)
}
