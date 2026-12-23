//! 补丁往返的字节保真与整体撤回：编码、BOM、换行、文件模式、目录与文件互换。
mod common;
use common::{TestEnv, TestRepo};
use gitcore::engine::Project;
use gitcore::modules::shelf::load_content;
use serde_json::{json, Value};

const BOM: &str = "\u{feff}";

fn put(r: &TestRepo, p: &str, b: impl AsRef<[u8]>) {
    let abs = r.path.join(p);
    std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
    std::fs::write(abs, b).unwrap();
}
fn bytes(r: &TestRepo, p: &str) -> Vec<u8> {
    std::fs::read(r.path.join(p)).unwrap()
}
fn gbk(s: &str) -> Vec<u8> {
    let (b, _, bad) = encoding_rs::GBK.encode(s);
    assert!(!bad);
    b.into_owned()
}
fn commit(r: &TestRepo, msg: &str) {
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", msg]);
}
fn names(r: &TestRepo) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(&r.path).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n != ".git").collect();
    v.sort();
    v
}
#[cfg(unix)]
fn chmod(r: &TestRepo, p: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(r.path.join(p), std::fs::Permissions::from_mode(mode)).unwrap();
}
#[cfg(unix)]
fn is_exec(r: &TestRepo, p: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(r.path.join(p)).unwrap().permissions().mode() & 0o111 != 0
}

/// 工作区相对 HEAD 的全部改动。
async fn local(env: &TestEnv, p: &Project, r: &TestRepo, paths: &[&str]) -> String {
    let items: Vec<Value> = paths.iter().map(|x| json!({"root": r.path, "path": x})).collect();
    env.ok("patch.create", json!({"project": p.id, "source": {"kind": "local", "items": items}})).await["text"].as_str().unwrap().to_string()
}
async fn last_commit(env: &TestEnv, p: &Project, r: &TestRepo) -> String {
    env.ok("patch.create", json!({"project": p.id, "source": {"kind": "commits", "commits": [{"root": r.path, "hash": r.head()}]}})).await["text"].as_str().unwrap().to_string()
}
async fn parse(env: &TestEnv, p: &Project, text: &str) -> Vec<Value> {
    env.ok("patch.parse", json!({"project": p.id, "text": text})).await.as_array().unwrap().clone()
}
async fn applicable(env: &TestEnv, p: &Project, text: &str) -> Vec<String> {
    parse(env, p, text).await.iter().map(|f| f["applicable"].as_str().unwrap().to_string()).collect()
}
async fn apply(env: &TestEnv, p: &Project, text: &str) -> Value {
    let files: Vec<Value> = parse(env, p, text).await.iter().map(|f| json!({"index": f["index"], "target": f["target"], "strip": f["strip"]})).collect();
    env.ok("patch.apply", json!({"project": p.id, "text": text, "files": files})).await
}
async fn rollback(env: &TestEnv, p: &Project, v: &Value) -> Vec<String> {
    let v = env.ok("patch.rollback", json!({"project": p.id, "snapshot": v["snapshot"]})).await;
    v["skipped"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect()
}
/// 导入为搁置再取消搁置。
async fn via_shelf(env: &TestEnv, p: &Project, text: &[u8]) -> (String, Value) {
    let f = env.root_dir().join("x.patch");
    std::fs::write(&f, text).unwrap();
    let v = env.ok("shelf.import", json!({"project": p.id, "paths": [f]})).await;
    assert_eq!(v["errors"], json!([]));
    let id = v["ids"][0].as_str().unwrap().to_string();
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false})).await;
    (id, v)
}

// ---------- 整体撤回 ----------

/// 应用期间在外部保存的内容不是本次写入的，撤回时必须保留。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_keeps_edits_made_while_applying() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a", "other\n");
    r.commit("b", "b1\n", "1");
    let p = env.open(&[&r]);
    // a 冲突而不写入，b 写入；其后的大量新文件留出外部编辑的时间。
    let mut text = String::from("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-one\n+two\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-b1\n+b2\n");
    text.extend((0..1500).map(|i| format!("--- /dev/null\n+++ b/d/{i}\n@@ -0,0 +1 @@\n+x\n")));
    let root = r.path.clone();
    let editor = std::thread::spawn(move || {
        while !root.join("d/0").exists() {
            std::thread::sleep(std::time::Duration::from_micros(200));
        }
        std::fs::write(root.join("a"), "edited a\n").unwrap();
        std::fs::write(root.join("b"), "edited b\n").unwrap();
        assert!(!root.join("d/1499").exists(), "too late to be a concurrent edit");
    });
    let v = apply(&env, &p, &text).await;
    editor.join().unwrap();
    assert_eq!((&v["applied"], v["conflicts"].as_array().unwrap().len()), (&json!(1501), 1));
    let skipped = rollback(&env, &p, &v).await;
    assert_eq!((r.read("a"), r.read("b"), r.exists("d")), ("edited a\n".into(), "edited b\n".into(), false));
    assert_eq!(skipped, ["b"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_when_file_became_directory() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a", "file\n");
    r.commit("c", "c\n", "1");
    std::fs::remove_file(r.path.join("a")).unwrap();
    r.write("a/sub/b.txt", "b\n");
    r.write("c", "c2\n");
    commit(&r, "2");
    let p = env.open(&[&r]);
    let text = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    r.write("c", "mine\n");
    let v = apply(&env, &p, &text).await;
    assert_eq!((&v["applied"], v["conflicts"].as_array().unwrap().len()), (&json!(2), 1), "{v}");
    assert!(r.exists("a/sub/b.txt"));
    assert!(rollback(&env, &p, &v).await.is_empty());
    assert_eq!((r.read("a"), r.read("c"), r.git(&["status", "--porcelain"])), ("file\n".into(), "mine\n".into(), " M c".into()));
}

/// 目录里又有了用户的文件时，原文件没有位置可恢复：保留用户内容并列为跳过，而不是一直失败。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_never_removes_user_files_in_the_way() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a", "file\n");
    r.commit("c", "c\n", "1");
    std::fs::remove_file(r.path.join("a")).unwrap();
    r.write("a/b.txt", "b\n");
    r.write("c", "c2\n");
    commit(&r, "2");
    let p = env.open(&[&r]);
    let text = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    r.write("c", "mine\n");
    let v = apply(&env, &p, &text).await;
    r.write("a/user.txt", "user\n");
    assert_eq!(rollback(&env, &p, &v).await, ["a"]);
    assert_eq!((r.read("a/user.txt"), r.exists("a/b.txt")), ("user\n".into(), false));
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_restores_case_only_rename() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("foo.txt", "1\n2\n3\n");
    r.commit("z", "z\n", "1");
    let p = env.open(&[&r]);
    let rename = "diff --git a/foo.txt b/Foo.txt\nsimilarity index 60%\nrename from foo.txt\nrename to Foo.txt\n--- a/foo.txt\n+++ b/Foo.txt\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\ndiff --git a/z b/z\n--- a/z\n+++ b/z\n@@ -1 +1 @@\n-other\n+zz\n";
    for (text, content) in [(rename.to_string(), "1\ntwo\n3\n"), (rename.replace("--- a/foo.txt\n+++ b/Foo.txt\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n", ""), "1\n2\n3\n")] {
        for edited in [false, true] {
            let v = apply(&env, &p, &text).await;
            assert_eq!((&v["applied"], names(&r)), (&json!(1), vec!["Foo.txt".to_string(), "z".into()]), "{v}");
            assert_eq!(r.read("Foo.txt"), content);
            if edited {
                r.write("Foo.txt", "mine\n");
            }
            let skipped = rollback(&env, &p, &v).await;
            if edited {
                // 之后又编辑过的内容不能被旧内容覆盖。
                assert_eq!((names(&r)[0].as_str(), r.read("Foo.txt")), ("Foo.txt", "mine\n".into()));
                assert!(skipped.contains(&"Foo.txt".to_string()), "{skipped:?}");
                std::fs::remove_file(r.path.join("Foo.txt")).unwrap();
                r.git(&["reset", "-q", "--hard"]);
            } else {
                assert_eq!((names(&r)[0].as_str(), r.read("foo.txt"), skipped.len()), ("foo.txt", "1\n2\n3\n".into(), 0));
                assert_eq!(r.git(&["status", "--porcelain"]), "");
            }
        }
    }
}

// ---------- 创建 ----------

/// 相邻两行分属两个列表时，只含其中一行的补丁要保持行序。
#[tokio::test(flavor = "multi_thread")]
async fn adjacent_lines_of_other_changelist_keep_order() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "a\nb\nz\n", "1");
    r.write("f", "A\nB\nz\n");
    let p = env.open(&[&r]);
    env.ok("changes.refresh", json!({"project": p.id})).await;
    let y = env.ok("changes.createList", json!({"project": p.id, "name": "Y"})).await["id"].clone();
    let file = json!({"root": r.path, "path": "f"});
    env.ok("changes.moveHunks", json!({"project": p.id, "file": file, "hunks": [{"base": [0, 1], "work": [0, 1]}], "to": y})).await;
    let hash = env.ok("changes.hunks", json!({"project": p.id, "file": file})).await["workHash"].clone();
    let item = json!({"root": r.path, "path": "f", "selection": {"base": [[0, 1]], "work": [[0, 1]], "workHash": hash}});
    let t = env.ok("patch.create", json!({"project": p.id, "source": {"kind": "local", "items": [item]}})).await["text"].as_str().unwrap().to_string();
    r.git(&["checkout", "-q", "."]);
    assert_eq!(apply(&env, &p, &t).await["applied"], 1);
    assert_eq!(r.read("f"), "A\nb\nz\n", "{t}");
}

/// 无法用一种编码表示的文件改用二进制补丁，字节原样还原；同一补丁里的其他文件仍是文本。
#[tokio::test(flavor = "multi_thread")]
async fn mixed_encodings_survive() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let old = "第一行中文内容\n第二行也是中文\n第三行还是中文\n";
    let odd = "目录/带 空格 [1]*.c";
    let odd = if cfg!(windows) { "目录/带 空格 [1].c" } else { odd };
    put(&r, odd, gbk(old));
    r.write("bytes", "x\n");
    r.write("目录/plain.txt", "普通文本\n");
    commit(&r, "1");
    put(&r, odd, old);
    let raw = [&b"\xE4\xB8\xAD\xE6\x96\x87\xE5\x86\x85\xE5\xAE\xB9\n"[..], b"\xFF\x81\x30\n"].concat();
    put(&r, "bytes", &raw);
    r.write("目录/plain.txt", "普通文本\n改动\n");
    let p = env.open(&[&r]);
    let paths = [odd, "bytes", "目录/plain.txt"];
    let work = local(&env, &p, &r, &paths).await;
    let range = env.ok("patch.create", json!({"project": p.id, "source": {"kind": "range", "root": r.path, "from": "HEAD", "to": null}})).await["text"].as_str().unwrap().to_string();
    for t in [&work, &range] {
        assert!(t.contains("+改动\n") && t.matches("GIT binary patch").count() == 2, "{t}");
        r.git(&["checkout", "-q", "."]);
        assert_eq!(apply(&env, &p, t).await["applied"], 3, "{t}");
        assert_eq!((bytes(&r, odd), bytes(&r, "bytes")), (old.as_bytes().to_vec(), raw.clone()));
    }
    // 搁置导出的补丁相同。
    let items: Vec<Value> = paths.iter().map(|x| json!({"root": r.path, "path": x})).collect();
    let id = env.ok("shelf.create", json!({"project": p.id, "items": items, "description": "s"})).await["id"].clone();
    for base in [Value::Null, json!(r.path)] {
        let t = env.ok("shelf.exportPatch", json!({"project": p.id, "id": id, "basePath": base})).await["text"].as_str().unwrap().to_string();
        r.git(&["checkout", "-q", "."]);
        assert_eq!(apply(&env, &p, &t).await["applied"], 3, "{t}");
        assert_eq!((bytes(&r, odd), bytes(&r, "bytes")), (old.as_bytes().to_vec(), raw.clone()));
    }
}

/// 外来补丁文件里两侧编码不同，解码后两侧文字相同或成乱码，不能当作正常补丁读入。
#[tokio::test]
async fn reading_a_patch_with_two_encodings_fails() {
    let env = TestEnv::new().await;
    let f = env.root_dir().join("x.patch");
    let head = b"diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-";
    std::fs::write(&f, [&head[..], &gbk("第一行中文内容"), b"\n+", "第一行中文内容".as_bytes(), b"\n"].concat()).unwrap();
    assert_eq!(env.rpc("patch.readFile", json!({"path": f})).await.unwrap_err().code, "lossyText");
    // 路径是 UTF-8 而内容是 GBK 的补丁可以正常读入，路径不变。
    std::fs::write(&f, ["diff --git a/中文 b/中文\n--- a/中文\n+++ b/中文\n@@ -1 +1 @@\n-x\n+".as_bytes(), &gbk("第一行中文内容"), b"\n"].concat()).unwrap();
    let t = env.ok("patch.readFile", json!({"path": f})).await["text"].as_str().unwrap().to_string();
    assert!(t.contains("+++ b/中文\n") && t.contains("+第一行中文内容\n"), "{t}");
}

/// 新增的 GBK 文件按原编码写回，直接应用、经搁置导入、读入外部 git diff 都一样。
#[tokio::test(flavor = "multi_thread")]
async fn added_file_keeps_encoding() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "a\n", "1");
    let content = gbk("第一行中文内容\r\n第二行也是中文\r\n");
    put(&r, "g.txt", &content);
    commit(&r, "2");
    let p = env.open(&[&r]);
    let t = last_commit(&env, &p, &r).await;
    assert!(t.contains("+第一行中文内容") && t.contains("CharsetEP\n<+>GBK\n"), "{t}");
    let raw = std::process::Command::new("git").current_dir(&r.path).args(["diff", "HEAD~1", "HEAD"]).output().unwrap().stdout;
    let f = env.root_dir().join("raw.diff");
    std::fs::write(&f, raw).unwrap();
    let external = env.ok("patch.readFile", json!({"path": f})).await["text"].as_str().unwrap().to_string();
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    for text in [&t, &external] {
        assert_eq!(apply(&env, &p, text).await["applied"], 1);
        assert_eq!(bytes(&r, "g.txt"), content);
        r.git(&["reset", "-q", "--hard"]);
        let (id, v) = via_shelf(&env, &p, text.as_bytes()).await;
        assert_eq!(v["applied"], 1, "{v}");
        assert_eq!(bytes(&r, "g.txt"), content);
        assert_eq!(load_content(&env.eng, &p.id, &id, &r.path, "g.txt", "patched").await.unwrap().unwrap(), content);
        r.git(&["reset", "-q", "--hard"]);
    }
}

// ---------- 应用 ----------

#[tokio::test(flavor = "multi_thread")]
async fn bom_files_roundtrip() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("first.cs", &format!("{BOM}using A;\r\nb\r\nc\r\n"));
    r.write("gone.cs", &format!("{BOM}x\r\ny\r\n"));
    r.write("plain.txt", "same\nlines\n");
    r.write("strip.txt", &format!("{BOM}same\nlines\n"));
    r.write("emptied.txt", &format!("{BOM}x\n"));
    commit(&r, "1");
    r.write("first.cs", &format!("{BOM}using B;\r\nb\r\nc\r\n"));
    std::fs::remove_file(r.path.join("gone.cs")).unwrap();
    r.write("new.cs", &format!("{BOM}n\r\n"));
    // 只增减 BOM。
    r.write("plain.txt", &format!("{BOM}same\nlines\n"));
    r.write("strip.txt", "same\nlines\n");
    r.write("emptied.txt", "");
    commit(&r, "2");
    let want = r.git(&["rev-parse", "HEAD^{tree}"]);
    let p = env.open(&[&r]);
    let t = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    assert_eq!(applicable(&env, &p, &t).await, ["ok"; 6]);
    let v = apply(&env, &p, &t).await;
    assert_eq!((&v["applied"], &v["conflicts"], &v["errors"]), (&json!(6), &json!([]), &json!([])));
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);
    r.git(&["reset", "-q", "--hard"]);
    let (_, v) = via_shelf(&env, &p, t.as_bytes()).await;
    assert_eq!(v["applied"], 6, "{v}");
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);
    // 真有冲突时，补丁侧文本不带 BOM，否则界面按带 BOM 保存会写出两个。
    r.git(&["reset", "-q", "--hard"]);
    r.write("first.cs", &format!("{BOM}using C;\r\nb\r\nc\r\n"));
    let v = apply(&env, &p, &t).await;
    assert_eq!(v["conflicts"][0]["patched"], "using B;\nb\nc\n", "{v}");
}

#[tokio::test(flavor = "multi_thread")]
async fn append_at_end_is_not_applied_twice() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "a\nb\n", "1");
    let p = env.open(&[&r]);
    let t = "--- a/f\n+++ b/f\n@@ -1,2 +1,3 @@\n a\n b\n+c\n";
    assert_eq!(apply(&env, &p, t).await["applied"], 1);
    assert_eq!(applicable(&env, &p, t).await, ["alreadyApplied"]);
    assert_eq!(apply(&env, &p, t).await, json!({"applied": 0, "errors": [], "conflicts": []}));
    assert_eq!(r.read("f"), "a\nb\nc\n");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn binary_rename_and_mode_only() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    put(&r, "i.png", b"\x89PNG\r\n\x1a\n\0\0\0\x01");
    put(&r, "tool", b"\x7fELF\0\0\x01");
    commit(&r, "1");
    r.git(&["mv", "i.png", "j.png"]);
    chmod(&r, "tool", 0o755);
    commit(&r, "2");
    let want = r.git(&["rev-parse", "HEAD^{tree}"]);
    let p = env.open(&[&r]);
    let t = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    assert_eq!(applicable(&env, &p, &t).await, ["ok"; 2]);
    let v = env.ok("patch.preview", json!({"project": p.id, "text": t, "files": [{"index": 0, "target": {"root": r.path, "path": "i.png"}, "strip": 0}]})).await;
    assert_eq!((&v["binary"], &v["applicable"], &v["path"]), (&json!(true), &json!("ok"), &json!("j.png")));
    let v = apply(&env, &p, &t).await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(2), &json!([])));
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);
    r.git(&["reset", "-q", "--hard"]);
    let (_, v) = via_shelf(&env, &p, t.as_bytes()).await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(2), &json!([])));
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);
}

#[tokio::test(flavor = "multi_thread")]
async fn line_ending_changes_are_applied() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.git(&["config", "core.autocrlf", "false"]);
    r.write("lf", "a\r\nb\r\nc\r\n");
    r.write("crlf", "a\nb\nc\n");
    r.write("one", "a\r\nb\r\nc\r\nd\r\n");
    commit(&r, "1");
    r.write("lf", "a\nb\nc\n");
    r.write("crlf", "a\r\nb\r\nc\r\n");
    r.write("one", "a\r\nb\nc\r\nD\r\n");
    r.write("mixed", "a\r\nb\nc\r\n");
    commit(&r, "2");
    let want = r.git(&["rev-parse", "HEAD^{tree}"]);
    let p = env.open(&[&r]);
    let t = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    assert_eq!(applicable(&env, &p, &t).await, ["ok"; 4]);
    let v = apply(&env, &p, &t).await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(4), &json!([])));
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);
    assert_eq!(applicable(&env, &p, &t).await, ["alreadyApplied"; 4]);
    r.git(&["reset", "-q", "--hard"]);
    let (_, v) = via_shelf(&env, &p, t.as_bytes()).await;
    assert_eq!(v["applied"], 4, "{v}");
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), want);

    // 本地换行与补丁两侧都不同，无法表示：如实报错，不说已应用。
    r.git(&["reset", "-q", "--hard"]);
    r.write("lf", "a\r\nb\nc\r\n");
    let v = apply(&env, &p, &t).await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!(3), &json!("lineEndings"), &json!(["lf"])), "{v}");
    assert_eq!(r.read("lf"), "a\r\nb\nc\r\n");
}

// ---------- 导入为搁置 ----------

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn import_keeps_modes_links_and_line_endings() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("m.sh", "#!/bin/sh\n");
    r.write("x.sh", "1\n");
    chmod(&r, "x.sh", 0o755);
    r.commit("z", "z\n", "1");
    std::os::unix::fs::symlink("z", r.path.join("old")).unwrap();
    commit(&r, "links");
    std::fs::remove_file(r.path.join("old")).unwrap();
    std::os::unix::fs::symlink("z", r.path.join("ln")).unwrap();
    chmod(&r, "m.sh", 0o755);
    r.write("x.sh", "2\n");
    r.write("n.sh", "#!/bin/sh\necho\n");
    chmod(&r, "n.sh", 0o755);
    r.write("c.bat", "a\r\nb\r\n");
    r.write("mod", "keep\n");
    commit(&r, "2");
    let want = r.git(&["rev-parse", "HEAD^{tree}"]);
    let p = env.open(&[&r]);
    let git = r.git(&["diff", "--no-renames", "HEAD~1", "HEAD"]) + "\n";
    let own = last_commit(&env, &p, &r).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    for t in [git, own] {
        let (_, v) = via_shelf(&env, &p, t.as_bytes()).await;
        assert_eq!(v["errors"], json!([]), "{v}");
        assert_eq!(std::fs::read_link(r.path.join("ln")).unwrap().to_str(), Some("z"));
        assert!(is_exec(&r, "m.sh") && is_exec(&r, "n.sh") && is_exec(&r, "x.sh"));
        r.git(&["add", "-A"]);
        assert_eq!(r.git(&["write-tree"]), want);
        r.git(&["reset", "-q", "--hard"]);
    }
    // 子模块指针无法搁置，明确报错。
    let f = env.root_dir().join("sub.patch");
    std::fs::write(&f, "diff --git a/s b/s\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/s\n@@ -0,0 +1 @@\n+Subproject commit 1111111111111111111111111111111111111111\n").unwrap();
    let v = env.ok("shelf.import", json!({"project": p.id, "paths": [f]})).await;
    assert_eq!((v["ids"].as_array().unwrap().len(), v["errors"].as_array().unwrap().len()), (0, 1), "{v}");
}

/// 快照之后、写入之前的外部编辑也属于用户，撤回要回到编辑后的内容。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_returns_to_edits_made_before_the_write() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a", "other\n");
    r.commit("z", "1\n2\n3\n4\n5\n", "1");
    let p = env.open(&[&r]);
    let mut text = String::from("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-one\n+two\n");
    text.extend((0..1500).map(|i| format!("--- /dev/null\n+++ b/d/{i}\n@@ -0,0 +1 @@\n+x\n")));
    text += "--- a/z\n+++ b/z\n@@ -3,3 +3,3 @@\n 3\n 4\n-5\n+five\n";
    let root = r.path.clone();
    let editor = std::thread::spawn(move || {
        while !root.join("d/0").exists() {
            std::thread::sleep(std::time::Duration::from_micros(200));
        }
        std::fs::write(root.join("z"), "mine\n1\n2\n3\n4\n5\n").unwrap();
        assert!(!root.join("d/1499").exists(), "too late to be a concurrent edit");
    });
    let v = apply(&env, &p, &text).await;
    editor.join().unwrap();
    assert_eq!(r.read("z"), "mine\n1\n2\n3\n4\nfive\n");
    assert!(rollback(&env, &p, &v).await.is_empty());
    assert_eq!((r.read("z"), r.exists("d")), ("mine\n1\n2\n3\n4\n5\n".into(), false));
}

/// 取消搁置期间的外部编辑：没写入的文件不动，写入后又被编辑的列为跳过。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_keeps_edits_made_while_unshelving() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("0", "one\n");
    r.commit("a", "one\n", "1");
    let p = env.open(&[&r]);
    r.write("0", "two\n");
    r.write("a", "two\n");
    let mut items = vec![json!({"root": r.path, "path": "0"}), json!({"root": r.path, "path": "a"})];
    for i in 0..1500 {
        r.write(&format!("d/{i}"), "x\n");
        items.push(json!({"root": r.path, "path": format!("d/{i}")}));
    }
    let id = env.ok("shelf.create", json!({"project": p.id, "items": items, "description": "s"})).await["id"].clone();
    r.write("a", "other\n");
    let root = r.path.clone();
    let editor = std::thread::spawn(move || {
        while !root.join("d/0").exists() {
            std::thread::sleep(std::time::Duration::from_micros(200));
        }
        std::fs::write(root.join("0"), "edited 0\n").unwrap();
        std::fs::write(root.join("a"), "edited a\n").unwrap();
        assert!(!root.join("d/1499").exists(), "too late to be a concurrent edit");
    });
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false})).await;
    editor.join().unwrap();
    assert_eq!((&v["applied"], v["conflicts"].as_array().unwrap().len()), (&json!(1501), 1));
    assert_eq!(rollback(&env, &p, &v).await, ["0"]);
    assert_eq!((r.read("0"), r.read("a"), r.exists("d")), ("edited 0\n".into(), "edited a\n".into(), false));
}

/// 找不到基准、只能保存补丁块的条目同样要带上模式；再导出也不能丢。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn import_without_base_keeps_mode() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let p = env.open(&[&r]);
    r.commit("z", "z\n", "1");
    let text = "diff --git a/s.sh b/s.sh\nold mode 100644\nnew mode 100755\n--- a/s.sh\n+++ b/s.sh\n@@ -1 +1 @@\n-1\n+2\ndiff --git a/t.sh b/t.sh\nold mode 100755\nnew mode 100644\n";
    let f = env.root_dir().join("m.patch");
    std::fs::write(&f, text).unwrap();
    let id = env.ok("shelf.import", json!({"project": p.id, "paths": [f]})).await["ids"][0].clone();
    let exported = env.ok("shelf.exportPatch", json!({"project": p.id, "id": id})).await["text"].as_str().unwrap().to_string();
    assert!(exported.contains("old mode 100644\nnew mode 100755\n") && exported.contains("old mode 100755\nnew mode 100644\n"), "{exported}");
    r.write("s.sh", "1\n");
    r.write("t.sh", "t\n");
    chmod(&r, "t.sh", 0o755);
    commit(&r, "2");
    for filemode in ["true", "false"] {
        r.git(&["config", "core.filemode", filemode]);
        let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false})).await;
        assert_eq!((&v["applied"], &v["errors"]), (&json!(2), &json!([])), "{v}");
        assert!(is_exec(&r, "s.sh") && !is_exec(&r, "t.sh"));
        assert_eq!(r.read("s.sh"), "2\n");
        r.git(&["add", "-A"]);
        let l = r.git(&["ls-files", "-s"]);
        assert!(l.lines().any(|l| l.starts_with("100755") && l.ends_with("s.sh")) && l.lines().any(|l| l.starts_with("100644") && l.ends_with("t.sh")), "{filemode}\n{l}");
        r.git(&["config", "core.filemode", "true"]);
        r.git(&["reset", "-q", "--hard"]);
    }
}

/// Windows 的常见配置：仓库里是 LF、工作区是 CRLF。换行符没有改动时不能误报。
#[tokio::test(flavor = "multi_thread")]
async fn autocrlf_worktree_roundtrip() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.git(&["config", "core.autocrlf", "true"]);
    let old = "一\r\n2\r\n3\r\n4\r\n5\r\n";
    let new = "一\r\n二\r\n3\r\n4\r\n5\r\n6\r\n";
    r.write("a", old);
    r.write("gone", "x\r\ny\r\n");
    r.write("m", old);
    commit(&r, "1");
    let p = env.open(&[&r]);
    r.write("a", new);
    r.write("n", "q\r\nw\r\n");
    std::fs::remove_file(r.path.join("gone")).unwrap();
    std::fs::rename(r.path.join("m"), r.path.join("m2")).unwrap();
    commit(&r, "2");
    let text = last_commit(&env, &p, &r).await;
    let reset = || {
        r.git(&["reset", "-q", "--hard", "HEAD"]);
        std::fs::remove_file(r.path.join("a")).unwrap();
        r.git(&["checkout", "--", "a"]);
    };
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    reset();
    assert_eq!(r.read("a"), old);
    let v = apply(&env, &p, &text).await;
    assert_eq!((&v["applied"], &v["errors"], &v["conflicts"]), (&json!(4), &json!([]), &json!([])), "{v}");
    assert_eq!((r.read("a"), r.read("m2"), r.exists("gone")), (new.into(), old.into(), false));
    assert_eq!(applicable(&env, &p, &text).await[0], "alreadyApplied");
    reset();
    let (_, v) = via_shelf(&env, &p, text.as_bytes()).await;
    assert_eq!((&v["applied"], &v["errors"], &v["conflicts"]), (&json!(4), &json!([]), &json!([])), "{v}");
    assert_eq!((r.read("a"), r.read("m2"), r.exists("gone")), (new.into(), old.into(), false));
}

/// IDEA 的补丁常标注 UTF-8；目标文件实际是 GBK、改动只有 ASCII 时照常应用，不动其余字节。
#[tokio::test(flavor = "multi_thread")]
async fn recorded_charset_does_not_override_the_file() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let head = gbk("第一行中文内容，用来确认编码\n");
    put(&r, "g", [&head[..], b"x\ny\n"].concat());
    commit(&r, "1");
    let p = env.open(&[&r]);
    for c in ["UTF-8", "windows-1251", "Shift_JIS"] {
        let text = format!("Index: g\nIDEA additional info:\nSubsystem: com.intellij.openapi.diff.impl.patch.CharsetEP\n<+>{c}\n===\ndiff --git a/g b/g\n--- a/g\n+++ b/g\n@@ -2,2 +2,2 @@\n x\n-y\n+yy\n");
        let v = apply(&env, &p, &text).await;
        assert_eq!((&v["applied"], &v["errors"]), (&json!(1), &json!([])), "{c}: {v}");
        assert_eq!(bytes(&r, "g"), [&head[..], b"x\nyy\n"].concat(), "{c}");
        r.git(&["reset", "-q", "--hard"]);
    }
}

/// 仓库属性指定了差异驱动（如 `*.java diff=java`）时同样改为二进制；写明必须按文本比较的则报错，不输出乱码。
#[tokio::test(flavor = "multi_thread")]
async fn mixed_encodings_with_repository_attributes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    // text 属性在 Windows 上默认签出为 CRLF，固定为 LF 以便比较。
    r.git(&["config", "core.eol", "lf"]);
    let old = "第一行中文内容\n第二行也是中文\n第三行还是中文\n";
    r.write(".gitattributes", "*.java text diff=java\n*.txt diff\n");
    put(&r, "目录/A.java", gbk(old));
    put(&r, "b.txt", gbk(old));
    commit(&r, "1");
    let p = env.open(&[&r]);
    r.write("目录/A.java", old);
    let t = local(&env, &p, &r, &["目录/A.java"]).await;
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [{"root": r.path, "path": "目录/A.java"}], "description": "s"})).await["id"].clone();
    let exported = env.ok("shelf.exportPatch", json!({"project": p.id, "id": id})).await["text"].as_str().unwrap().to_string();
    for t in [t, exported] {
        assert_eq!(apply(&env, &p, &t).await["applied"], 1, "{t}");
        assert_eq!(r.read("目录/A.java"), old);
        r.git(&["checkout", "-q", "."]);
    }
    r.write("b.txt", old);
    let source = json!({"kind": "local", "items": [{"root": r.path, "path": "b.txt"}]});
    let e = env.rpc("patch.create", json!({"project": p.id, "source": source})).await.unwrap_err();
    assert_eq!(e.code, "lossyText");
}
