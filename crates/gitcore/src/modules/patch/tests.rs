use super::apply::{apply, guess_sides, Status};
use super::parse::parse_all;
use super::*;
use rand::{rngs::StdRng, Rng, SeedableRng};
use std::path::Path;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> (bool, String) {
    let o = Command::new("git").current_dir(dir).env("GIT_CEILING_DIRECTORIES", dir).args(["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"]).args(args).output().unwrap();
    (o.status.success(), String::from_utf8(o.stdout).unwrap())
}

fn diff_of(dir: &Path, a: &str, b: &str, context: usize) -> String {
    std::fs::create_dir_all(dir.join("a")).unwrap();
    std::fs::create_dir_all(dir.join("b")).unwrap();
    std::fs::write(dir.join("a/f"), a).unwrap();
    std::fs::write(dir.join("b/f"), b).unwrap();
    git(dir, &["diff", "--no-index", "--no-color", "--no-ext-diff", &format!("-U{context}"), "a/f", "b/f"]).1
}

fn hunks(patch: &str) -> Vec<PatchHunk> {
    parse_patch(patch).unwrap().remove(0).hunks
}

fn random(r: &mut StdRng, n: usize) -> String {
    let lines: Vec<String> = (0..r.random_range(0..n)).map(|_| ["a", "b", "c", "", "x y", "--- q", "+++ q", "@@ -1 +1 @@", "\\ z"][r.random_range(0..9)].to_string()).collect();
    let mut s = lines.join("\n");
    if !s.is_empty() && r.random_bool(0.7) {
        s.push('\n');
    }
    s
}

#[test]
fn random_patches_from_git_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let mut r = StdRng::seed_from_u64(9);
    for n in 0..400 {
        let (a, b) = (random(&mut r, 14), random(&mut r, 14));
        let patch = diff_of(dir.path(), &a, &b, n % 4);
        if a == b {
            assert_eq!(patch, "");
            continue;
        }
        let f = parse_patch(&patch).unwrap().remove(0);
        assert_eq!(apply_to_text(&a, &f).as_deref(), Some(&*b), "{a:?} -> {b:?}\n{patch}");
        let back = parse_all(&patch).unwrap().remove(0).reverse();
        assert_eq!(apply_to_text(&b, &back.file).as_deref(), Some(&*a), "reverse {a:?} -> {b:?}\n{patch}");
    }
}

/// 每行唯一时落点没有歧义：改动之外的编辑必须原样保留，补丁内容必须全部生效。
#[test]
fn random_fuzzy_apply_keeps_local_edits() {
    let dir = tempfile::tempdir().unwrap();
    let mut r = StdRng::seed_from_u64(21);
    for _ in 0..60 {
        let base: Vec<String> = (0..60).map(|i| format!("line {i}")).collect();
        let mut new = base.clone();
        let mut marks = vec![];
        for k in [50usize, 35, 20] {
            let i = k + r.random_range(0..4);
            marks.push(i);
            match r.random_range(0..3) {
                0 => new[i] = format!("changed {i}"),
                1 => new.insert(i, format!("inserted {i}")),
                _ => drop(new.remove(i)),
            }
        }
        let (a, b) = (base.join("\n") + "\n", new.join("\n") + "\n");
        let h = hunks(&diff_of(dir.path(), &a, &b, 3));
        let extra: String = (0..r.random_range(1..250)).map(|i| format!("local {i}\n")).collect();
        let (got, st) = apply(&(extra.clone() + &a), &h);
        assert_eq!((got.as_deref(), st), (Some(&*(extra.clone() + &b)), Status::Success));
        // 在已应用的内容上再次应用不会重复。
        assert_eq!(apply(&(extra + &b), &h).1, Status::AlreadyApplied, "{marks:?}");
    }
}

#[test]
fn context_changed_around_hunk() {
    let p = "--- a/f\n+++ b/f\n@@ -1,7 +1,7 @@\n 1\n 2\n 3\n-4\n+four\n 5\n 6\n 7\n";
    // 外层上下文被改过，仍能靠紧邻的行定位。
    assert_eq!(apply("one\n2\n3\n4\n5\nsix\n7\n", &hunks(p)), (Some("one\n2\n3\nfour\n5\nsix\n7\n".into()), Status::Success));
    // 目标行本身被改过，不能猜。
    let (t, s) = apply("1\n2\n3\n4!\n5\n6\n7\n", &hunks(p));
    assert_eq!((t, s), (None, Status::Failure));
    // 手动合并时只有被改过的那一行冲突。
    assert_eq!(guess_sides("0\n1\n2\n3\n4!\n5\n6\n7\n", &hunks(p)), ("0\n1\n2\n3\n4\n5\n6\n7\n".into(), "0\n1\n2\n3\nfour\n5\n6\n7\n".into()));
    // 完全找不到位置的块按声明的行号插入，两侧内容都看得到。
    assert_eq!(guess_sides("a\nb", &hunks("--- a/f\n+++ b/f\n@@ -2 +2 @@\n-x\n+y\n")), ("a\nx\nb".into(), "a\ny\nb".into()));
}

#[test]
fn partially_applied() {
    let p = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n-1\n+one\n 2\n 3\n@@ -10,3 +10,3 @@\n 10\n-11\n+eleven\n 12\n";
    let base: String = (1..=14).map(|i| format!("{i}\n")).collect();
    let half = base.replacen("1\n", "one\n", 1);
    let (t, s) = apply(&half, &hunks(p));
    assert_eq!(s, Status::Partial);
    assert_eq!(t.unwrap(), half.replace("\n11\n", "\neleven\n"));
}

#[test]
fn pure_deletion_without_context_is_not_mistaken_for_applied() {
    let p = "--- a/f\n+++ b/f\n@@ -2 +1,0 @@\n-gone\n";
    assert_eq!(apply("a\ngone\nb\n", &hunks(p)).0.as_deref(), Some("a\nb\n"));
    assert_eq!(apply("a\nother\nb\n", &hunks(p)), (None, Status::Failure));
}

#[test]
fn end_of_file_newline() {
    let add = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n";
    assert_eq!(apply("a", &hunks(add)).0.as_deref(), Some("a\n"));
    let del = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n";
    assert_eq!(apply("a\n", &hunks(del)).0.as_deref(), Some("a"));
    // 追加到无换行末尾的补丁不能重复应用，也不能插到用户后来追加的内容中间
    let grow = "--- a/f\n+++ b/f\n@@ -1,2 +1,3 @@\n a\n-b\n\\ No newline at end of file\n+b\n+c\n\\ No newline at end of file\n";
    assert_eq!(apply("a\nb", &hunks(grow)).0.as_deref(), Some("a\nb\nc"));
    assert_eq!(apply("a\nb\nc", &hunks(grow)).1, Status::AlreadyApplied);
    assert_eq!(apply("a\nb\nmine\n", &hunks(grow)).1, Status::Failure);
    for (p, done) in [(add, "a\n"), (del, "a")] {
        assert_eq!(apply(done, &hunks(p)).1, Status::AlreadyApplied);
    }
}

/// 末尾追加的行已经在那里时，不论上方多了多少行都不再追加一遍；用户另外写在末尾的内容不影响首次应用。
#[test]
fn appended_lines_are_recognized() {
    let p = "--- a/f\n+++ b/f\n@@ -1,2 +1,4 @@\n a\n b\n+c\n+d\n";
    let top: String = (0..30).map(|i| format!("top {i}\n")).collect();
    for t in ["", &top] {
        assert_eq!(apply(&format!("{t}a\nb\n"), &hunks(p)), (Some(format!("{t}a\nb\nc\nd\n")), Status::Success));
        assert_eq!(apply(&format!("{t}a\nb\nc\nd\n"), &hunks(p)).1, Status::AlreadyApplied);
        assert_eq!(apply(&format!("{t}a\nb\nc\nd\nmine\n"), &hunks(p)).1, Status::AlreadyApplied);
        assert_eq!(apply(&format!("{t}a\nb\nmine\n"), &hunks(p)).0, Some(format!("{t}a\nb\nc\nd\nmine\n")));
    }
    // 首行也有改动时，上下文只在块的中间。
    let both = "--- a/f\n+++ b/f\n@@ -1,3 +1,4 @@\n-1\n+one\n 2\n 3\n+4\n";
    assert_eq!(apply("1\n2\n3\n", &hunks(both)).0.as_deref(), Some("one\n2\n3\n4\n"));
    assert_eq!(apply("one\n2\n3\n4\n", &hunks(both)).1, Status::AlreadyApplied);
    // 没有上下文的补丁无从判断，按行号应用。
    assert_eq!(apply("a\nb\nz\n", &hunks("--- a/f\n+++ b/f\n@@ -2,0 +3 @@\n+c\n")).0.as_deref(), Some("a\nb\nc\nz\n"));
}

#[test]
fn shelf_facing_types() {
    let p = parse_patch("diff --git a/b.bin b/b.bin\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 1\nIcmZQz0000010Wr;\n\nliteral 0\nHcmV?d00001\n\ndiff --git a/t b/t\nnew file mode 100644\n--- /dev/null\n+++ b/t\n@@ -0,0 +1 @@\n+x\n").unwrap();
    assert_eq!(p.len(), 2);
    assert!(p[0].binary && p[0].raw.starts_with("diff --git") && p[0].raw.ends_with("d00001\n\n"));
    assert!(apply_to_text("", &p[0]).is_none());
    assert_eq!((p[1].status, &p[1].old_path, &*p[1].raw), (FileStatus::Added, &None, ""));
    assert_eq!(apply_to_text("", &p[1]).as_deref(), Some("x\n"));
}
