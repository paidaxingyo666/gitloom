mod common;
use common::{TestEnv, TestRepo};
use gitcore::engine::Project;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

/// Windows 文件名不能含双引号。
const QUOTED: &str = if cfg!(windows) { "d/quo'te.txt" } else { "d/quo\"te.txt" };
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn numbered(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

fn hash(b: &[u8]) -> String {
    Sha1::digest(b).iter().map(|b| format!("{b:02x}")).collect()
}

async fn create(env: &TestEnv, p: &Project, source: Value, extra: Value) -> String {
    let mut a = json!({"project": p.id, "source": source});
    for (k, v) in extra.as_object().unwrap() {
        a[k] = v.clone();
    }
    env.ok("patch.create", a).await["text"].as_str().unwrap().to_string()
}

async fn parse(env: &TestEnv, p: &Project, text: &str, reverse: bool) -> Vec<Value> {
    env.ok("patch.parse", json!({"project": p.id, "text": text, "reverse": reverse})).await.as_array().unwrap().clone()
}

/// 按自动匹配结果应用全部文件。
async fn apply_all(env: &TestEnv, p: &Project, text: &str, reverse: bool) -> Value {
    let files: Vec<Value> = parse(env, p, text, reverse).await.iter().map(|f| json!({"index": f["index"], "target": f["target"], "strip": f["strip"]})).collect();
    env.ok("patch.apply", json!({"project": p.id, "text": text, "files": files, "reverse": reverse})).await
}

fn target(r: &TestRepo, path: &str) -> Value {
    json!({"root": r.path, "path": path})
}

fn clone(env: &TestEnv, r: &TestRepo, name: &str) -> TestRepo {
    let path = env.root_dir().join(name);
    r.git(&["clone", "-q", r.path.to_str().unwrap(), path.to_str().unwrap()]);
    TestRepo { path }
}

fn git_apply(r: &TestRepo, text: &str, args: &[&str]) {
    let f = r.path.parent().unwrap().join("p.patch");
    std::fs::write(&f, text).unwrap();
    let mut a = vec!["apply", "--whitespace=nowarn"];
    a.extend(args);
    a.push(f.to_str().unwrap());
    r.git(&a);
}

// ---------- diff ----------

#[tokio::test]
async fn load_and_compare() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let file = if cfg!(windows) { "目 录/a 'b'.txt" } else { "目 录/a \"b\".txt" };
    let c = r.commit(file, "one\ntwo\n", "init");
    r.write(file, "one\n2\n");
    let v = env
        .ok("diff.load", json!({"left": {"kind": "revision", "root": r.path, "rev": c, "path": file}, "right": {"kind": "worktree", "root": r.path, "path": file}}))
        .await;
    assert_eq!((&v["left"]["text"], &v["right"]["text"]), (&json!("one\ntwo\n"), &json!("one\n2\n")));

    let o = json!({"ignorePolicy": "default", "highlightPolicy": "words"});
    let v = env.ok("diff.compare", json!({"left": "a 汉😂 b\nx\n", "right": "a 汉😂 c\nx\n", "options": o})).await;
    // 偏移按 UTF-16 计，表情占两个单位
    assert_eq!(v, json!([{"left": [0, 1], "right": [0, 1], "inner": [{"left": [6, 7], "right": [6, 7]}]}]));
    let v = env.ok("diff.compare", json!({"left": "a", "right": "", "options": {"ignorePolicy": "trim", "highlightPolicy": "lines"}})).await;
    assert_eq!(v, json!([{"left": [0, 1], "right": [0, 1], "inner": null}]));
    let v = env.ok("diff.compare", json!({"left": "a  b\n\n", "right": "a b", "options": {"ignorePolicy": "ignoreWhitespaceEmptyLines", "highlightPolicy": "split"}})).await;
    assert_eq!(v, json!([]));
    assert_eq!(env.rpc("diff.compare", json!({"left": "a", "right": "b", "options": {"ignorePolicy": "x", "highlightPolicy": "words"}})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test]
async fn three_way() {
    let env = TestEnv::new().await;
    let o = json!({"ignorePolicy": "default", "highlightPolicy": "words"});
    let v = env.ok("diff.compare3", json!({"left": "A\n.\nx y\nz", "base": "a\n.\nx y\nz", "right": "a\n.\nx q\nz\nnew", "options": o})).await;
    let v = v.as_array().unwrap();
    assert_eq!(v.len(), 3);
    assert_eq!((&v[0]["type"], &v[0]["leftChanged"], &v[0]["rightChanged"]), (&json!("modified"), &json!(true), &json!(false)));
    assert_eq!((&v[1]["right"], &v[1]["inner"]["right"]), (&json!([2, 3]), &json!([[2, 3]])));
    assert_eq!((&v[2]["type"], &v[2]["base"]), (&json!("inserted"), &json!([4, 4])));

    let v = env.ok("diff.compare3", json!({"left": "x Y x", "base": "x x", "right": "x x Z", "options": o})).await;
    assert_eq!((&v[0]["type"], &v[0]["resolvable"]), (&json!("conflict"), &json!(true)));
    let r = |l: &str, b: &str, r: &str| json!({"left": l, "base": b, "right": r, "ignorePolicy": "default"});
    assert_eq!(env.ok("diff.resolveChunk", r("version: 2.0.0", "version: 1.0.0", "version: 1.0.4")).await, json!("version: 2.0.4"));
    assert_eq!(env.ok("diff.resolveChunk", r("x Y x", "x x x", "x Z x")).await, Value::Null);
}

#[tokio::test]
async fn changed_files_between_revisions() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c1 = r.commit("d/老 名字.txt", &numbered(20), "1");
    r.write("bin", "\u{0}\u{1}");
    r.git(&["mv", "d/老 名字.txt", "新.txt"]);
    let c2 = r.commit("star[X].txt", "1\n2\n", "2");
    r.commit("starX.txt", "x\n", "3");
    let files = |a: Value| {
        let (env, root) = (&env, r.root());
        async move {
            let mut a = a;
            a["root"] = root;
            env.ok("diff.files", a).await
        }
    };
    let v = files(json!({"from": c1, "to": c2})).await;
    let v = v.as_array().unwrap();
    assert_eq!(v.len(), 3);
    let get = |n: &str| v.iter().find(|f| f["path"] == n).unwrap();
    assert_eq!((&get("新.txt")["status"], &get("新.txt")["oldPath"]), (&json!("renamed"), &json!("d/老 名字.txt")));
    assert_eq!(get("star[X].txt")["additions"], 2);
    assert!(get("bin")["additions"].is_null());

    // 通配符按字面匹配；目录可作过滤条件；空树与工作区
    let v = files(json!({"from": c1, "to": "HEAD", "paths": ["star[X].txt"]})).await;
    assert_eq!(v.as_array().unwrap().len(), 1);
    let v = files(json!({"from": EMPTY_TREE, "to": c1, "paths": ["d"]})).await;
    assert_eq!(v[0]["status"], "added");
    r.write("新.txt", "x\n");
    let v = files(json!({"from": "HEAD", "to": null})).await;
    assert_eq!((v.as_array().unwrap().len(), &v[0]["path"]), (1, &json!("新.txt")));
    // 路径多到放不进命令行时结果不变
    let mut many: Vec<String> = (0..2000).map(|i| format!("no/such/file-{i}")).collect();
    many.push("star[X].txt".into());
    let v = files(json!({"from": c1, "to": "HEAD", "paths": many})).await;
    assert_eq!((v.as_array().unwrap().len(), &v[0]["path"]), (1, &json!("star[X].txt")));

    for (rev, code) in [("no-such", "notFound"), ("--output=x", "invalidArgs")] {
        let e = env.rpc("diff.files", json!({"root": r.path, "from": rev, "to": null})).await.unwrap_err();
        assert_ne!(e.code, "gitFailed", "{rev}");
        if code == "notFound" {
            assert_eq!(e.code, code);
        }
    }
    assert!(!r.exists("x"));
}

#[tokio::test]
async fn changed_files_since_merge_base_and_conflicts() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "base");
    r.git(&["checkout", "-q", "-b", "topic"]);
    r.commit("t", "t\n", "t");
    r.git(&["checkout", "-q", "main"]);
    r.commit("m", "m\n", "m");
    // 与 HEAD 比较时另一分支独有的提交不出现
    let v = env.ok("diff.files", json!({"root": r.path, "from": "topic", "to": "main", "mergeBase": true})).await;
    assert_eq!((v.as_array().unwrap().len(), &v[0]["path"]), (1, &json!("m")));
    r.git(&["checkout", "-q", "--orphan", "other"]);
    r.commit("o", "o\n", "o");
    let e = env.rpc("diff.files", json!({"root": r.path, "from": "main", "to": "other", "mergeBase": true})).await.unwrap_err();
    assert_eq!(e.code, "noMergeBase");

    r.git(&["checkout", "-q", "topic"]);
    r.commit("a", "topic\n", "ta");
    r.git(&["checkout", "-q", "--detach", "main"]);
    r.commit("a", "main\n", "ma");
    assert!(!r.try_git(&["merge", "topic"]).0);
    let v = env.ok("diff.files", json!({"root": r.path, "from": "HEAD", "to": null, "paths": ["a"]})).await;
    // 冲突文件只出现一次，按工作区内容与 HEAD 的差异计
    assert_eq!((v.as_array().unwrap().len(), &v[0]["status"], &v[0]["additions"]), (1, &json!("modified"), &json!(4)));
}

// ---------- patch.create ----------

/// 含重命名、增删、可执行位、无末尾换行、二进制、特殊文件名的改动集合。
fn messy(r: &TestRepo) {
    r.write("改 名.txt", &numbered(30));
    r.write("del.txt", "bye\n");
    r.write("run.sh", "#!/bin/sh\n");
    r.write("nonl.txt", "a\nb");
    r.write(QUOTED, "q\n");
    std::fs::write(r.path.join("bin.dat"), [0u8, 1, 2, 3, 255]).unwrap();
    r.commit("keep.txt", &numbered(40), "base");
    r.git(&["mv", "改 名.txt", "d/新 名.txt"]);
    r.write("d/新 名.txt", &numbered(30).replace("line 7\n", "seven\n"));
    r.git(&["rm", "-q", "del.txt"]);
    r.write("nonl.txt", "a\nb\nc");
    r.write(QUOTED, "Q\n");
    r.write("empty", "");
    std::fs::write(r.path.join("bin.dat"), [0u8, 9, 9]).unwrap();
    std::fs::write(r.path.join("new.dat"), [0u8, 7]).unwrap();
    r.write("keep.txt", &(numbered(40).replace("line 3\n", "").replace("line 30\n", "line 30\nplus\n")));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(r.path.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

const MESSY: [&str; 9] = ["d/新 名.txt", "del.txt", "run.sh", "nonl.txt", QUOTED, "empty", "bin.dat", "new.dat", "keep.txt"];

fn messy_items(r: &TestRepo) -> Vec<Value> {
    let mut v: Vec<Value> = MESSY.iter().map(|p| json!({"root": r.path, "path": p})).collect();
    v[0]["oldPath"] = json!("改 名.txt");
    v
}

#[tokio::test]
async fn local_changes_are_compatible_with_git_apply() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    messy(&r);
    let p = env.open(&[&r]);
    let before = (r.git(&["status", "--porcelain", "-z"]), r.git(&["count-objects", "-v"]));
    let text = create(&env, &p, json!({"kind": "local", "items": messy_items(&r)}), json!({})).await;
    // 不在仓库里留下对象，也不动暂存区
    assert_eq!((r.git(&["status", "--porcelain", "-z"]), r.git(&["count-objects", "-v"])), before);
    assert!(text.contains("Index: d/新 名.txt\n====") && text.contains("rename from 改 名.txt\n") && text.contains("GIT binary patch\n") && text.contains("\\ No newline at end of file\n"), "{text}");
    let reverse = create(&env, &p, json!({"kind": "local", "items": messy_items(&r)}), json!({"reverse": true})).await;

    let c = clone(&env, &r, "c");
    git_apply(&c, &text, &["--index"]);
    r.git(&["add", "-A"]);
    assert_eq!(c.git(&["write-tree"]), r.git(&["write-tree"]));
    git_apply(&c, &reverse, &["--index"]);
    assert_eq!(c.git(&["write-tree"]), c.git(&["rev-parse", "HEAD^{tree}"]));
}

#[tokio::test]
async fn partial_selection_and_stale_selection() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("中 文.txt", "A\r\nB\r\nC\r\n", "base");
    r.write("中 文.txt", "X\r\nB\r\nZ\r\n");
    r.write("new", "1\n2\n");
    let p = env.open(&[&r]);
    let h = hash("X\r\nB\r\nZ\r\n".as_bytes());
    let item = |h: &str| json!({"kind": "local", "items": [{"root": r.path, "path": "中 文.txt", "selection": {"base": [[2, 3]], "work": [[2, 3]], "workHash": h}}, {"root": r.path, "path": "new", "selection": {"base": [], "work": [[0, 1]], "workHash": hash(b"1\n2\n")}}]});
    let text = create(&env, &p, item(&h), json!({})).await;
    let c = clone(&env, &r, "c");
    git_apply(&c, &text, &[]);
    assert_eq!(c.read("中 文.txt"), "A\r\nB\r\nZ\r\n");
    assert_eq!(c.read("new").trim_end(), "1");
    assert_eq!(r.read("中 文.txt"), "X\r\nB\r\nZ\r\n");
    let e = env.rpc("patch.create", json!({"project": p.id, "source": item("0000")})).await.unwrap_err();
    assert_eq!(e.code, "staleSelection");
}

#[tokio::test]
async fn local_changes_in_empty_repo_and_worktree() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a b.txt", "x\n");
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "local", "items": [{"root": r.path, "path": "a b.txt"}]}), json!({})).await;
    assert!(text.contains("new file mode 100644") && text.contains("+++ b/a b.txt\t\n"), "{text}");
    let c = env.repo("c");
    let pc = env.open(&[&c]);
    assert_eq!(apply_all(&env, &pc, &text, false).await["applied"], 1);
    assert_eq!(c.read("a b.txt"), "x\n");

    r.commit("a b.txt", "x\n", "1");
    let wt = env.root_dir().join("wt");
    r.git(&["worktree", "add", "-q", "-b", "side", wt.to_str().unwrap()]);
    let w = TestRepo { path: wt };
    w.write("a b.txt", "x\ny\n");
    let pw = env.open(&[&w]);
    let text = create(&env, &pw, json!({"kind": "local", "items": [{"root": w.path, "path": "a b.txt"}]}), json!({})).await;
    assert!(text.contains("+y\n"));
    assert_eq!(apply_all(&env, &p, &text, false).await["applied"], 1);
    assert_eq!(r.read("a b.txt"), "x\ny\n");
}

#[tokio::test]
async fn commits_and_ranges() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c1 = r.commit("a", &numbered(10), "first 提交\n\n--- not a patch");
    r.commit("a", &numbered(10).replace("line 2\n", "two\n"), "second");
    let c3 = r.commit("b", "b\n", "unrelated");
    r.git(&["mv", "a", "c d"]);
    let c4 = r.commit("c d", &numbered(10).replace("line 2\n", "2\n"), "fourth");
    let p = env.open(&[&r]);

    // 根提交
    let t = create(&env, &p, json!({"kind": "commits", "commits": [{"root": r.path, "hash": c1}]}), json!({})).await;
    assert!(t.starts_with("Subject: [PATCH] first 提交\n\n --- not a patch\n---\nIndex: a\n"), "{t}");
    assert_eq!(parse(&env, &p, &t, false).await.len(), 1);

    // 不连续的多个提交合并为每个文件一份差异，与传入顺序无关
    let c2 = r.git(&["rev-parse", "HEAD~2"]);
    for order in [[&c4, &c2], [&c2, &c4]] {
        let t = create(&env, &p, json!({"kind": "commits", "commits": order.map(|h| json!({"root": r.path, "hash": h}))}), json!({})).await;
        let f = parse(&env, &p, &t, false).await;
        assert_eq!((f.len(), &f[0]["oldPath"], &f[0]["newPath"]), (1, &json!("a"), &json!("c d")), "{t}");
        assert!(t.contains("-line 2\n+2\n") && !t.contains("two"));
        assert!(t.find("second").unwrap() < t.find("fourth").unwrap());
    }

    let t = create(&env, &p, json!({"kind": "range", "root": r.path, "from": c1, "to": c3}), json!({})).await;
    assert_eq!(parse(&env, &p, &t, false).await.len(), 2);
    let t = create(&env, &p, json!({"kind": "range", "root": r.path, "from": c1, "to": c4, "paths": ["c d"]}), json!({})).await;
    assert!(t.contains("rename from a\n") && !t.contains("Index: b"), "{t}");
    r.write("b", "local\n");
    let t = create(&env, &p, json!({"kind": "range", "root": r.path, "from": "HEAD", "to": null}), json!({"reverse": true})).await;
    assert!(t.contains("-local\n+b\n"));

    let t = create(&env, &p, json!({"kind": "commitFiles", "root": r.path, "hash": c4, "parent": null, "paths": ["c d"]}), json!({})).await;
    assert!(t.contains("rename to c d\n"));
    let t = create(&env, &p, json!({"kind": "commitFiles", "root": r.path, "hash": c4, "parent": c1, "paths": ["b"]}), json!({})).await;
    assert!(t.contains("new file mode") && !t.contains("c d"));

    for s in [
        json!({"kind": "commits", "commits": [{"root": r.path, "hash": "deadbeef"}]}),
        json!({"kind": "range", "root": r.path, "from": "nope", "to": null}),
        json!({"kind": "commitFiles", "root": r.path, "hash": "nope", "parent": null, "paths": ["a"]}),
    ] {
        assert_eq!(env.rpc("patch.create", json!({"project": p.id, "source": s})).await.unwrap_err().code, "notFound");
    }
    assert_eq!(env.rpc("patch.create", json!({"project": "x", "source": {"kind": "local", "items": []}})).await.unwrap_err().code, "notFound");
}

#[tokio::test]
async fn merge_commit_uses_first_parent_and_user_config_is_ignored() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "base");
    r.git(&["checkout", "-q", "-b", "t"]);
    r.commit("t", "t\n", "t");
    r.git(&["checkout", "-q", "main"]);
    r.commit("m", "m\n", "m");
    r.git(&["merge", "-q", "--no-ff", "-m", "merge", "t"]);
    for (k, v) in [("diff.noprefix", "true"), ("diff.mnemonicPrefix", "true"), ("diff.external", "false"), ("color.ui", "always"), ("diff.context", "0")] {
        r.git(&["config", k, v]);
    }
    let p = env.open(&[&r]);
    let t = create(&env, &p, json!({"kind": "commits", "commits": [{"root": r.path, "hash": r.head()}]}), json!({})).await;
    assert!(t.contains("diff --git a/t b/t\n") && !t.contains("Index: m"), "{t}");
}

#[tokio::test]
async fn base_path_and_multiple_repositories() {
    let env = TestEnv::new().await;
    let (a, b) = (env.repo("a"), env.repo("b"));
    a.commit("src/x y.txt", &numbered(5), "a");
    b.commit("src/x y.txt", &numbered(9), "b");
    a.write("src/x y.txt", &numbered(6));
    b.write("src/x y.txt", &numbered(8));
    let p = env.open(&[&a, &b]);
    let items = json!({"kind": "local", "items": [{"root": a.path, "path": "src/x y.txt"}, {"root": b.path, "path": "src/x y.txt"}]});
    let t = create(&env, &p, items.clone(), json!({})).await;
    assert!(t.contains("--- a/a/src/x y.txt\t\n") && t.contains("+++ b/b/src/x y.txt\t\n"), "{t}");
    a.git(&["checkout", "-q", "."]);
    b.git(&["checkout", "-q", "."]);
    let f = parse(&env, &p, &t, false).await;
    assert_eq!((&f[0]["target"], &f[1]["target"], &f[1]["strip"]), (&target(&a, "src/x y.txt"), &target(&b, "src/x y.txt"), &json!(0)));
    assert_eq!(apply_all(&env, &p, &t, false).await["applied"], 2);
    assert_eq!((a.read("src/x y.txt"), b.read("src/x y.txt")), (numbered(6), numbered(8)));

    let t = create(&env, &p, items, json!({"basePath": a.path.join("src")})).await;
    assert!(t.contains("--- a/x y.txt\t\n") && t.contains("--- a/../../b/src/x y.txt\t\n"), "{t}");
    let e = env.rpc("patch.create", json!({"project": p.id, "source": {"kind": "local", "items": []}, "basePath": "rel"})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
}

#[tokio::test]
async fn non_utf8_content_survives() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
    let (old, new) = ("第一行中文内容\r\n第二行也是中文\r\n", "第一行中文内容\r\n第二行已经修改\r\n");
    std::fs::write(r.path.join("g.txt"), gbk(old)).unwrap();
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "1"]);
    std::fs::write(r.path.join("g.txt"), gbk(new)).unwrap();
    let p = env.open(&[&r]);
    let t = create(&env, &p, json!({"kind": "local", "items": [{"root": r.path, "path": "g.txt"}]}), json!({})).await;
    assert!(t.contains("+第二行已经修改"), "{t}");
    r.git(&["checkout", "-q", "."]);
    assert_eq!(apply_all(&env, &p, &t, false).await["applied"], 1);
    assert_eq!(std::fs::read(r.path.join("g.txt")).unwrap(), gbk(new));
    // 目标编码表示不了的内容不能写成别的字符
    let t = t.replace("第二行已经修改", "😂");
    r.git(&["checkout", "-q", "."]);
    let v = apply_all(&env, &p, &t, false).await;
    assert_eq!(v["errors"][0]["reason"], "encoding", "{v}");
    assert_eq!(std::fs::read(r.path.join("g.txt")).unwrap(), gbk(old));
}

// ---------- patch.save / readFile ----------

#[tokio::test]
async fn save_and_read_files() {
    let env = TestEnv::new().await;
    let f = env.root_dir().join("子 目录/x.patch");
    env.ok("patch.save", json!({"path": f, "text": "a\r\n汉\n"})).await;
    assert_eq!(env.ok("patch.readFile", json!({"path": f})).await["text"], "a\r\n汉\n");
    std::fs::write(&f, [&[0xEF, 0xBB, 0xBF][..], b"bom"].concat()).unwrap();
    assert_eq!(env.ok("patch.readFile", json!({"path": f})).await["text"], "bom");
    assert_eq!(env.rpc("patch.readFile", json!({"path": env.root_dir().join("none")})).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("patch.save", json!({"path": "rel.patch", "text": ""})).await.unwrap_err().code, "invalidArgs");
}

// ---------- patch.parse / apply ----------

#[tokio::test]
async fn apply_everything_and_reverse() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    messy(&r);
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "local", "items": messy_items(&r)}), json!({})).await;
    let c = clone(&env, &r, "c");
    let pc = env.open(&[&c]);
    let f = parse(&env, &pc, &text, false).await;
    assert!(f.iter().all(|f| f["applicable"] == "ok"), "{f:#?}");
    let n = f.len();
    let v = apply_all(&env, &pc, &text, false).await;
    assert_eq!((v["applied"].as_u64().unwrap() as usize, &v["errors"], &v["conflicts"]), (n, &json!([]), &json!([])));
    r.git(&["add", "-A"]);
    c.git(&["add", "-A"]);
    assert_eq!(c.git(&["write-tree"]), r.git(&["write-tree"]));
    assert_eq!(env.events_named("repo.changed").len(), 1);

    let again = parse(&env, &pc, &text, false).await;
    for f in &again {
        // 源文件已不存在的删除、重命名找不到目标，其余识别为已应用
        assert!(matches!(f["applicable"].as_str(), Some("alreadyApplied" | "missingBase")) || f["hunks"] == 0, "{f}");
    }
    let v = apply_all(&env, &pc, &text, true).await;
    assert_eq!((v["applied"].as_u64().unwrap() as usize, &v["errors"]), (n, &json!([])), "{v}");
    c.git(&["add", "-A"]);
    assert_eq!(c.git(&["write-tree"]), c.git(&["rev-parse", "HEAD^{tree}"]));
}

#[tokio::test]
async fn target_matching() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("m1/src/A.txt", &numbered(20));
    r.write("m2/src/A.txt", &numbered(20).replace("line", "other"));
    r.write("x/deep/only.txt", "1\n");
    r.commit("A.txt", "top\n", "1");
    let p = env.open(&[&r]);
    let d = |path: &str| format!("--- {path}\n+++ {path}\n@@ -9,3 +9,3 @@\n line 9\n-line 10\n+ten\n line 11\n");
    let one = |t: String| {
        let (env, p) = (&env, &p);
        async move { parse(env, p, &t, false).await.remove(0) }
    };
    // 同名多份时按内容选择
    let f = one(d("a/some/src/A.txt")).await;
    assert_eq!((&f["target"], &f["strip"]), (&target(&r, "m1/src/A.txt"), &json!(1)));
    let f = one(d("a/m2/src/A.txt")).await;
    assert_eq!((&f["target"], &f["strip"], &f["applicable"]), (&target(&r, "m2/src/A.txt"), &json!(0), &json!("conflict")));
    let f = one("--- a/p/q/only.txt\n+++ b/p/q/only.txt\n@@ -1 +1 @@\n-1\n+2\n".into()).await;
    assert_eq!((&f["target"], &f["strip"]), (&target(&r, "x/deep/only.txt"), &json!(2)));
    let f = one(d("a/none.txt")).await;
    assert_eq!((&f["target"], &f["applicable"]), (&Value::Null, &json!("missingBase")));
    // 新文件按所在目录匹配，匹配不上时相对项目目录
    let new = |p: &str| format!("diff --git a/{p} b/{p}\nnew file mode 100644\n--- /dev/null\n+++ b/{p}\n@@ -0,0 +1 @@\n+x\n");
    let f = one(new("prj/x/deep/n.txt")).await;
    assert_eq!((&f["target"], &f["strip"]), (&target(&r, "x/deep/n.txt"), &json!(1)));
    assert_eq!(one(new("zz/n.txt")).await["target"], target(&r, "zz/n.txt"));

    assert_eq!(env.rpc("patch.parse", json!({"project": p.id, "text": "hello"})).await.unwrap_err().code, "notAPatch");
}

#[tokio::test]
async fn fuzzy_and_three_way_apply() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = numbered(30);
    r.commit("f.txt", &base, "1");
    r.write("f.txt", &base.replace("line 15\n", "fifteen\n"));
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "local", "items": [{"root": r.path, "path": "f.txt"}]}), json!({})).await;

    // 上方插入 200 行仍能定位
    let shifted = format!("{}{base}", "new\n".repeat(200));
    r.write("f.txt", &shifted);
    assert_eq!(apply_all(&env, &p, &text, false).await["applied"], 1);
    assert_eq!(r.read("f.txt"), shifted.replace("line 15\n", "fifteen\n"));

    // 紧邻的上下文都被改掉，靠补丁里的 blob 做三方合并
    let local = base.replace("line 13\n", "l13\n").replace("line 14\n", "l14\n").replace("line 16\n", "l16\n");
    r.write("f.txt", &local);
    let v = apply_all(&env, &p, &text, false).await;
    // 相邻行同时改动属于冲突，本地内容保持不动
    let c = &v["conflicts"][0];
    assert_eq!((&v["applied"], &c["path"], &c["local"], &c["base"]), (&json!(0), &json!("f.txt"), &json!(local), &json!(base)));
    assert_eq!((c["patched"].as_str().unwrap(), r.read("f.txt")), (&*base.replace("line 15\n", "fifteen\n"), local.clone()));

    // 没有基准信息时由补丁块拼出基准，冲突只落在被改过的那一行
    let bare: String = text.lines().filter(|l| !l.starts_with("index ")).map(|l| format!("{l}\n")).collect();
    r.write("f.txt", &base.replace("line 15\n", "mine\n"));
    let v = apply_all(&env, &p, &bare, false).await;
    assert_eq!((&v["applied"], &v["conflicts"][0]["base"], &v["conflicts"][0]["patched"]), (&json!(0), &json!(base), &json!(base.replace("line 15\n", "fifteen\n"))));
    assert_eq!(r.read("f.txt"), base.replace("line 15\n", "mine\n"));

    // 已应用的不重复应用
    r.write("f.txt", &base.replace("line 15\n", "fifteen\n"));
    let v = apply_all(&env, &p, &text, false).await;
    assert_eq!(v, json!({"applied": 0, "errors": [], "conflicts": []}));
}

#[tokio::test]
async fn three_way_merge_without_conflict() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = numbered(30);
    r.commit("f.txt", &base, "1");
    r.write("f.txt", &base.replace("line 5\n", "five\n").replace("line 25\n", "twenty-five\n"));
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "local", "items": [{"root": r.path, "path": "f.txt"}]}), json!({})).await;
    // 第一处已被别人以同样方式改过且周围有新内容，第二处未应用
    let local = base.replace("line 5\n", "five\n").replace("line 1\n", "one\n");
    r.write("f.txt", &local);
    let v = apply_all(&env, &p, &text, false).await;
    assert_eq!((&v["applied"], &v["conflicts"]), (&json!(1), &json!([])), "{v}");
    assert_eq!(r.read("f.txt"), local.replace("line 25\n", "twenty-five\n"));
}

#[tokio::test]
async fn local_content_is_never_lost() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("del.txt", "1\n2\n");
    r.write("old.txt", &numbered(9));
    std::fs::write(r.path.join("b.bin"), [0u8, 1]).unwrap();
    r.commit("keep", "k\n", "1");
    r.git(&["rm", "-q", "del.txt"]);
    r.git(&["mv", "old.txt", "new.txt"]);
    std::fs::write(r.path.join("b.bin"), [0u8, 2]).unwrap();
    let c2 = r.commit("added.txt", "added\n", "2");
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "commits", "commits": [{"root": r.path, "hash": c2}]}), json!({})).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);

    r.write("del.txt", "1\n2\nmine\n");
    r.write("new.txt", "mine\n");
    r.write("added.txt", "mine\n");
    std::fs::write(r.path.join("b.bin"), [0u8, 3]).unwrap();
    let f = parse(&env, &p, &text, false).await;
    assert!(f.iter().all(|f| f["applicable"] == "conflict"), "{f:#?}");
    let v = apply_all(&env, &p, &text, false).await;
    assert_eq!(v["applied"], 0, "{v}");
    let mut reasons: Vec<&str> = v["errors"].as_array().unwrap().iter().map(|e| e["reason"].as_str().unwrap()).collect();
    reasons.sort();
    assert_eq!(reasons, ["binaryMismatch", "fileExists", "localChanges"]);
    assert_eq!((&v["conflicts"][0]["path"], &v["conflicts"][0]["patched"]), (&json!("added.txt"), &json!("added\n")));
    assert_eq!((r.read("del.txt"), r.read("new.txt"), r.read("added.txt"), r.read("old.txt")), ("1\n2\nmine\n".into(), "mine\n".into(), "mine\n".into(), numbered(9)));
    assert_eq!(std::fs::read(r.path.join("b.bin")).unwrap(), [0, 3]);
}

#[tokio::test]
async fn rename_conflict_keeps_content_under_new_name() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a/x.txt", &numbered(20), "1");
    r.git(&["mv", "a/x.txt", "y.txt"]);
    r.write("y.txt", &numbered(20).replace("line 9\n", "nine\n"));
    let p = env.open(&[&r]);
    let text = create(&env, &p, json!({"kind": "local", "items": [{"root": r.path, "path": "y.txt", "oldPath": "a/x.txt"}]}), json!({})).await;
    r.git(&["reset", "-q", "--hard"]);
    let local = numbered(20).replace("line 9\n", "mine\n");
    r.write("a/x.txt", &local);
    let v = apply_all(&env, &p, &text, false).await;
    assert_eq!((&v["conflicts"][0]["path"], v["conflicts"][0]["base"].is_string()), (&json!("y.txt"), true), "{v}");
    assert!(!r.exists("a/x.txt"));
    assert_eq!(r.read("y.txt"), local);
}

#[tokio::test]
async fn untrusted_paths_are_rejected() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "1");
    let p = env.open(&[&r]);
    let new = "diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+x\n";
    #[cfg(unix)]
    {
        std::fs::create_dir(env.root_dir().join("out")).unwrap();
        std::os::unix::fs::symlink(env.root_dir().join("out"), r.path.join("link")).unwrap();
    }
    for t in [".git/hooks/pre-commit", "../evil", "d/.GIT/x", if cfg!(unix) { "link/x" } else { ".git/x" }] {
        let v = env.ok("patch.apply", json!({"project": p.id, "text": new, "files": [{"index": 0, "target": target(&r, t), "strip": 0}]})).await;
        assert_eq!((&v["applied"], v["errors"].as_array().unwrap().len()), (&json!(0), 1), "{t}");
    }
    assert!(!r.exists(".git/hooks/pre-commit") && !env.root_dir().join("evil").exists() && !env.root_dir().join("out/x").exists());
    let f = |i: usize, root: &std::path::Path| json!({"project": p.id, "text": new, "files": [{"index": i, "target": {"root": root, "path": "n"}, "strip": 0}]});
    assert_eq!(env.rpc("patch.apply", f(5, &r.path)).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("patch.apply", f(0, &env.root_dir())).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test]
async fn file_format_is_preserved() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let crlf = numbered(12).replace('\n', "\r\n");
    r.write("bom.txt", &format!("\u{feff}{crlf}"));
    r.commit("mixed.txt", "a\r\nb\nc\r\nd\n", "1");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(r.path.join("bom.txt"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let p = env.open(&[&r]);
    // 补丁本身可以是 LF 或 CRLF
    let t = "--- a/bom.txt\n+++ b/bom.txt\n@@ -4,3 +4,4 @@\n line 4\n-line 5\n+five\n+5.5\n line 6\n--- a/mixed.txt\n+++ b/mixed.txt\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n d\n";
    assert_eq!(apply_all(&env, &p, &t.replace('\n', "\r\n"), false).await["applied"], 2);
    assert_eq!(r.read("bom.txt"), format!("\u{feff}{}", crlf.replace("line 5\r\n", "five\r\n5.5\r\n")));
    assert_eq!(r.read("mixed.txt"), "a\r\nB\nc\r\nd\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(r.path.join("bom.txt")).unwrap().permissions().mode() & 0o777, 0o755);
    }
    // 新建的 CRLF 文件保持 CRLF
    let t = "diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+x\r\n+y\r\n";
    apply_all(&env, &p, t, false).await;
    assert_eq!(r.read("n"), "x\r\ny\r\n");
    assert_eq!(r.git(&["ls-files", "n"]), "n");
}

#[tokio::test]
async fn random_cross_check_with_git() {
    use rand::{rngs::StdRng, Rng, SeedableRng};
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let mut rng = StdRng::seed_from_u64(4);
    let mut text = |n: usize| {
        let mut s = (0..rng.random_range(0..n)).map(|_| ["a", "b", "", "c d", "}", "汉"][rng.random_range(0..6)]).collect::<Vec<_>>().join("\n");
        if rng.random_bool(0.6) {
            s.push('\n');
        }
        s
    };
    for i in 0..60 {
        r.write(&format!("f {i}"), &text(25));
    }
    r.commit("z", "z\n", "1");
    for i in 0..60 {
        r.write(&format!("f {i}"), &text(25));
    }
    r.commit("z", "zz\n", "2");
    let p = env.open(&[&r]);
    let t = create(&env, &p, json!({"kind": "commits", "commits": [{"root": r.path, "hash": r.head()}]}), json!({})).await;
    let after = r.git(&["rev-parse", "HEAD^{tree}"]);
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    let before = r.git(&["rev-parse", "HEAD^{tree}"]);
    let v = apply_all(&env, &p, &t, false).await;
    assert_eq!(v["errors"], json!([]));
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), after);
    apply_all(&env, &p, &t, true).await;
    r.git(&["add", "-A"]);
    assert_eq!(r.git(&["write-tree"]), before);
}

#[cfg(unix)]
#[tokio::test]
async fn symlinks_use_git_apply() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "1");
    std::os::unix::fs::symlink("a", r.path.join("l n")).unwrap();
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "2"]);
    let p = env.open(&[&r]);
    let t = create(&env, &p, json!({"kind": "commits", "commits": [{"root": r.path, "hash": r.head()}]}), json!({})).await;
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    let v = apply_all(&env, &p, &t, false).await;
    assert_eq!(v["applied"], 1, "{v}");
    assert_eq!(std::fs::read_link(r.path.join("l n")).unwrap().to_str(), Some("a"));
}

#[tokio::test]
async fn many_new_files_and_ignored_ones() {
    let env = TestEnv::new().await;
    let r = env.repo("a");
    r.commit(".gitignore", "*.log\n", "init");
    let text: String = (0..1500).map(|i| if i == 700 { "x.log".into() } else { format!("d/{i} 中.txt") }).map(|p: String| format!("--- /dev/null\n+++ b/{p}\n@@ -0,0 +1 @@\n+x\n")).collect();
    let p = env.open(&[&r]);
    let t = std::time::Instant::now();
    assert_eq!(apply_all(&env, &p, &text, false).await["applied"], 1500);
    println!("apply {:?}", t.elapsed());
    assert!(r.path.join("x.log").exists());
    // 被忽略的文件加不进版本控制，但不影响同批的其他文件。
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]).lines().count(), 1499);
}

#[tokio::test]
async fn partial_failure_can_be_rolled_back() {
    let env = TestEnv::new().await;
    let r = env.repo("a");
    r.write("m.txt", &numbered(20));
    r.write("old.txt", "x\ny\nz\n");
    r.write("c.txt", "one\n");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "init"]);
    let patch = r.path.clone();
    r.write("m.txt", &numbered(20).replace("line 3\n", "line three\n"));
    r.git(&["mv", "old.txt", "new.txt"]);
    r.write("dir/sub/added.txt", "hi\n");
    r.write("c.txt", "patched\n");
    r.git(&["add", "-A"]);
    let text = r.git(&["diff", "--cached", "-M", "HEAD"]);
    r.git(&["reset", "-q", "--hard"]);
    // 目标已有别的内容，三方合并会冲突；m.txt 另有已暂存与未暂存的改动。
    std::fs::write(patch.join("c.txt"), "mine\n").unwrap();
    r.write("m.txt", &numbered(20).replace("line 18\n", "staged\n"));
    r.git(&["add", "m.txt"]);
    r.write("m.txt", &numbered(20).replace("line 18\n", "staged\n").replace("line 19\n", "worktree\n"));
    let snap = |r: &TestRepo| (r.git(&["status", "--porcelain", "-uall"]), r.git(&["diff"]), r.git(&["ls-files", "-s"]));
    let before = snap(&r);
    let p = env.open(&[&r]);
    let v = apply_all(&env, &p, &text, false).await;
    assert_eq!((&v["applied"], v["conflicts"].as_array().unwrap().len()), (&json!(3), 1), "{v}");
    assert!(r.path.join("dir/sub/added.txt").exists() && r.path.join("new.txt").exists());
    let id = v["snapshot"].as_str().expect("snapshot");
    env.ok("patch.rollback", json!({"project": p.id, "snapshot": id})).await;
    assert_eq!(snap(&r), before);
    assert!(!r.path.join("dir").exists() && r.path.join("old.txt").exists());
    assert_eq!(env.rpc("patch.rollback", json!({"project": p.id, "snapshot": id})).await.unwrap_err().code, "notFound");
}

#[tokio::test]
async fn overwrite_remap_and_encoding() {
    let env = TestEnv::new().await;
    let r = env.repo("a");
    r.write("sub/f.txt", "a\nb\nc\n");
    r.write("exists.txt", "mine\n");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "init"]);
    let p = env.open(&[&r]);
    let text = "diff --git a/x/y/f.txt b/x/y/f.txt\n--- a/x/y/f.txt\n+++ b/x/y/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\ndiff --git a/exists.txt b/exists.txt\nnew file mode 100644\n--- /dev/null\n+++ b/exists.txt\n@@ -0,0 +1 @@\n+theirs\n";
    let files = |t: Value, strip: usize| json!([{"index": 0, "target": t, "strip": strip}]);
    let check = env.ok("patch.check", json!({"project": p.id, "text": text, "files": [{"index": 0, "target": target(&r, "sub/f.txt"), "strip": 2}, {"index": 0, "target": target(&r, "none.txt"), "strip": 2}, {"index": 0, "target": null, "strip": 0}]})).await;
    assert_eq!(check, json!(["ok", "missingBase", "missingBase"]));
    let v = env.ok("patch.preview", json!({"project": p.id, "text": text, "files": files(target(&r, "sub/f.txt"), 2)})).await;
    assert_eq!((&v["local"], &v["patched"], &v["path"]), (&json!("a\nb\nc\n"), &json!("a\nB\nc\n"), &json!("sub/f.txt")));
    let v = env.ok("patch.preview", json!({"project": p.id, "text": text, "files": files(Value::Null, 0)})).await;
    assert_eq!((&v["applicable"], &v["patched"]), (&json!("missingBase"), &json!("a\nB\nc\n")));
    let apply = |ow: bool| json!({"project": p.id, "text": text, "files": [{"index": 1, "target": target(&r, "exists.txt"), "strip": 0, "overwrite": ow}]});
    assert_eq!(env.ok("patch.apply", apply(false)).await["conflicts"].as_array().unwrap().len(), 1);
    let v = env.ok("patch.apply", apply(true)).await;
    assert_eq!((&v["applied"], v.get("snapshot")), (&json!(1), None));
    assert_eq!(std::fs::read_to_string(r.path.join("exists.txt")).unwrap(), "theirs\n");
    // 编码。
    let f = env.root_dir().join("o/p.patch");
    env.ok("patch.save", json!({"path": f, "text": "caf\u{e9}\n", "encoding": "ISO-8859-1"})).await;
    assert_eq!(std::fs::read(&f).unwrap(), b"caf\xe9\n");
    assert_eq!(env.rpc("patch.save", json!({"path": f, "text": "\u{4e2d}", "encoding": "ISO-8859-1"})).await.unwrap_err().code, "unencodable");
    env.ok("patch.save", json!({"path": f, "text": "\u{4e2d}", "encoding": "UTF-16LE"})).await;
    assert_eq!(std::fs::read(&f).unwrap(), [0xff, 0xfe, 0x2d, 0x4e]);
}

#[tokio::test(flavor = "multi_thread")]
async fn diff_load_decodes_both_sides_alike() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    std::fs::write(r.path.join("gbk.txt"), b"\xD6\xD0\xCE\xC4\n\xB2\xE2\xCA\xD4\n").unwrap();
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "gbk"]);
    std::fs::write(r.path.join("gbk.txt"), b"\xD6\xD0\xCE\xC4\n\xB2\xE2\n").unwrap();
    let p = env.ok("diff.load", json!({"left": {"kind": "revision", "root": r.path, "rev": "HEAD", "path": "gbk.txt"}, "right": {"kind": "worktree", "root": r.path, "path": "gbk.txt"}})).await;
    assert_eq!((&p["left"]["text"], &p["right"]["text"]), (&json!("中文\n测试\n"), &json!("中文\n测\n")));
    assert_eq!(p["left"]["encoding"], p["right"]["encoding"]);
}

/// 部分选择的补丁只含选中的行：autocrlf 下库里已是 CRLF 的文件、重命名后的文件都不能整份变化。
#[tokio::test(flavor = "multi_thread")]
async fn partial_patch_keeps_unselected_lines() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let changed = |t: &str| {
        let n = |c: char| t.lines().filter(|l| l.starts_with(c) && !l.starts_with(&c.to_string().repeat(3))).count();
        (n('-'), n('+'))
    };
    let item = |path: &str, old: Option<&str>, work: &[u8], line: usize| {
        json!({"kind": "local", "items": [{"root": r.path, "path": path, "oldPath": old, "selection": {"base": [[line, line + 1]], "work": [[line, line + 1]], "workHash": hash(work)}}]})
    };
    let crlf = numbered(20).replace('\n', "\r\n");
    r.write("f", &crlf);
    let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
    std::fs::write(r.path.join("g.c"), gbk("int a;\n// 这是一行中文注释\nint b;\nint c;\n")).unwrap();
    r.commit("old", &crlf, "base");
    r.git(&["config", "core.autocrlf", "true"]);
    let p = env.open(&[&r]);

    let work = crlf.replace("line 2\r", "two\r").replace("line 9\r", "nine\r");
    r.write("f", &work);
    let t = create(&env, &p, item("f", None, work.as_bytes(), 1), json!({})).await;
    assert_eq!(changed(&t), (1, 1), "{t}");
    assert!(t.contains("+two\r\n") && !t.contains("nine"), "{t}");

    r.git(&["mv", "old", "new"]);
    r.write("new", &work);
    let t = create(&env, &p, item("new", Some("old"), work.as_bytes(), 1), json!({})).await;
    assert_eq!(changed(&t), (1, 1), "{t}");
    assert!(t.contains("rename from old\n"), "{t}");

    // 工作区已整份转成 UTF-8，只选了其中一行。
    let work = "int A;\n// 这是一行中文注释\nint b;\nint C;\n";
    r.write("g.c", work);
    let t = create(&env, &p, item("g.c", None, work.as_bytes(), 0), json!({})).await;
    assert_eq!(changed(&t), (1, 1), "{t}");
    assert!(t.contains("+int A;\n") && t.contains(" // 这是一行中文注释\n"), "{t}");
}

/// 一个补丁文件里可以有多种编码的文件；整体仍无法还原时报错，不把替代字符写进工作区。
#[tokio::test]
async fn patch_file_with_several_encodings() {
    let env = TestEnv::new().await;
    let f = env.root_dir().join("x.patch");
    let part = |name: &str, line: &[u8]| [format!("diff --git a/{name} b/{name}\nnew file mode 100644\n--- /dev/null\n+++ b/{name}\n@@ -0,0 +1 @@\n+").as_bytes(), line, b"\n"].concat();
    let gbk = encoding_rs::GBK.encode("第一行中文内容，用来识别编码").0.into_owned();
    std::fs::write(&f, [part("u", "表情\u{1F600}".as_bytes()), part("g", &gbk)].concat()).unwrap();
    let t = env.ok("patch.readFile", json!({"path": f})).await["text"].as_str().unwrap().to_string();
    assert!(t.contains("+表情\u{1F600}\n") && t.contains("+第一行中文内容，用来识别编码\n"), "{t}");
    std::fs::write(&f, [&[0xEF, 0xBB, 0xBF][..], &part("bad", b"ok \xFF\xFE")].concat()).unwrap();
    assert_eq!(env.rpc("patch.readFile", json!({"path": f})).await.unwrap_err().code, "lossyText");
}

/// 含无法还原字节的文件不能进入手动合并：界面拿到的文本已经不是原内容。
#[tokio::test(flavor = "multi_thread")]
async fn undecodable_file_is_not_offered_for_merge() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let bytes = b"\xEF\xBB\xBFa\n\xD6\xD0\xCE\xC4\nlocal\n";
    std::fs::write(r.path.join("f"), bytes).unwrap();
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "1"]);
    let p = env.open(&[&r]);
    let t = "--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n-other\n+new\n more\ndiff --git a/f b/f\nnew file mode 100644\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";
    let files = json!([{"index": 0, "target": target(&r, "f"), "strip": 0}, {"index": 1, "target": target(&r, "f"), "strip": 0}]);
    let v = env.ok("patch.apply", json!({"project": p.id, "text": t, "files": files})).await;
    assert_eq!((&v["conflicts"], &v["errors"][0]["reason"], &v["errors"][1]["reason"]), (&json!([]), &json!("encoding"), &json!("encoding")), "{v}");
    assert_eq!(std::fs::read(r.path.join("f")).unwrap(), bytes);
}
