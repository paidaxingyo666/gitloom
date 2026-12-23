mod common;
use common::{TestEnv, TestRepo};
use serde_json::{json, Value};

const F: &str = "目录 1/文 件'\"[x].txt";

// Windows 文件名不允许引号，换用等价的空格/中文/方括号组合。
fn name() -> &'static str {
    if cfg!(windows) { "目录 1/文 件'[x].txt" } else { F }
}

fn id(r: &TestRepo, p: &str) -> Value {
    json!({"root": r.path, "path": p})
}

/// main 与 side 对 `name()` 有内容冲突，另有修改/删除冲突；当前在 main。
fn diverged(env: &TestEnv, repo: &str) -> TestRepo {
    let r = env.repo(repo);
    r.write(name(), "base\n");
    r.write("ours gone", "base\n");
    r.write("theirs gone", "base\n");
    r.commit("glob", "g\n", "基础 base");
    r.git(&["checkout", "-q", "-b", "side"]);
    r.write(name(), "side\n");
    r.write("ours gone", "side\n");
    std::fs::remove_file(r.path.join("theirs gone")).unwrap();
    r.commit("both", "side\n", "side 提交\n\n正文");
    r.git(&["checkout", "-q", "main"]);
    r.write(name(), "main\n");
    r.write("theirs gone", "main\n");
    std::fs::remove_file(r.path.join("ours gone")).unwrap();
    r.commit("both", "main\n", "main 提交");
    r
}

fn sides(list: &Value) -> Vec<(String, String, String)> {
    let s = |v: &Value| v.as_str().unwrap().to_string();
    let mut v: Vec<_> = list.as_array().unwrap().iter().map(|f| (s(&f["path"]), s(&f["ours"]), s(&f["theirs"]))).collect();
    v.sort();
    v
}
fn t(a: &str, b: &str, c: &str) -> (String, String, String) {
    (a.into(), b.into(), c.into())
}

#[tokio::test(flavor = "multi_thread")]
async fn merge_list_load_accept_restore() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "带空格 repo");
    let p = env.open(&[&r]);
    assert_eq!(env.ok("conflict.list", json!({"project": p.id})).await, json!([]));
    assert!(!r.try_git(&["merge", "side"]).0);

    let list = env.ok("conflict.list", json!({"project": p.id})).await;
    let mut want = vec![t(name(), "modified", "modified"), t("both", "added", "added"), t("ours gone", "deleted", "modified"), t("theirs gone", "modified", "deleted")];
    want.sort();
    assert_eq!(sides(&list), want);
    assert_eq!(list[0]["root"], r.root());

    let m = env.ok("conflict.load", json!({"file": id(&r, name())})).await;
    assert_eq!((&m["left"]["text"], &m["base"]["text"], &m["right"]["text"]), (&json!("main\n"), &json!("base\n"), &json!("side\n")));
    assert!(m["current"]["text"].as_str().unwrap().contains("<<<<<<<"));
    assert_eq!((&m["leftTitle"]["kind"], &m["leftTitle"]["branch"], &m["rightTitle"]["branch"]), (&json!("branch"), &json!("main"), &json!("side")));
    assert_eq!(m["rightTitle"]["range"], json!({"from": r.git(&["merge-base", "main", "side"]), "to": r.git(&["rev-parse", "side"])}));
    // 双方新增：基准为空且不存在。
    let m = env.ok("conflict.load", json!({"file": id(&r, "both")})).await;
    assert_eq!((&m["base"]["exists"], &m["base"]["text"]), (&json!(false), &json!("")));
    let m = env.ok("conflict.load", json!({"file": id(&r, "ours gone")})).await;
    assert_eq!((&m["left"]["exists"], &m["right"]["exists"]), (&json!(false), &json!(true)));
    assert_eq!(env.rpc("conflict.load", json!({"file": id(&r, "glob")})).await.unwrap_err().code, "notConflicted");

    // 批量接受我方：含删除侧；未冲突的文件只报告、不改动。
    r.write("glob", "local edit\n");
    let files = json!([id(&r, name()), id(&r, "ours gone"), id(&r, "glob")]);
    let res = env.ok("conflict.accept", json!({"files": files, "side": "yours"})).await;
    assert_eq!((&res["errors"][0]["reason"], &res["errors"][0]["files"]), (&json!("notConflicted"), &json!(["glob"])));
    assert_eq!(r.read("glob"), "local edit\n");
    assert_eq!(r.read(name()), "main\n");
    assert!(!r.exists("ours gone"));
    let res = env.ok("conflict.accept", json!({"files": [id(&r, "both"), id(&r, "theirs gone")], "side": "theirs"})).await;
    assert_eq!(res["errors"], json!([]));
    assert_eq!(r.read("both"), "side\n");
    assert!(!r.exists("theirs gone"));
    assert_eq!(r.git(&["ls-files", "-u"]), "");
    let ev = env.events_named("repo.changed");
    assert_eq!(ev[0]["kinds"], json!(["worktree", "index"]));

    // 撤回：内容冲突重新出现标记，修改/删除冲突恢复 stage 与文件。
    let files = json!([id(&r, name()), id(&r, "ours gone"), id(&r, "theirs gone"), id(&r, "both"), id(&r, "glob")]);
    let res = env.ok("conflict.restore", json!({"files": files})).await;
    assert_eq!((res["errors"].as_array().unwrap().len(), &res["errors"][0]["reason"]), (1, &json!("notRestorable")));
    assert_eq!(r.read("glob"), "local edit\n");
    assert!(r.read(name()).contains(">>>>>>>"));
    assert_eq!((r.read("ours gone"), r.read("theirs gone")), ("side\n".into(), "main\n".into()));
    assert_eq!(sides(&env.ok("conflict.list", json!({"project": p.id})).await), want);
}

#[tokio::test(flavor = "multi_thread")]
async fn rebase_swaps_sides() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "r");
    r.git(&["checkout", "-q", "side"]);
    assert!(!r.try_git(&["rebase", "main"]).0);
    let p = env.open(&[&r]);
    // “你的”是正在变基的 side，尽管 git 的 ours 是 main。
    let list = env.ok("conflict.list", json!({"project": p.id})).await;
    assert!(sides(&list).contains(&t("ours gone", "modified", "deleted")));
    let m = env.ok("conflict.load", json!({"file": id(&r, name())})).await;
    assert_eq!((&m["left"]["text"], &m["right"]["text"], &m["reversed"]), (&json!("side\n"), &json!("main\n"), &json!(true)));
    let (l, rt) = (&m["leftTitle"], &m["rightTitle"]);
    assert_eq!((&l["kind"], &l["branch"], &l["subject"]), (&json!("rebaseCommit"), &json!("side"), &json!("side 提交")));
    assert_eq!((&l["message"], &l["author"]["name"]), (&json!("side 提交\n\n正文"), &json!("Tester")));
    assert_eq!((&rt["kind"], &rt["branch"]), (&json!("rebaseOnto"), &json!("main")));
    env.ok("conflict.accept", json!({"files": [id(&r, name()), id(&r, "ours gone")], "side": "yours"})).await;
    assert_eq!((r.read(name()), r.read("ours gone")), ("side\n".into(), "side\n".into()));
    env.ok("conflict.accept", json!({"files": [id(&r, "theirs gone"), id(&r, "both")], "side": "theirs"})).await;
    assert_eq!((r.read("theirs gone"), r.read("both")), ("main\n".into(), "main\n".into()));
    assert_eq!(r.git(&["ls-files", "-u"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn cherry_pick_revert_and_stash_titles() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "r");
    let side = r.git(&["rev-parse", "side"]);
    assert!(!r.try_git(&["cherry-pick", "side"]).0);
    let ti = env.ok("conflict.titles", json!({"root": r.path})).await;
    assert_eq!((&ti["left"]["kind"], &ti["right"]["kind"], &ti["right"]["hash"], &ti["reversed"]), (&json!("local"), &json!("cherryPick"), &json!(side), &json!(false)));
    let m = env.ok("conflict.load", json!({"file": id(&r, name())})).await;
    assert_eq!((&m["left"]["text"], &m["right"]["text"]), (&json!("main\n"), &json!("side\n")));
    r.git(&["cherry-pick", "--abort"]);

    r.commit(name(), "later\n", "later");
    assert!(!r.try_git(&["revert", "HEAD~1"]).0);
    let ti = env.ok("conflict.titles", json!({"root": r.path})).await;
    assert_eq!((&ti["right"]["kind"], &ti["right"]["subject"]), (&json!("revert"), &json!("main 提交")));
    r.git(&["revert", "--abort"]);

    // 恢复自动保存的改动：没有状态标记，由调用方指定反转。
    r.write(name(), "stashed\n");
    r.git(&["stash"]);
    r.commit(name(), "pulled\n", "pulled");
    assert!(!r.try_git(&["stash", "pop"]).0);
    let f = id(&r, name());
    let m = env.ok("conflict.load", json!({"file": f, "reversed": true})).await;
    assert_eq!((&m["left"]["text"], &m["right"]["text"]), (&json!("stashed\n"), &json!("pulled\n")));
    assert_eq!((&m["leftTitle"]["kind"], &m["rightTitle"]["branch"]), (&json!("stash"), &json!("main")));
    let m = env.ok("conflict.load", json!({"file": f})).await;
    assert_eq!((&m["left"]["text"], &m["leftTitle"]["kind"]), (&json!("pulled\n"), &json!("local")));
    env.ok("conflict.accept", json!({"files": [f], "side": "yours", "reversed": true})).await;
    assert_eq!(r.read(name()), "stashed\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_submodule_conflicts() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let (a, b, c) = ("1".repeat(40), "2".repeat(40), "3".repeat(40));
    let link = |h: &str| r.git(&["update-index", "--add", "--cacheinfo", &format!("160000,{h},子 模块")]);
    let body = "1\n2\n3\n4\n5\n6\n";
    r.write("old name", body);
    r.git(&["add", "-A"]);
    link(&a);
    r.git(&["commit", "-qm", "base"]);
    r.git(&["checkout", "-q", "-b", "side"]);
    r.git(&["mv", "old name", "side name"]);
    link(&b);
    r.git(&["commit", "-qm", "s"]);
    r.git(&["checkout", "-q", "main"]);
    r.git(&["mv", "old name", "主 name"]);
    link(&c);
    r.git(&["commit", "-qm", "m"]);
    assert!(!r.try_git(&["merge", "side"]).0);
    let p = env.open(&[&r]);
    let list = env.ok("conflict.list", json!({"project": p.id})).await;
    let mut want = vec![t("old name", "deleted", "deleted"), t("side name", "deleted", "added"), t("主 name", "added", "deleted"), t("子 模块", "modified", "modified")];
    want.sort();
    assert_eq!(sides(&list), want);
    assert_eq!(list.as_array().unwrap().iter().find(|f| f["path"] == "子 模块").unwrap()["submodule"], json!(true));
    let m = env.ok("conflict.load", json!({"file": id(&r, "子 模块")})).await;
    assert_eq!((&m["left"]["submoduleCommit"], &m["right"]["submoduleCommit"]), (&json!(c), &json!(b)));
    let e = env.rpc("conflict.resolve", json!({"file": id(&r, "子 模块"), "text": "", "encoding": "UTF-8", "bom": false, "eol": "lf"})).await.unwrap_err();
    assert_eq!(e.code, "notMergeable");

    let files: Vec<Value> = want.iter().map(|w| id(&r, &w.0)).collect();
    let res = env.ok("conflict.accept", json!({"files": files, "side": "theirs"})).await;
    assert_eq!(res["errors"], json!([]));
    assert_eq!(r.git(&["ls-files", "-u"]), "");
    assert!(r.exists("side name") && !r.exists("主 name"));
    assert!(r.git(&["ls-files", "-s"]).contains(&b));
}

#[tokio::test(flavor = "multi_thread")]
async fn resolve_keeps_encoding_and_mode() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let gbk = |s: &str| encode_gbk(s);
    let put = |s: &str, m: &str| {
        std::fs::write(r.path.join("脚本.sh"), gbk(s)).unwrap();
        r.git(&["add", "-A"]);
        r.git(&["update-index", "--chmod=+x", "脚本.sh"]);
        r.git(&["commit", "-qm", m]);
        r.git(&["checkout", "-q", "--", "."]);
    };
    put("第一行中文内容\r\n第二行也是中文\r\n", "b");
    r.git(&["checkout", "-q", "-b", "side"]);
    put("第一行中文内容\r\n第二行来自分支\r\n", "s");
    r.git(&["checkout", "-q", "main"]);
    put("第一行中文内容\r\n第二行来自主干\r\n", "m");
    r.try_git(&["merge", "side"]);
    let f = id(&r, "脚本.sh");
    let m = env.ok("conflict.load", json!({"file": f})).await;
    assert_eq!((&m["left"]["encoding"], &m["left"]["eol"]), (&json!("GBK"), &json!("crlf")));
    let args = |text: &str, enc: &str, eol: &str| json!({"file": f, "text": text, "encoding": enc, "bom": false, "eol": eol});

    let before = std::fs::read(r.path.join("脚本.sh")).unwrap();
    assert_eq!(env.rpc("conflict.resolve", args("emoji \u{1F600}", "GBK", "crlf")).await.unwrap_err().code, "unencodable");
    let mut stale = args("x", "GBK", "crlf");
    stale["expectedHash"] = json!("0".repeat(40));
    assert_eq!(env.rpc("conflict.resolve", stale).await.unwrap_err().code, "fileChanged");
    // git add 失败（索引被占用）时必须放回带冲突标记的原文件。
    std::fs::write(r.path.join(".git/index.lock"), "").unwrap();
    assert_eq!(env.rpc("conflict.resolve", args("x\n", "GBK", "crlf")).await.unwrap_err().code, "git");
    std::fs::remove_file(r.path.join(".git/index.lock")).unwrap();
    assert_eq!(std::fs::read(r.path.join("脚本.sh")).unwrap(), before);
    assert_ne!(r.git(&["ls-files", "-u"]), "");

    env.ok("conflict.resolve", args("合并结果\n两行\n", "GBK", "crlf")).await;
    assert_eq!(std::fs::read(r.path.join("脚本.sh")).unwrap(), gbk("合并结果\r\n两行\r\n"));
    let staged = r.git(&["ls-files", "-s"]);
    assert!(staged.starts_with(if cfg!(windows) { "100" } else { "100755" }), "{staged}");
    assert_eq!(r.git(&["ls-files", "-u"]), "");
    assert_eq!(env.rpc("conflict.resolve", args("x\n", "GBK", "crlf")).await.unwrap_err().code, "notConflicted");
}

fn encode_gbk(s: &str) -> Vec<u8> {
    gitcore::util::encode_text(s, "GBK", false, "lf")
}

#[tokio::test(flavor = "multi_thread")]
async fn recursive_base_and_binary() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    std::fs::write(r.path.join("i.png"), [0u8, 1, 2]).unwrap();
    r.commit("f", "0\n", "base");
    // 交叉合并：两个合并基，虚拟基准含冲突标记。
    r.git(&["checkout", "-q", "-b", "side"]);
    let s1 = r.commit("f", "s1\n", "s1");
    r.git(&["checkout", "-q", "main"]);
    let m1 = r.commit("f", "m1\n", "m1");
    r.try_git(&["merge", &s1]);
    r.write("f", "m2\n");
    std::fs::write(r.path.join("i.png"), [0u8, 1, 3]).unwrap();
    r.git(&["commit", "-qam", "m2"]);
    r.git(&["checkout", "-q", "side"]);
    r.try_git(&["merge", &m1]);
    r.write("f", "s2\n");
    std::fs::write(r.path.join("i.png"), [0u8, 1, 4]).unwrap();
    r.git(&["commit", "-qam", "s2"]);
    r.git(&["checkout", "-q", "main"]);
    assert!(!r.try_git(&["merge", "side"]).0);
    assert!(r.git(&["cat-file", "-p", ":1:f"]).contains("<<<<<<<"));
    let m = env.ok("conflict.load", json!({"file": id(&r, "f")})).await;
    assert!(["m1\n", "s1\n"].contains(&m["base"]["text"].as_str().unwrap()), "{}", m["base"]);
    let m = env.ok("conflict.load", json!({"file": id(&r, "i.png")})).await;
    assert_eq!((&m["right"]["binary"], &m["right"]["text"], &m["right"]["imageDataUrl"]), (&json!(true), &json!(""), &json!("data:image/png;base64,AAEE")));
}

/// 打开历史并等到完整结果。
async fn history(env: &TestEnv, args: Value) -> Vec<Value> {
    let h = env.ok("history.open", args).await;
    if h["complete"] == json!(true) {
        return h["revisions"].as_array().unwrap().clone();
    }
    for _ in 0..500 {
        if let Some(e) = env.events_named("history.updated").into_iter().find(|e| e["historyId"] == h["historyId"]) {
            assert_eq!(e.get("error"), None);
            return e["revisions"].as_array().unwrap().clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("history not completed");
}
fn col(v: &[Value], k: &str) -> Vec<String> {
    v.iter().map(|r| r[k].as_str().unwrap_or("-").to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn history_follows_renames_through_merges() {
    let env = TestEnv::new().await;
    let r = env.repo("历史 repo");
    let args = |p: &str| json!({"root": r.path, "path": p, "isDirectory": false});
    assert_eq!(history(&env, args("x")).await.len(), 0);
    let body: String = (0..20).map(|i| format!("line {i}\n")).collect();
    r.commit("旧 名.txt", &body, "add");
    r.commit("other", "o", "unrelated");
    // side 修改旧路径，main 重命名后再改；合并把两边都保留下来。
    r.git(&["checkout", "-q", "-b", "side"]);
    r.commit("旧 名.txt", &body.replace("line 1\n", "side\n"), "side edit");
    r.git(&["checkout", "-q", "main"]);
    std::fs::create_dir_all(r.path.join("d")).unwrap();
    r.git(&["mv", "旧 名.txt", "d/新[1].txt"]);
    r.git(&["commit", "-qm", "rename"]);
    r.commit("d/新[1].txt", &body.replace("line 18\n", "main\n"), "main edit");
    r.git(&["merge", "-q", "side", "-m", "merge side"]);
    // 只有一侧改动该文件的合并不出现。
    r.git(&["checkout", "-q", "-b", "noise", "HEAD~1"]);
    r.commit("other", "o2", "noise");
    r.git(&["checkout", "-q", "main"]);
    r.git(&["merge", "-q", "noise", "-m", "trivial merge"]);
    r.write("d/新1.txt", "glob decoy");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "decoy"]);

    let h = history(&env, args("d/新[1].txt")).await;
    let subjects = col(&h, "subject");
    assert_eq!(subjects[0], "merge side", "{subjects:?}");
    assert!(!subjects.contains(&"trivial merge".into()) && !subjects.contains(&"decoy".into()), "{subjects:?}");
    let ren = h.iter().find(|x| x["subject"] == "rename").unwrap();
    assert_eq!((&ren["status"], &ren["path"], &ren["previousPath"]), (&json!("renamed"), &json!("d/新[1].txt"), &json!("旧 名.txt")));
    let add = h.last().unwrap();
    assert_eq!((&add["subject"], &add["status"], &add["path"], &add["previousPath"]), (&json!("add"), &json!("added"), &json!("旧 名.txt"), &json!(null)));
    assert_eq!(h[0]["parents"].as_array().unwrap().len(), 2);
    assert_eq!(h[0]["previousPath"], json!("d/新[1].txt"));
    assert_eq!(ren["parents"], json!([r.git(&["rev-parse", &format!("{}^", ren["hash"].as_str().unwrap())])]));

    // 本地尚未提交的改名仍能查到历史；startRev 从旧版本开始。
    r.git(&["mv", "d/新[1].txt", "local"]);
    assert_eq!(history(&env, args("local")).await.len(), h.len());
    let old = history(&env, json!({"root": r.path, "path": "旧 名.txt", "isDirectory": false, "startRev": "side"})).await;
    assert_eq!(col(&old, "subject"), ["side edit", "add"]);

    let e = env.rpc("history.open", json!({"root": r.path, "path": "x", "isDirectory": false, "startRev": "nope"})).await.unwrap_err();
    assert_eq!(e.code, "notFound");
    let e = env.rpc("history.open", json!({"root": r.path, "path": "x", "isDirectory": false, "startRev": "--all"})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn history_all_branches_and_get() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("旧 名", "1\n", "one");
    r.git(&["mv", "旧 名", "b"]);
    r.git(&["commit", "-qm", "mv"]);
    r.git(&["checkout", "-qb", "side"]);
    r.commit("b", "side\n", "on side");
    r.git(&["checkout", "-q", "-"]);
    let q = |all: bool| json!({"root": r.path, "path": "b", "isDirectory": false, "allBranches": all});
    assert_eq!(col(&history(&env, q(false)).await, "subject"), ["mv", "one"]);
    let all = history(&env, q(true)).await;
    assert_eq!(col(&all, "subject"), ["on side", "mv", "one"]);

    // 路径不同：先改名回历史路径。
    env.ok("history.get", json!({"root": r.path, "rev": all[2]["hash"], "path": "旧 名", "localPath": "b"})).await;
    assert_eq!((r.read("旧 名"), r.path.join("b").exists()), ("1\n".to_string(), false));
    r.git(&["reset", "-q", "--hard"]);
    // 该修订没有此文件：删除；本地缺失：重新创建并加入暂存区。
    env.ok("history.get", json!({"root": r.path, "rev": all[2]["hash"], "path": "b", "localPath": "b"})).await;
    assert!(!r.path.join("b").exists());
    env.ok("history.get", json!({"root": r.path, "rev": "side", "path": "b", "localPath": "b"})).await;
    assert_eq!(r.read("b"), "side\n");
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]).trim(), "b");
}

#[tokio::test(flavor = "multi_thread")]
async fn history_get_never_overwrites_another_file() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let old = r.commit("a.txt", "old\n", "one");
    r.git(&["mv", "a.txt", "new.txt"]);
    r.git(&["commit", "-qm", "mv"]);
    std::fs::remove_file(r.path.join("new.txt")).unwrap();
    r.write("a.txt", "mine\n");
    let get = || json!({"root": r.path, "rev": old, "path": "a.txt", "localPath": "new.txt"});
    // 本地文件已删除时也要检查旧路径。
    let e = env.rpc("history.get", get()).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details), ("fileExists", Some(json!({"files": ["a.txt"]}))));
    assert_eq!(r.read("a.txt"), "mine\n");
    assert_eq!(r.git(&["status", "--porcelain"]), " D new.txt\n?? a.txt");
    std::fs::remove_file(r.path.join("a.txt")).unwrap();
    env.ok("history.get", get()).await;
    assert_eq!(r.read("a.txt"), "old\n");
}

/// 仅大小写不同的旧路径：不区分大小写的磁盘上是同一个文件，应改名而不是拒绝。
#[tokio::test(flavor = "multi_thread")]
async fn history_get_case_only_rename() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let old = r.commit("Name", "old\n", "one");
    r.git(&["mv", "Name", "name"]);
    r.git(&["commit", "-qm", "mv"]);
    env.ok("history.get", json!({"root": r.path, "rev": old, "path": "Name", "localPath": "name"})).await;
    assert_eq!(r.git(&["ls-files"]), "Name");
    assert_eq!(r.read("Name"), "old\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn history_of_directories_deletes_and_recreation() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a b/f", "1\n", "one\n\nbody");
    r.commit("z", "1", "root file");
    r.git(&["rm", "-q", "a b/f"]);
    r.git(&["commit", "-qm", "gone"]);
    r.commit("a b/f", "other content\n", "again");
    r.git(&["checkout", "-q", "--detach"]);
    r.git(&["rm", "-q", "a b/f"]);
    r.git(&["commit", "-qm", "gone2"]);
    let h = history(&env, json!({"root": r.path, "path": "a b/f", "isDirectory": false})).await;
    assert_eq!(col(&h, "status"), ["deleted", "added", "deleted", "added"]);
    assert_eq!(h[3]["message"], json!("one\n\nbody"));
    let d = |p: &str| json!({"root": r.path, "path": p, "isDirectory": true});
    assert_eq!(col(&history(&env, d("a b")).await, "subject"), ["gone2", "again", "gone", "one"]);
    assert_eq!(history(&env, d("")).await.len(), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn history_streams_and_cancels() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    // fast-import 快速造出超过上限的历史。
    let mut s = String::new();
    for i in 0..1100 {
        let c = format!("{i}\n");
        s += &format!("commit refs/heads/main\ncommitter T <t@x> {} +0000\ndata 1\nmM 100644 inline f\ndata {}\n{c}\n", 1_700_000_000 + i, c.len());
    }
    use std::io::Write;
    let mut ch = std::process::Command::new("git").current_dir(&r.path).args(["fast-import", "--quiet"]).stdin(std::process::Stdio::piped()).spawn().unwrap();
    ch.stdin.take().unwrap().write_all(s.as_bytes()).unwrap();
    assert!(ch.wait().unwrap().success());
    let args = json!({"root": r.path, "path": "f", "isDirectory": false});
    let h = env.ok("history.open", args.clone()).await;
    if h["complete"] == json!(false) {
        assert_eq!(h["revisions"].as_array().unwrap().len(), 30);
    } else {
        assert_eq!(h["truncated"], json!(true));
    }
    assert_eq!(history(&env, args.clone()).await.len(), 1000);
    env.ok("history.close", json!({"historyId": h["historyId"]})).await;
    env.ok("history.close", json!({"historyId": "unknown"})).await;

    let eng = env.eng.clone();
    let task = tokio::spawn(async move { gitcore::rpc::rpc(&eng, "history.open", json!({"root": args["root"], "path": "f", "isDirectory": false, "taskId": "T"})).await });
    while !env.eng.cancel_task("T") {
        if task.is_finished() {
            return;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(task.await.unwrap().unwrap_err().code, "canceled");
}

#[tokio::test(flavor = "multi_thread")]
async fn selection_history_maps_lines() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n2\n3\n", "init");
    r.commit("a.txt", "1\nfoo\n2\n3\n", "add foo");
    r.commit("a.txt", "0\n1\nfoo\n2\n3\n", "above");
    r.git(&["mv", "a.txt", "重 命名.txt"]);
    r.git(&["commit", "-qm", "mv"]);
    r.commit("重 命名.txt", "0\n1\nfoo2\n2\n3\n", "change foo");
    r.write("重 命名.txt", "local\n0\n1\nfoo2\n2\n3\n");
    let v = env.ok("history.selection", json!({"root": r.path, "path": "重 命名.txt", "lines": [3, 4]})).await;
    let v = v.as_array().unwrap();
    assert_eq!(col(v, "subject"), ["change foo", "mv", "above", "add foo"]);
    assert_eq!(v.iter().map(|x| x["lines"].clone()).collect::<Vec<_>>(), [json!([2, 3]), json!([2, 3]), json!([2, 3]), json!([1, 2])]);
    assert_eq!(v.iter().map(|x| x["changed"].as_bool().unwrap()).collect::<Vec<_>>(), [true, false, false, true]);
    let v = env.ok("history.selection", json!({"root": r.path, "path": "a.txt", "lines": [0, 1], "startRev": "HEAD~3"})).await;
    assert_eq!(col(v.as_array().unwrap(), "subject"), ["add foo", "init"]);
    std::fs::write(r.path.join("bin"), [0u8; 4]).unwrap();
    assert_eq!(env.rpc("history.selection", json!({"root": r.path, "path": "bin", "lines": [0, 1]})).await.unwrap_err().code, "binary");
    assert_eq!(env.rpc("history.selection", json!({"root": r.path, "path": "none", "lines": [0, 1]})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn blame_covers_local_edits_and_renames() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c1 = r.commit("旧'x.txt", "第一行内容在此\nsecond line here\nthird line here\n", "one");
    std::fs::create_dir_all(r.path.join("目录 1")).unwrap();
    r.git(&["mv", "旧'x.txt", name()]);
    r.git(&["commit", "-qm", "mv"]);
    let c2 = r.commit(name(), "第一行内容在此\n  second line here\nthird CHANGED\n", "主题 two");
    r.write(name(), "第一行内容在此\n  second line here\nthird CHANGED\nlocal\n");
    let b = env.ok("history.blame", json!({"root": r.path, "path": name()})).await;
    let hash = |b: &Value, l: usize| b["commits"][b["lines"][l]["commit"].as_u64().unwrap() as usize].clone();
    assert_eq!(b["lines"].as_array().unwrap().len(), 4);
    let first = hash(&b, 0);
    assert_eq!((&first["hash"], &first["path"], &first["previous"], &first["author"]), (&json!(c1), &json!("旧'x.txt"), &json!(null), &json!({"name": "Tester", "email": "tester@example.com"})));
    // 默认忽略空白，第二行仍归第一次提交。
    assert_eq!(hash(&b, 1)["hash"], json!(c1));
    let third = hash(&b, 2);
    assert_eq!((&third["hash"], &third["subject"], &third["previous"]["path"]), (&json!(c2), &json!("主题 two"), &json!(name())));
    assert_eq!((hash(&b, 3)["uncommitted"].clone(), b["lines"][3]["originalLine"].clone()), (json!(true), json!(3)));

    let b = env.ok("history.blame", json!({"root": r.path, "path": name(), "ignoreWhitespace": false, "rev": "HEAD"})).await;
    assert_eq!((b["lines"].as_array().unwrap().len(), &hash(&b, 1)["hash"]), (3, &json!(c2)));
    let b = env.ok("history.blame", json!({"root": r.path, "path": "旧'x.txt", "rev": c1, "detectMoves": true})).await;
    assert_eq!(b["commits"].as_array().unwrap().len(), 1);

    let block: String = (0..8).map(|i| format!("some long enough moved line {i}\n")).collect();
    let src = r.commit("src", &block, "src");
    r.write("src", "left\n");
    r.commit("dst", &block, "move across files");
    let b = env.ok("history.blame", json!({"root": r.path, "path": "dst", "detectCopies": true})).await;
    assert_eq!((&hash(&b, 0)["hash"], &hash(&b, 0)["path"]), (&json!(src), &json!("src")));
    assert_eq!(env.rpc("history.blame", json!({"root": r.path, "path": "none"})).await.unwrap_err().code, "git");
    assert_eq!(env.rpc("history.blame", json!({"root": r.path, "path": "dst", "rev": "nope"})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn blame_large_file() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let text: String = (0..60_000).map(|i| format!("row {i}\n")).collect();
    r.commit("big", &text, "big");
    r.commit("big", &(text + "tail\n"), "tail");
    let b = env.ok("history.blame", json!({"root": r.path, "path": "big"})).await;
    assert_eq!((b["lines"].as_array().unwrap().len(), b["commits"].as_array().unwrap().len()), (60_001, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn tree_and_search() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let r2 = env.repo("第二 repo");
    let p = env.open(&[&r, &r2]);
    let tree = |rev: Value, path: &str| json!({"root": r.path, "rev": rev, "path": path});
    assert_eq!(env.ok("history.tree", tree(json!(null), "")).await, json!([]));
    r.write(".gitignore", "ignored\n");
    r.write("d ir/子/GitMergeProvider.rs", "1");
    r.write("d ir/b", "22");
    r.commit("A[1]", "333", "one");
    r.git(&["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", "1".repeat(40))]);
    r.git(&["commit", "-qm", "sub"]);
    std::fs::create_dir_all(r.path.join("sub")).unwrap();
    r2.commit("other/gitMerge.txt", "x", "one");
    let v = env.ok("history.tree", tree(json!("HEAD"), "")).await;
    let v = v.as_array().unwrap();
    assert_eq!(col(v, "name"), ["d ir", "sub", ".gitignore", "A[1]"]);
    assert_eq!(col(v, "kind"), ["directory", "submodule", "file", "file"]);
    assert_eq!((v[3]["size"].clone(), v[0].get("size")), (json!(3), None));
    let v = env.ok("history.tree", tree(json!("HEAD~1"), "d ir")).await;
    assert_eq!(v, json!([{"name": "子", "path": "d ir/子", "kind": "directory"}, {"name": "b", "path": "d ir/b", "kind": "file", "size": 2}]));

    // 工作区：含未跟踪、不含被忽略和已删除的。
    r.write("ignored", "x");
    r.write("d ir/new/x", "x");
    r.write("untracked/deep/x", "x");
    std::fs::remove_file(r.path.join("A[1]")).unwrap();
    let v = env.ok("history.tree", tree(json!(null), "")).await;
    assert_eq!(col(v.as_array().unwrap(), "name"), ["d ir", "sub", "untracked", ".gitignore"]);
    assert_eq!(v[1]["kind"], json!("submodule"));
    let v = env.ok("history.tree", tree(json!(null), "d ir")).await;
    assert_eq!(col(v.as_array().unwrap(), "name"), ["new", "子", "b"]);
    let v = env.ok("history.tree", tree(json!(null), "untracked")).await;
    assert_eq!(v, json!([{"name": "deep", "path": "untracked/deep", "kind": "directory"}]));
    for (rev, path, code) in [(json!("HEAD"), "nope", "notFound"), (json!("bad"), "", "notFound"), (json!(null), "nope", "notFound"), (json!(null), "../", "invalidArgs")] {
        assert_eq!(env.rpc("history.tree", tree(rev, path)).await.unwrap_err().code, code);
    }

    let find = |q: &str, limit: usize| json!({"project": p.id, "query": q, "limit": limit});
    let v = env.ok("history.searchFiles", find("gitmerge", 10)).await;
    assert_eq!(col(v.as_array().unwrap(), "path"), ["other/gitMerge.txt", "d ir/子/GitMergeProvider.rs"]);
    assert_eq!(v[0]["root"], r2.root());
    assert_eq!(env.ok("history.searchFiles", find("gmp", 10)).await[0]["path"], json!("d ir/子/GitMergeProvider.rs"));
    assert_eq!(env.ok("history.searchFiles", find("git", 1)).await.as_array().unwrap().len(), 1);
    assert_eq!(env.ok("history.searchFiles", find(" ", 10)).await, json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn linked_worktree_am_and_sparse() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "r");
    // 链接工作树中用 apply 后端变基：状态文件在 .git/worktrees 下。
    let wt = TestRepo { path: env.root_dir().join("工作树 1") };
    r.git(&["worktree", "add", "-q", wt.path.to_str().unwrap(), "side"]);
    assert!(!wt.try_git(&["rebase", "--apply", "main"]).0);
    let m = env.ok("conflict.load", json!({"file": id(&wt, name())})).await;
    assert_eq!((&m["left"]["text"], &m["leftTitle"]["kind"], &m["leftTitle"]["branch"]), (&json!("side\n"), &json!("rebaseCommit"), &json!("side")));
    assert_eq!(m["rightTitle"]["branch"], json!("main"));
    wt.git(&["rebase", "--abort"]);
    assert_eq!(env.rpc("conflict.load", json!({"file": id(&wt, name())})).await.unwrap_err().code, "notConflicted");

    // git am 同样视为反转：补丁一侧是“你的”。
    let patch = env.root_dir().join("p.patch");
    std::fs::write(&patch, r.git(&["format-patch", "-1", "--stdout", "side"]) + "\n").unwrap();
    assert!(!r.try_git(&["am", "-3", patch.to_str().unwrap()]).0);
    let ti = env.ok("conflict.titles", json!({"root": r.path})).await;
    assert_eq!((&ti["reversed"], &ti["left"]["kind"], &ti["left"]["subject"]), (&json!(true), &json!("patch"), &json!("side 提交")));
    let m = env.ok("conflict.load", json!({"file": id(&r, name())})).await;
    assert_eq!((&m["left"]["text"], &m["right"]["text"]), (&json!("side\n"), &json!("main\n")));
    r.git(&["am", "--abort"]);

    // 游离 HEAD + 稀疏检出：冲突文件在稀疏范围之外。
    r.git(&["checkout", "-q", "--detach"]);
    r.git(&["sparse-checkout", "set", "--no-cone", "/glob"]);
    assert!(!r.try_git(&["merge", "side"]).0);
    let ti = env.ok("conflict.titles", json!({"root": r.path})).await;
    assert_eq!((&ti["left"]["kind"], &ti["right"]["branch"]), (&json!("commit"), &json!("side")));
    let all = json!([id(&r, name()), id(&r, "both"), id(&r, "ours gone"), id(&r, "theirs gone")]);
    let res = env.ok("conflict.accept", json!({"files": all, "side": "theirs"})).await;
    assert_eq!(res["errors"], json!([]));
    assert_eq!(r.git(&["ls-files", "-u"]), "");
    assert_eq!(r.git(&["show", ":both"]), "side");
}

#[tokio::test(flavor = "multi_thread")]
async fn accept_reports_errors_per_repository() {
    let env = TestEnv::new().await;
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    a.try_git(&["merge", "side"]);
    b.try_git(&["merge", "side"]);
    let p = env.open(&[&a, &b]);
    assert_eq!(env.ok("conflict.list", json!({"project": p.id})).await.as_array().unwrap().len(), 8);
    assert_eq!(env.ok("conflict.list", json!({"project": p.id, "roots": [b.path]})).await.as_array().unwrap().len(), 4);
    std::fs::write(a.path.join(".git/index.lock"), "").unwrap();
    let res = env.ok("conflict.accept", json!({"files": [id(&a, "both"), id(&b, "both")], "side": "theirs"})).await;
    assert_eq!((res["errors"].as_array().unwrap().len(), &res["errors"][0]["root"]), (1, &a.root()));
    assert!(a.read("both").contains("<<<<<<<"));
    assert_eq!(b.read("both"), "side\n");
    let e = env.rpc("conflict.accept", json!({"files": [{"root": a.path, "path": "../x"}], "side": "yours"})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
}
