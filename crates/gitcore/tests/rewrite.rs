mod common;
use common::{TestEnv, TestRepo};
use serde_json::{json, Value};

const ODD: &str = "目录 a/含'引号 b[1].txt";

fn log(r: &TestRepo) -> Vec<String> {
    r.git(&["log", "--reverse", "--format=%s"]).lines().map(|s| s.to_string()).collect()
}
fn meta(r: &TestRepo, rev: &str) -> String {
    r.git(&["log", "-1", "--format=%an|%ae|%at|%ad", "--date=raw", rev])
}
fn status(r: &TestRepo) -> String {
    r.git(&["-c", "core.quotepath=false", "status", "--porcelain"])
}
fn stash_policy(env: &TestEnv) {
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "stash"}})).unwrap();
}
/// 用独立作者与时间提交，便于检查元数据是否保留。
fn commit_as(r: &TestRepo, path: &str, text: &str, msg: &str, n: usize) -> String {
    r.write(path, text);
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-m", msg, &format!("--author=作者{n} <a{n}@x>"), &format!("--date={} +0530", 1_600_000_000 + n * 1000)]);
    r.head()
}
fn kind(v: &Value) -> &str {
    v["kind"].as_str().unwrap_or("?")
}
/// main: base → conflict；side 从 base 分出并修改同一文件。
fn diverge(r: &TestRepo) -> (String, String) {
    r.commit("f.txt", "base\n", "base");
    r.git(&["checkout", "-q", "-b", "side"]);
    let s = r.commit("f.txt", "side\n", "side change");
    r.git(&["checkout", "-q", "main"]);
    let m = r.commit("f.txt", "main\n", "main change");
    (m, s)
}

// ───────────── 合并 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn merge_across_repositories() {
    let env = TestEnv::new().await;
    let (a, b, c) = (env.repo("仓库 a"), env.repo("b"), env.repo("c"));
    diverge(&a);
    // b 可快进，c 已是最新
    b.commit("x", "1", "one");
    b.git(&["checkout", "-q", "-b", "side"]);
    b.commit(ODD, "2", "two");
    b.git(&["checkout", "-q", "main"]);
    c.commit("x", "1", "one");
    c.git(&["branch", "side"]);
    let v = env.ok("merge.start", json!({"roots": [a.root(), b.root(), c.root()], "ref": "side", "mode": "normal"})).await;
    assert_eq!(v["conflicts"], json!([a.root()]));
    assert_eq!(v["succeeded"], json!([b.root(), c.root()]));
    assert_eq!((&v["fastForward"], &v["upToDate"]), (&json!([b.root()]), &json!([c.root()])));
    assert_eq!(v["previous"].as_array().unwrap().len(), 3);
    assert!(b.exists(ODD));

    let e = env.rpc("rebase.start", json!({"root": a.root(), "options": {"upstream": "side"}})).await.unwrap_err();
    assert_eq!((e.code.as_str(), &e.details.unwrap()["state"]), ("operationInProgress", &json!("merging")));
    assert_eq!(env.ok("merge.abort", json!({"root": a.root()})).await, Value::Null);
    assert_eq!((a.read("f.txt").as_str(), status(&a).as_str()), ("main\n", ""));
    assert_eq!(env.rpc("merge.abort", json!({"root": a.root()})).await.unwrap_err().code, "noOperation");
}

#[tokio::test(flavor = "multi_thread")]
async fn merge_options_and_validation() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("x", "1", "one");
    r.git(&["checkout", "-q", "-b", "side"]);
    r.commit("y", "2", "two");
    r.git(&["checkout", "-q", "main"]);
    let start = |o: Value| json!({"roots": [r.root()], "ref": "side", "mode": "normal", "options": o});
    for bad in [json!(["--no-ff", "--ff-only"]), json!(["--exec=x"]), json!(["--squash", "--no-ff"])] {
        assert_eq!(env.rpc("merge.start", start(bad)).await.unwrap_err().code, "invalidArgs");
    }
    assert_eq!(env.rpc("merge.start", json!({"roots": [r.root()], "ref": "--abort", "mode": "normal"})).await.unwrap_err().code, "invalidArgs");

    let v = env.ok("merge.start", start(json!(["--squash"]))).await;
    assert_eq!((&v["pendingCommit"], log(&r).len()), (&json!([r.root()]), 1));
    assert_eq!(status(&r), "A  y");
    r.git(&["reset", "-q", "--hard"]);

    let v = env.ok("merge.start", start(json!(["--no-ff", "--no-commit"]))).await;
    assert_eq!(v["pendingCommit"], json!([r.root()]));
    env.ok("merge.abort", json!({"root": r.root()})).await;

    let v = env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "normal", "options": ["--no-ff"], "message": "合并 \"side\"\n\n正文"})).await;
    assert_eq!(v["fastForward"], json!([]));
    assert_eq!(r.git(&["log", "-1", "--format=%B"]), "合并 \"side\"\n\n正文");
    let v = env.ok("merge.start", json!({"roots": [r.root()], "ref": "不存在", "mode": "normal"})).await;
    assert_eq!(v["errors"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn merge_local_changes_and_smart_mode() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let (r, q) = (env.repo("r"), env.repo("q"));
    for x in [&r, &q] {
        x.commit(ODD, "1\n2\n3\n4\n5\n", "one");
        x.git(&["checkout", "-q", "-b", "side"]);
        x.commit(ODD, "ONE\n2\n3\n4\n5\n", "two");
        x.git(&["checkout", "-q", "main"]);
        x.write(ODD, "1\n2\n3\n4\nFIVE\n");
    }
    let v = env.ok("merge.start", json!({"roots": [r.root(), q.root()], "ref": "side", "mode": "normal"})).await;
    // 第二个仓库没有执行，但提前预测出同样受阻。
    assert_eq!(v["localChanges"], json!([{"root": r.root(), "files": [ODD]}, {"root": q.root(), "files": [ODD]}]));
    let v = env.ok("merge.start", json!({"roots": [r.root(), q.root()], "ref": "side", "mode": "smart"})).await;
    assert_eq!(v["succeeded"], json!([r.root(), q.root()]), "{v}");
    assert_eq!(r.read(ODD), "ONE\n2\n3\n4\nFIVE\n");
    assert_eq!(r.git(&["stash", "list"]), "");

    // 未跟踪文件
    let u = env.repo("u");
    u.commit("a", "1", "one");
    u.git(&["checkout", "-q", "-b", "side"]);
    u.commit("新 文件", "x", "two");
    u.git(&["checkout", "-q", "main"]);
    u.write("新 文件", "mine");
    let v = env.ok("merge.start", json!({"roots": [u.root()], "ref": "side", "mode": "smart"})).await;
    assert_eq!(v["untracked"], json!([{"root": u.root(), "files": ["新 文件"]}]));
    assert_eq!(u.read("新 文件"), "mine");
}

#[tokio::test(flavor = "multi_thread")]
async fn smart_merge_with_conflict_keeps_changes_until_abort() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit("g", "1\n2\n3\n4\n5\n", "g");
    diverge(&r);
    r.git(&["checkout", "-q", "side"]);
    r.commit("g", "ONE\n2\n3\n4\n5\n", "g on side");
    r.git(&["checkout", "-q", "main"]);
    r.write("g", "1\n2\n3\n4\nmine\n");
    let v = env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "smart"})).await;
    assert_eq!((&v["conflicts"], &v["savedChanges"]), (&json!([r.root()]), &json!([r.root()])));
    let p = env.ok("rewrite.savedChanges", json!({"root": r.root()})).await;
    assert_eq!((&p[0]["operation"], &p[0]["savedAs"]), (&json!("merge"), &json!("stash")));
    // 合并提交完成后由界面触发恢复
    r.write("f.txt", "both\n");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "--no-edit"]);
    assert_eq!(env.ok("rewrite.restoreSaved", json!({"root": r.root()})).await, json!([]));
    assert_eq!(r.read("g"), "ONE\n2\n3\n4\nmine\n");
    assert_eq!(env.ok("rewrite.savedChanges", json!({"root": r.root()})).await, json!([]));

    // 中止时自动恢复
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    r.write("g", "1\n2\n3\n4\nmine\n");
    env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "smart"})).await;
    env.ok("merge.abort", json!({"root": r.root()})).await;
    assert_eq!(r.read("g"), "1\n2\n3\n4\nmine\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn merge_prefers_branch_over_tag_with_same_name() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("x", "1", "one");
    r.git(&["tag", "side"]);
    r.git(&["checkout", "-q", "-b", "side"]);
    let s = r.commit("y", "2", "two");
    r.git(&["checkout", "-q", "main"]);
    env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "normal"})).await;
    assert_eq!(r.head(), s);
}

// ───────────── 变基 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn rebase_basic_paths() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let empty = env.repo("empty");
    assert_eq!(env.rpc("rebase.start", json!({"root": empty.root(), "options": {"upstream": "main"}})).await.unwrap_err().code, "emptyRepository");
    let r = env.repo("r");
    r.commit("a", "1\n", "a");
    r.git(&["checkout", "-q", "-b", "topic"]);
    r.commit(ODD, "t\n", "topic 1");
    r.commit("t2", "t\n", "topic 2");
    r.git(&["checkout", "-q", "main"]);
    r.commit("b", "2\n", "b");
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main", "branch": "topic"}})).await;
    assert_eq!((kind(&v), &v["commits"]), ("success", &json!(2)));
    assert_eq!(log(&r), ["a", "b", "topic 1", "topic 2"]);
    assert_eq!(r.git(&["branch", "--show-current"]), "topic");
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}})).await;
    assert_eq!(v["upToDate"], json!(true));

    // 本地改动
    r.git(&["checkout", "-q", "main"]);
    r.commit("c", "3\n", "c");
    r.git(&["checkout", "-q", "topic"]);
    r.write("a", "dirty\n");
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}})).await;
    assert_eq!(v, json!({"kind": "localChanges", "files": ["a"]}));
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}, "saveChanges": true})).await;
    assert_eq!((kind(&v), r.read("a").as_str(), status(&r).as_str()), ("success", "dirty\n", " M a"));
    r.git(&["checkout", "-q", "a"]);

    // --onto，快进
    r.git(&["branch", "x", "main~2"]);
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main", "onto": "main~1"}})).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["a".into(), "b".into(), "topic 1".into(), "topic 2".into()]));
    r.git(&["checkout", "-q", "x"]);
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}})).await;
    assert_eq!((kind(&v), &v["fastForward"]), ("success", &json!(true)));
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "nope"}})).await;
    assert_eq!(kind(&v), "error");
    assert_eq!(env.rpc("rebase.continue", json!({"root": r.root()})).await.unwrap_err().code, "noOperation");
    assert_eq!(env.rpc("rebase.start", json!({"root": r.root(), "options": {"upstream": "--exec=x"}})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn rebase_conflict_continue_skip_abort() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    env.auto_respond(|p| json!({"message": format!("{}\n\n编辑过", p["payload"]["message"].as_str().unwrap())}));
    let r = env.repo("r");
    r.commit("keep", "1\n", "keep");
    let (m, s) = diverge(&r);
    r.git(&["checkout", "-q", "side"]);
    let s2 = r.commit("z", "z\n", "side 2");
    r.write("keep", "local\n");
    let args = json!({"root": r.root(), "options": {"upstream": "main"}, "saveChanges": true});
    let v = env.ok("rebase.start", args.clone()).await;
    assert_eq!((kind(&v), &v["files"], &v["savedChanges"]), ("conflicts", &json!(["f.txt"]), &json!("stash")));
    assert_eq!(kind(&env.ok("rebase.continue", json!({"root": r.root()})).await), "conflicts");
    env.ok("rebase.abort", json!({"root": r.root()})).await;
    assert_eq!((r.head(), r.read("keep"), r.read("f.txt")), (s2.clone(), "local\n".into(), "side\n".into()));

    // 解决后继续：询问消息、恢复本地改动
    env.ok("rebase.start", args.clone()).await;
    r.write("f.txt", "resolved\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("rebase.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), &v["previousHead"]), ("success", &json!(s2)), "{v}");
    assert_eq!((r.read("keep").as_str(), r.git(&["log", "-1", "--format=%B", "HEAD~1"]).as_str()), ("local\n", "side change\n\n编辑过"));
    assert_eq!(env.events_named("interaction")[0]["payload"]["purpose"], json!("other"));

    // 跳过
    r.git(&["checkout", "-q", "keep"]);
    r.git(&["reset", "-q", "--hard", &s2]);
    env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}})).await;
    let v = env.ok("rebase.skip", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["keep".into(), "base".into(), "main change".into(), "side 2".into()]));

    // 解决成与上游相同：空提交自动跳过
    r.git(&["reset", "-q", "--hard", &s2]);
    env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": m}})).await;
    r.write("f.txt", "main\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("rebase.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), log(&r).contains(&"side change".to_string())), ("success", false), "{v}");
    let _ = s;
}

#[tokio::test(flavor = "multi_thread")]
async fn continue_with_unstaged_changes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("other", "1\n", "o");
    let c = r.commit("a", "1\n", "a");
    r.commit("b", "1\n", "b");
    let entries = json!([{"action": "edit", "hash": c}, {"action": "pick", "hash": r.head()}]);
    let v = env.ok("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": "HEAD~2"}, "entries": entries})).await;
    assert_eq!((kind(&v), &v["commit"]), ("stoppedForEdit", &json!(c)));
    env.auto_respond(|p| json!({"message": p["payload"]["message"]}));
    r.write("other", "changed\n");
    let v = env.ok("rebase.continue", json!({"root": r.root()})).await;
    assert_eq!(v, json!({"kind": "localChanges", "files": ["other"]}));
    let v = env.ok("rebase.continue", json!({"root": r.root(), "stageAll": true})).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["o".into(), "a".into(), "b".into()]), "{v}");
    assert_eq!(r.git(&["show", "HEAD~1:other"]), "changed");
}

#[tokio::test(flavor = "multi_thread")]
async fn plan_and_interactive_in_memory() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("0", "0\n", "base");
    let h: Vec<String> = (1..=4).map(|i| commit_as(&r, &format!("f{i}"), "x\n", &format!("c{i}\n\n正文 {i}"), i)).collect();
    let p = env.ok("rebase.plan", json!({"root": r.root(), "options": {"upstream": base}})).await;
    assert_eq!(p["base"], json!(base));
    assert_eq!(p["commits"].as_array().unwrap().iter().map(|c| c["hash"].as_str().unwrap()).collect::<Vec<_>>(), h);
    assert_eq!((&p["commits"][1]["message"], &p["hasMerges"]), (&json!("c2\n\n正文 2"), &json!(false)));
    // 工作区的无关改动与暂存状态都不受影响
    r.write("0", "staged\n");
    r.git(&["add", "0"]);
    r.write("unversioned 文件", "u");
    let before = r.head();
    let entries = json!([
        {"action": "pick", "hash": h[2]},
        {"action": "pick", "hash": h[0]},
        {"action": "squash", "hash": h[3], "message": "# 合并 \"后\"\n\n新正文"},
        {"action": "drop", "hash": h[1]},
    ]);
    let v = env.ok("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": base}, "entries": entries})).await;
    assert_eq!(kind(&v), "success", "{v}");
    assert_eq!(log(&r), ["base", "c3", "# 合并 \"后\""]);
    assert_eq!(status(&r), "M  0\n?? \"unversioned 文件\"");
    assert!(!r.exists("f2") && r.exists("f4"));
    assert_eq!(meta(&r, "HEAD"), meta(&r, &h[0]));
    assert!(r.git(&["reflog", "-1", "--format=%gs"]).contains("interactive rebase"));
    // 撤销
    let v = env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert_eq!((kind(&v), r.head()), ("success", before.clone()));
    assert!(r.exists("f2"));
    // 原样执行：不产生新提交
    let entries: Vec<Value> = h.iter().map(|h| json!({"action": "pick", "hash": h})).collect();
    let v = env.ok("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": base}, "entries": entries})).await;
    assert_eq!((&v["upToDate"], v.get("undo")), (&json!(true), None));
    // 条目与仓库不一致
    r.git(&["reset", "-q", "--hard"]);
    let e = env.rpc("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": base}, "entries": [{"action": "pick", "hash": h[0]}]})).await.unwrap_err();
    assert_eq!((e.code.as_str(), r.head()), ("todoMismatch", before), "{e}");
    assert!(!r.exists(".git/rebase-merge"));
}

#[tokio::test(flavor = "multi_thread")]
async fn interactive_stops_and_saved_messages_survive_restart() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("0", "0\n", "base");
    let a = r.commit("f", "a\n", "a");
    let b = r.commit("f", "b\n", "b");
    let c = commit_as(&r, "f", "c\n", "c", 7);
    let d = r.commit("g", "g\n", "d");
    // 先丢掉 b，重放 c 时必然冲突；c 的新消息要在“重启”后仍可用。
    let entries = json!([
        {"action": "edit", "hash": a}, {"action": "drop", "hash": b},
        {"action": "reword", "hash": c, "message": "新的 c\n\n# 井号行"},
        {"action": "reword", "hash": d, "message": "新的 d"},
    ]);
    let v = env.ok("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": format!("{a}~1")}, "entries": entries})).await;
    assert_eq!((kind(&v), &v["commit"]), ("stoppedForEdit", &json!(a)));
    // 变基停下时可以改写 HEAD 的消息
    let ck = env.ok("rewrite.check", json!({"root": r.root(), "commits": [r.head()]})).await;
    assert_eq!(ck["blocked"], json!("operationInProgress"));
    let v = env.ok("rewrite.reword", json!({"root": r.root(), "commit": r.head(), "message": "a 改"})).await;
    assert_eq!(kind(&v), "success");

    let data = tempfile::tempdir().unwrap();
    let eng2 = gitcore::Engine::new(gitcore::EngineOptions {
        data_dir: data.path().into(),
        helper_exe: common::helper_exe(),
        sink: std::sync::Arc::new(|_| {}),
    })
    .await
    .unwrap();
    let v = gitcore::rpc::rpc(&eng2, "rebase.continue", json!({"root": r.root()})).await.unwrap();
    assert_eq!((kind(&v), &v["files"]), ("conflicts", &json!(["f"])));
    r.write("f", "c\n");
    r.git(&["add", "f"]);
    // 没有任何人应答交互；若丢失映射这里会一直等待
    let v = tokio::time::timeout(std::time::Duration::from_secs(20), gitcore::rpc::rpc(&eng2, "rebase.continue", json!({"root": r.root()}))).await.unwrap().unwrap();
    assert_eq!((kind(&v), &v["previousHead"]), ("success", &json!(d)));
    assert_eq!(log(&r), ["base", "a 改", "新的 c", "新的 d"]);
    assert_eq!(r.git(&["log", "-1", "--format=%b", "HEAD~1"]), "# 井号行");
    assert_eq!(meta(&r, "HEAD~1"), meta(&r, &c));
}

#[tokio::test(flavor = "multi_thread")]
async fn interactive_prompts_and_cancel() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("0", "0\n", "base");
    let a = r.commit("a", "a\n", "a");
    let b = r.commit("b", "b\n", "b");
    let run = json!({"root": r.root(), "options": {"upstream": base}, "entries": [{"action": "pick", "hash": a}, {"action": "squash", "hash": b}]});
    env.auto_respond(|p| if p["payload"]["purpose"] == "squash" { json!({"message": "joined"}) } else { Value::Null });
    let v = env.ok("rebase.runInteractive", run).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["base".into(), "joined".to_string()]), "{v}");
    let msg = env.events_named("interaction")[0]["payload"]["message"].as_str().unwrap().to_string();
    assert_eq!(msg.split_whitespace().collect::<Vec<_>>(), ["a", "b"]);
    // 改写消息时取消：停在原地，可中止
    let h = r.head();
    let v = env.ok("rebase.runInteractive", json!({"root": r.root(), "options": {"upstream": base}, "entries": [{"action": "reword", "hash": h}]})).await;
    assert_eq!(kind(&v), "stoppedForEdit");
    env.ok("rebase.abort", json!({"root": r.root()})).await;
    assert_eq!(r.head(), h);
}

#[tokio::test(flavor = "multi_thread")]
async fn interactive_keeps_update_refs_and_merges() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("0", "0\n", "base");
    let a = r.commit("a", "a\n", "a");
    r.git(&["branch", "stacked"]);
    let b = r.commit("b", "b\n", "b");
    let c = r.commit("c", "c\n", "c");
    let v = env
        .ok(
            "rebase.runInteractive",
            json!({"root": r.root(), "options": {"upstream": base, "updateRefs": true}, "entries": [
            {"action": "pick", "hash": b}, {"action": "pick", "hash": a}, {"action": "fixup", "hash": c, "message": "a+c"}]}),
        )
        .await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["base".into(), "b".into(), "a+c".into()]), "{v}");
    assert_eq!(r.git(&["rev-parse", "stacked"]), r.head());

    // 含合并提交：plan 报告，rebaseMerges 时原位改写且保留拓扑
    let m = env.repo("m");
    let base = m.commit("0", "0\n", "base");
    let x = m.commit("x", "x\n", "x");
    m.git(&["checkout", "-q", "-b", "side"]);
    let s = m.commit("s", "s\n", "s");
    m.git(&["checkout", "-q", "main"]);
    let y = m.commit("y", "y\n", "y");
    m.git(&["merge", "-q", "--no-ff", "-m", "M", "side"]);
    let o = json!({"upstream": base, "rebaseMerges": true});
    let p = env.ok("rebase.plan", json!({"root": m.root(), "options": o})).await;
    assert_eq!(p["hasMerges"], json!(true));
    let entries: Vec<Value> = p["commits"].as_array().unwrap().iter().map(|c| if c["hash"] == json!(s) { json!({"action": "reword", "hash": s, "message": "S!"}) } else { json!({"action": "pick", "hash": c["hash"]}) }).collect();
    let v = env.ok("rebase.runInteractive", json!({"root": m.root(), "options": o, "entries": entries})).await;
    assert_eq!(kind(&v), "success", "{v}");
    assert_eq!(m.git(&["log", "-1", "--format=%s", "HEAD^2"]), "S!");
    assert_eq!(m.git(&["log", "-1", "--format=%s", "HEAD^1"]), "y");
    let _ = (x, y);
}

#[tokio::test(flavor = "multi_thread")]
async fn autosquash_plan_and_run() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("0", "0\n", "base");
    r.commit("a", "a\n", "a");
    r.commit("b", "b\n", "b");
    r.commit("a", "a2\n", "fixup! a");
    let o = json!({"upstream": base, "autosquash": true});
    let p = env.ok("rebase.plan", json!({"root": r.root(), "options": o})).await;
    let actions: Vec<&str> = p["entries"].as_array().unwrap().iter().map(|e| e["action"].as_str().unwrap()).collect();
    assert_eq!(actions, ["pick", "fixup", "pick"]);
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": o})).await;
    assert_eq!((kind(&v), log(&r), r.git(&["show", "HEAD~1:a"])), ("success", vec!["base".into(), "a".into(), "b".into()], "a2".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_rolls_back_rebase() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    let base = r.commit("0", "0\n", "base");
    let a = r.commit("a", "a\n", "a");
    let head = r.commit("b", "b\n", "b");
    r.write("0", "dirty\n");
    // 等在消息询问处时取消任务
    let args = json!({"root": r.root(), "taskId": "t1", "saveChanges": true, "options": {"upstream": base}, "entries": [{"action": "reword", "hash": a}, {"action": "pick", "hash": head}]});
    let (eng, events) = (env.eng.clone(), env.events.clone());
    let killer = tokio::spawn(async move {
        while !events.lock().unwrap().iter().any(|e| e.name == "interaction") {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        eng.cancel_task("t1")
    });
    let e = env.rpc("rebase.runInteractive", args).await.unwrap_err();
    assert!(killer.await.unwrap());
    assert_eq!((e.code.as_str(), r.head(), r.read("0")), ("canceled", head, "dirty\n".into()));
    assert!(!r.exists(".git/rebase-merge"));
    assert_eq!(env.events_named("interaction.closed").len(), 1);
}

// ───────────── cherry-pick / revert ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn pick_sequence_with_conflict_and_empty() {
    let env = TestEnv::new().await;
    env.auto_respond(|p| json!({"message": p["payload"]["message"]}));
    let r = env.repo("r");
    diverge(&r);
    r.git(&["checkout", "-q", "side"]);
    let c1 = commit_as(&r, ODD, "1\n", "# 第一个", 1);
    let c2 = r.git(&["rev-parse", "side~1"]);
    let c3 = commit_as(&r, "n3", "3\n", "third", 3);
    let c4 = r.commit("n4", "4\n", "fourth");
    r.git(&["checkout", "-q", "main"]);
    r.git(&["cherry-pick", &c4]);
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [c4, c1, c2, c3]})).await;
    assert_eq!((kind(&v), &v["applied"], &v["remaining"], &v["skipped"]), ("conflicts", &json!([c1]), &json!([c2, c3]), &json!([c4])));
    assert_eq!(env.rpc("pick.start", json!({"root": r.root(), "commits": [c3]})).await.unwrap_err().code, "operationInProgress");
    assert_eq!(kind(&env.ok("pick.continue", json!({"root": r.root()})).await), "conflicts");
    r.write("f.txt", "merged\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), &v["applied"], &v["remaining"]), ("success", &json!([c1, c2, c3]), &json!([])));
    assert_eq!(log(&r), ["base", "main change", "fourth", "# 第一个", "side change", "third"]);
    assert_eq!(meta(&r, "HEAD"), meta(&r, &c3));

    // 命令行里开始的摘取：git 写入的冲突列表不得进入消息
    let c5 = {
        r.git(&["checkout", "-q", "side"]);
        let c = r.commit("f.txt", "cli\n", "# 井号标题");
        r.git(&["checkout", "-q", "main"]);
        c
    };
    assert!(!r.try_git(&["cherry-pick", &c5]).0);
    r.write("f.txt", "cli merged\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), r.git(&["log", "-1", "--format=%B"])), ("success", "# 井号标题".to_string()), "{v}");

    // 全部已应用
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [c3]})).await;
    assert_eq!((kind(&v), &v["commit"], &v["applied"]), ("empty", &json!(c3), &json!([])));
    assert_eq!(status(&r), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn pick_resumes_after_user_commits_and_abort_keeps_applied() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit("keep", "1\n", "keep");
    diverge(&r);
    r.git(&["checkout", "-q", "side"]);
    let c1 = r.git(&["rev-parse", "HEAD"]);
    let c2 = r.commit("n", "n\n", "n");
    let c0 = r.commit("k", "k\n", "k");
    r.git(&["checkout", "-q", "main"]);
    r.write("keep", "dirty\n");
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [c0, c1, c2], "saveChanges": true})).await;
    assert_eq!((kind(&v), &v["savedChanges"]), ("conflicts", &json!("stash")));
    // 用户在提交界面自行提交
    r.write("f.txt", "m\n");
    r.git(&["add", "f.txt"]);
    r.git(&["commit", "-q", "-m", "mine"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), &v["applied"], r.read("keep").as_str()), ("success", &json!([c0, c1, c2]), "dirty\n"), "{v}");
    assert_eq!(env.rpc("pick.continue", json!({"root": r.root()})).await.unwrap_err().code, "noOperation");

    r.git(&["reset", "-q", "--hard", "HEAD~3"]);
    env.ok("pick.start", json!({"root": r.root(), "commits": [c0, c1, c2]})).await;
    env.ok("pick.abort", json!({"root": r.root()})).await;
    assert_eq!(log(&r), ["keep", "base", "main change", "k"]);
    assert_eq!(env.rpc("pick.abort", json!({"root": r.root()})).await.unwrap_err().code, "noOperation");
    // 跳过冲突项，继续其余
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    env.ok("pick.start", json!({"root": r.root(), "commits": [c1, c2]})).await;
    let v = env.ok("pick.skip", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), &v["applied"], &v["skipped"]), ("success", &json!([c2]), &json!([c1])));
}

#[tokio::test(flavor = "multi_thread")]
async fn pick_blocked_and_special_cases() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit(ODD, "1\n2\n3\n4\n5\n", "base");
    r.commit("other", "o\n", "other");
    r.git(&["checkout", "-q", "-b", "side"]);
    let c = r.commit(ODD, "ONE\n2\n3\n4\n5\n", "one");
    r.git(&["checkout", "-q", "main"]);
    let pick = |s: bool| json!({"root": r.root(), "commits": [c], "saveChanges": s});
    // 未暂存与已暂存两种拒绝信息不同
    r.write(ODD, "1\n2\n3\n4\nFIVE\n");
    let v = env.ok("pick.start", pick(false)).await;
    assert_eq!((kind(&v), &v["files"], &v["remaining"]), ("localChanges", &json!([ODD]), &json!([c])));
    r.git(&["add", "-A"]);
    let v = env.ok("pick.start", pick(false)).await;
    assert_eq!((kind(&v), &v["files"]), ("localChanges", &json!([ODD])));
    assert!(!r.exists(".git/CHERRY_PICK_HEAD"));
    let v = env.ok("pick.start", pick(true)).await;
    assert_eq!((kind(&v), r.read(ODD).as_str()), ("success", "ONE\n2\n3\n4\nFIVE\n"), "{v}");
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);

    // 不提交
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [c], "noCommit": true})).await;
    assert_eq!((kind(&v), &v["message"]), ("pendingCommit", &json!("one")));
    r.git(&["reset", "-q", "--hard"]);

    // -x 只对已推送到受保护分支的提交生效
    env.eng.settings.patch(json!({"git": {"cherryPickAddSuffix": true}})).unwrap();
    env.ok("pick.start", pick(false)).await;
    assert_eq!(r.git(&["log", "-1", "--format=%b"]), "");
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    r.git(&["update-ref", "refs/remotes/origin/main", &c]);
    env.ok("pick.start", pick(false)).await;
    assert_eq!(r.git(&["log", "-1", "--format=%b"]), format!("(cherry picked from commit {c})"));
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);

    // 合并提交需要 mainline
    r.git(&["checkout", "-q", "side"]);
    r.git(&["merge", "-q", "--no-ff", "-m", "M", "main~1"]);
    r.git(&["checkout", "-q", "-b", "s2", "main"]);
    r.commit("s2", "s\n", "s2");
    r.git(&["checkout", "-q", "main"]);
    r.git(&["merge", "-q", "--no-ff", "-m", "M2", "s2"]);
    let m = r.head();
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [m]})).await;
    assert_eq!(kind(&v), "error");
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [m], "mainline": 1})).await;
    assert_eq!((kind(&v), r.exists("s2")), ("success", true));
}

#[tokio::test(flavor = "multi_thread")]
async fn revert_newest_first() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "0\n", "base");
    let a = r.commit("f", "1\n", "one \"引号\"");
    let b = r.commit("f", "2\n", "two");
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": [a, b]})).await;
    assert_eq!((kind(&v), &v["applied"], r.read("f").as_str()), ("success", &json!([b, a]), "0\n"));
    assert_eq!(log(&r)[4], "Revert \"one \"引号\"\"");
    // 冲突后中止 / 继续
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": [a]})).await;
    assert_eq!(kind(&v), "empty", "{v}");
    let x = r.commit("f", "9\n", "nine");
    r.commit("f", "10\n", "ten");
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": [x]})).await;
    assert_eq!(kind(&v), "conflicts");
    env.auto_respond(|p| json!({"message": p["payload"]["message"]}));
    r.write("f", "解决\n");
    r.git(&["add", "f"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), log(&r).last().unwrap().as_str()), ("success", "Revert \"nine\""), "{v}");
    env.ok("revert.start", json!({"root": r.root(), "commits": [x]})).await;
    env.ok("pick.abort", json!({"root": r.root()})).await;
    assert_eq!((r.read("f").as_str(), status(&r).as_str()), ("解决\n", ""));
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": [r.head()], "noCommit": true})).await;
    assert_eq!(kind(&v), "pendingCommit");
}

// ───────────── 重置 / 撤销 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn reset_modes_multi_root() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let (r, q) = (env.repo("r"), env.repo("q"));
    for x in [&r, &q] {
        x.commit(ODD, "1\n2\n3\n4\n5\n", "one");
        x.commit(ODD, "ONE\n2\n3\n4\n5\n", "two");
    }
    let reset = |mode: &str, target: &str| json!({"items": [{"root": r.root(), "target": target}, {"root": q.root(), "target": target}], "mode": mode});
    let tip = r.head();
    for (mode, st, text) in [("soft", "M  ", "ONE\n2\n3\n4\n5\n"), ("mixed", " M ", "ONE\n2\n3\n4\n5\n"), ("hard", "", "1\n2\n3\n4\n5\n"), ("keep", "", "1\n2\n3\n4\n5\n")] {
        r.git(&["reset", "-q", "--hard", &tip]);
        q.git(&["reset", "-q", "--hard", "main@{0}"]);
        q.commit("x", mode, "extra");
        let v = env.ok("rewrite.reset", reset(mode, "HEAD~1")).await;
        assert_eq!(v["succeeded"].as_array().unwrap().len(), 2);
        assert_eq!(v["previous"][0]["hash"], json!(tip));
        assert!(status(&r).starts_with(st) && (st.is_empty() == status(&r).is_empty()), "{mode}: {}", status(&r));
        assert_eq!(r.read(ODD), text);
        assert!(r.git(&["reflog", "-1", "--format=%gs"]).contains("GitLoom"));
    }
    r.git(&["reset", "-q", "--hard", &tip]);
    r.write(ODD, "ONE\n2\n3\n4\nFIVE\n");
    let one = |save: bool| json!({"items": [{"root": r.root(), "target": "HEAD~1"}], "mode": "keep", "saveChanges": save});
    let v = env.ok("rewrite.reset", one(false)).await;
    assert_eq!(v["localChanges"], json!([{"root": r.root(), "files": [ODD]}]));
    let v = env.ok("rewrite.reset", one(true)).await;
    assert_eq!((v["succeeded"].as_array().unwrap().len(), r.read(ODD).as_str()), (1, "1\n2\n3\n4\nFIVE\n"));
    let v = env.ok("rewrite.reset", json!({"items": [{"root": r.root(), "target": "nope"}], "mode": "hard"})).await;
    assert_eq!(v["errors"][0]["reason"], json!("invalidRef"));
}

#[tokio::test(flavor = "multi_thread")]
async fn undo_commit_and_back() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let root = r.commit("a", "1", "one");
    let c = r.commit(ODD, "2", "二 \"x\"\n\n正文");
    env.open(&[&r]);
    assert_eq!(env.rpc("rewrite.undoCommit", json!({"root": r.root(), "commit": root})).await.unwrap_err().code, "notHead");
    let v = env.ok("rewrite.undoCommit", json!({"root": r.root(), "commit": c, "changelist": active_list(&env).await})).await;
    assert_eq!((&v["message"], r.head()), (&json!("二 \"x\"\n\n正文"), root.clone()));
    assert!(r.exists(ODD) && status(&r).starts_with("A "));
    assert_eq!(v["undo"]["soft"], json!(true));
    let u = env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert_eq!((kind(&u), r.head(), status(&r)), ("success", c, "".into()));
    // HEAD 已变化则拒绝
    assert_eq!(env.rpc("rewrite.undo", json!({"token": v["undo"]})).await.unwrap_err().code, "headMoved");
    r.git(&["reset", "-q", "--hard", &root]);
    let e = env.rpc("rewrite.undoCommit", json!({"root": r.root(), "commit": root})).await.unwrap_err();
    assert_eq!((e.code.as_str(), &e.details.unwrap()["blocked"]), ("rewriteBlocked", &json!("initialCommit")));
}

// ───────────── 历史改写 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn check_reasons() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c0 = r.commit("0", "0", "c0");
    let c1 = r.commit("1", "1", "c1");
    r.git(&["checkout", "-q", "-b", "side"]);
    let s = r.commit("s", "s", "s");
    r.git(&["checkout", "-q", "main"]);
    let c2 = r.commit("2", "2", "c2");
    let check = |c: Vec<&str>| env.ok("rewrite.check", json!({"root": r.root(), "commits": c}));
    assert_eq!(check(vec![&c1]).await, json!({"blocked": null, "pushed": false}));
    assert_eq!(check(vec![&c0]).await, json!({"blocked": null, "pushed": false, "initialCommit": true}));
    assert_eq!(check(vec![&c0, &c2]).await["blocked"], json!("initialCommit"));
    assert_eq!(check(vec![&s]).await["blocked"], json!("notInCurrentBranch"));
    r.git(&["merge", "-q", "--no-ff", "-m", "M", "side"]);
    let m = r.head();
    assert_eq!(check(vec![&m]).await["blocked"], json!("mergeCommitInRange"));
    assert_eq!(check(vec![&c1, &c2]).await["blocked"], json!("mergeCommitInRange"));
    assert_eq!(check(vec![&c1]).await["blocked"], json!(null));
    let v = env.ok("rewrite.check", json!({"root": r.root(), "commits": [m], "action": "reword"})).await;
    assert_eq!(v["blocked"], json!(null));
    // 推送状态；远程名含斜杠
    r.git(&["remote", "add", "my/origin", "x"]);
    r.git(&["update-ref", "refs/remotes/my/origin/feature", &c1]);
    assert_eq!(check(vec![&c1]).await, json!({"blocked": null, "pushed": true}));
    assert_eq!(check(vec![&c2]).await["pushed"], json!(false));
    r.git(&["update-ref", "refs/remotes/my/origin/main", &c1]);
    let v = check(vec![&c1]).await;
    assert_eq!((&v["blocked"], &v["protectedBranch"]), (&json!("pushedToProtected"), &json!("my/origin/main")));
    assert_eq!(env.rpc("rewrite.drop", json!({"root": r.root(), "commits": [c1]})).await.unwrap_err().code, "rewriteBlocked");
    // 游离状态允许
    r.git(&["checkout", "-q", "--detach", &c2]);
    assert_eq!(check(vec![&c2]).await["blocked"], json!(null));
    r.write(".git/MERGE_HEAD", &s);
    assert_eq!(check(vec![&c2]).await["blocked"], json!("operationInProgress"));
}

#[tokio::test(flavor = "multi_thread")]
async fn reword_keeps_everything_else() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    commit_as(&r, "0", "0", "c0", 0);
    let c1 = commit_as(&r, ODD, "1", "c1", 1);
    r.git(&["checkout", "-q", "-b", "side"]);
    r.commit("f", "side", "s");
    r.git(&["checkout", "-q", "main"]);
    r.commit("f", "main", "c2");
    r.try_git(&["merge", "side"]);
    r.write("f", "手工合并");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-m", "M"]);
    r.write("0", "dirty");
    let (tree, side, head) = (r.git(&["rev-parse", "HEAD^{tree}"]), r.git(&["rev-parse", "side"]), r.head());
    // 目标之上有带冲突解决的合并提交，树必须原样保留
    let v = env.ok("rewrite.reword", json!({"root": r.root(), "commit": c1, "message": "\n新消息  \n\n\n\n正文\n"})).await;
    assert_eq!((kind(&v), &v["undo"]["before"]), ("success", &json!(head)));
    assert_eq!((r.git(&["rev-parse", "HEAD^{tree}"]), r.read("0")), (tree, "dirty".into()));
    let new = r.git(&["log", "--format=%H", "--grep=新消息"]);
    assert_eq!(r.git(&["log", "-1", "--format=%B", &new]), "新消息\n\n正文");
    assert_eq!(meta(&r, &new), meta(&r, &c1));
    assert_eq!(r.git(&["rev-parse", "HEAD^2~1"]), new);
    assert_eq!(r.git(&["rev-parse", "side"]), side);
    r.git(&["fsck", "--strict"]);
    // 合并提交自身（HEAD）、相同消息、空消息
    env.ok("rewrite.reword", json!({"root": r.root(), "commit": "HEAD", "message": "M 改"})).await;
    assert_eq!((log(&r).last().unwrap().as_str(), r.git(&["rev-parse", "HEAD^2~1"])), ("M 改", new));
    let v = env.ok("rewrite.reword", json!({"root": r.root(), "commit": "HEAD", "message": "M 改"})).await;
    assert_eq!(v["upToDate"], json!(true));
    assert_eq!(env.rpc("rewrite.reword", json!({"root": r.root(), "commit": "HEAD", "message": " \n"})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn non_utf8_commit_encoding_is_preserved() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("0", "0", "base");
    r.git(&["config", "i18n.commitEncoding", "GBK"]);
    let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
    std::fs::write(r.path.join("../msg"), gbk("第一个中文提交")).unwrap();
    r.write("a", "a");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-F", "../msg"]);
    let c1 = r.head();
    std::fs::write(r.path.join("../msg"), gbk("第二个中文提交")).unwrap();
    r.write("b", "b");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-F", "../msg"]);
    r.git(&["config", "--unset", "i18n.commitEncoding"]);
    env.ok("rewrite.reword", json!({"root": r.root(), "commit": c1, "message": "改成新的"})).await;
    assert_eq!(log(&r), ["base", "改成新的", "第二个中文提交"]);
    assert_eq!(r.git(&["log", "-2", "--format=%e"]), "GBK\nGBK");
}

#[tokio::test(flavor = "multi_thread")]
async fn squash_and_drop_non_contiguous() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("0", "0", "base");
    let h: Vec<String> = (1..=5).map(|i| commit_as(&r, &format!("f{i}"), "x\n", &format!("c{i}"), i)).collect();
    let before = (r.head(), r.git(&["rev-parse", "HEAD^{tree}"]));
    let v = env.ok("rewrite.squash", json!({"root": r.root(), "commits": [h[4], h[1], h[3]], "message": "合并"})).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["base".into(), "c1".into(), "合并".into(), "c3".into()]));
    assert_eq!((r.git(&["rev-parse", "HEAD^{tree}"]), meta(&r, "HEAD~1")), (before.1, meta(&r, &h[1])));
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert_eq!(r.head(), before.0);
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": [h[2], h[4]]})).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["base".into(), "c1".into(), "c2".into(), "c4".into()]));
    assert!(!r.exists("f3") && !r.exists("f5") && status(&r).is_empty());
    assert_eq!(env.rpc("rewrite.squash", json!({"root": r.root(), "commits": ["HEAD"], "message": "x"})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn drop_with_local_changes() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit("f", "1\n2\n3\n4\n5\n", "base");
    r.commit("f", "ONE\n2\n3\n4\n5\n", "one");
    r.write("f", "ONE\n2\n3\n4\nmine\n");
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": ["HEAD"]})).await;
    assert_eq!((kind(&v), r.read("f").as_str()), ("success", "1\n2\n3\n4\nmine\n"), "{v}");
    assert_eq!(r.git(&["stash", "list"]), "");
    // 恢复冲突时如实报告，内容留在 stash
    r.git(&["checkout", "-q", "f"]);
    r.commit("f", "TWO\n2\n3\n4\n5\n", "two");
    r.write("f", "mine\n2\n3\n4\n5\n");
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": ["HEAD"]})).await;
    assert_eq!((kind(&v), &v["restoreConflicts"][0]["savedAs"]), ("success", &json!("stash")), "{v}");
    assert_ne!(r.git(&["stash", "list"]), "");
    // 会被覆盖的未跟踪文件
    let u = env.repo("u");
    u.commit("a", "1", "a");
    u.commit("b", "1", "b");
    u.git(&["rm", "-q", "b"]);
    u.git(&["commit", "-q", "-m", "rm"]);
    u.write("b", "precious");
    let head = u.head();
    let v = env.ok("rewrite.drop", json!({"root": u.root(), "commits": ["HEAD"]})).await;
    assert_eq!((kind(&v), u.read("b").as_str(), u.head()), ("untracked", "precious", head));
}

#[tokio::test(flavor = "multi_thread")]
async fn drop_falls_back_on_conflict_and_merges() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit("f", "0\n", "base");
    r.commit("other", "o\n", "other");
    let a = r.commit("f", "a\n", "a");
    let head = r.commit("f", "b\n", "b");
    r.write("other", "dirty\n");
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": [a]})).await;
    assert_eq!((kind(&v), &v["files"], &v["savedChanges"]), ("conflicts", &json!(["f"]), &json!("stash")));
    env.ok("rebase.abort", json!({"root": r.root()})).await;
    assert_eq!((r.head(), r.read("other").as_str()), (head, "dirty\n"));

    let m = env.repo("m");
    m.commit("0", "0\n", "base");
    let x = m.commit("x", "x\n", "x");
    m.git(&["checkout", "-q", "-b", "side"]);
    m.commit("s", "s\n", "s");
    m.git(&["checkout", "-q", "main"]);
    m.commit("y", "y\n", "y");
    m.git(&["merge", "-q", "--no-ff", "-m", "M", "side"]);
    let v = env.ok("rewrite.drop", json!({"root": m.root(), "commits": [x]})).await;
    assert_eq!(kind(&v), "success", "{v}");
    assert!(!m.exists("x") && m.exists("s") && m.exists("y") && !m.git(&["rev-parse", "HEAD^2"]).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn root_commit_rewrites() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c0 = commit_as(&r, "0", "0", "c0", 0);
    r.commit("1", "1", "c1");
    env.ok("rewrite.reword", json!({"root": r.root(), "commit": c0, "message": "根"})).await;
    assert_eq!(log(&r), ["根", "c1"]);
    env.ok("rewrite.drop", json!({"root": r.root(), "commits": ["HEAD~1"]})).await;
    assert_eq!((log(&r), r.exists("0")), (vec!["c1".to_string()], false));
    // 丢弃唯一的提交：留下空提交
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": ["HEAD"]})).await;
    assert_eq!((kind(&v), r.git(&["ls-tree", "HEAD"]), r.exists("1")), ("success", "".into(), false));
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert!(r.exists("1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn split_changes() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    r.commit("move me", "一段足够长的内容\n用于识别重命名\n第三行\n", "base");
    r.write(ODD, "new\n");
    r.write("b", "b\n");
    r.git(&["mv", "move me", "moved 文件"]);
    let c = commit_as(&r, "bin", "\0\u{1}", "big", 5);
    r.commit("later", "l\n", "later");
    let (head, tree) = (r.head(), r.git(&["rev-parse", "HEAD^{tree}"]));
    let split = |paths: Value, extract: bool, m: Value| json!({"root": r.root(), "commit": c, "paths": paths, "extract": extract, "message": m});
    let v = env.ok("rewrite.splitChanges", split(json!([ODD, "moved 文件"]), true, json!("提取"))).await;
    assert_eq!((kind(&v), log(&r)), ("success", vec!["base".into(), "big".into(), "提取".into(), "later".into()]), "{v}");
    assert_eq!(r.git(&["rev-parse", "HEAD^{tree}"]), tree);
    assert_eq!(r.git(&["ls-tree", "-r", "--name-only", "HEAD~2"]), "b\nbin\nmove me");
    assert_eq!(meta(&r, "HEAD~1"), meta(&r, "HEAD~2"));
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert_eq!(r.head(), head);

    r.write("later", "dirty\n");
    let v = env.ok("rewrite.splitChanges", split(json!(["bin"]), false, Value::Null)).await;
    assert_eq!((kind(&v), r.exists("bin"), log(&r).len(), r.read("later").as_str()), ("success", false, 3, "dirty\n"), "{v}");
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    let e = env.rpc("rewrite.splitChanges", split(json!([ODD, "moved 文件", "b", "bin"]), true, json!("x"))).await.unwrap_err();
    assert_eq!(e.code, "allChangesSelected");
    assert_eq!(env.rpc("rewrite.splitChanges", split(json!(["later"]), true, json!("x"))).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("rewrite.splitChanges", split(json!(["bin"]), true, Value::Null)).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn split_drop_conflict_falls_back() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "0\n", "base");
    r.write("g", "g\n");
    let c = r.commit("f", "1\n", "c");
    let head = r.commit("f", "2\n", "d");
    let args = json!({"root": r.root(), "commit": c, "paths": ["f"], "extract": false});
    let v = env.ok("rewrite.splitChanges", args.clone()).await;
    assert_eq!((kind(&v), &v["files"]), ("conflicts", &json!(["f"])), "{v}");
    env.ok("rebase.abort", json!({"root": r.root()})).await;
    assert_eq!(r.head(), head);
    env.ok("rewrite.splitChanges", args).await;
    env.auto_respond(|p| json!({"message": p["payload"]["message"]}));
    r.write("f", "2\n");
    r.git(&["add", "f"]);
    let v = env.ok("rebase.continue", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), &v["previousHead"], r.git(&["show", "HEAD~1:f"])), ("success", &json!(head), "0".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn hooks_worktree_and_other_branches_untouched() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1", "a");
    let b = r.commit("b", "1", "b");
    r.commit("c", "1", "c");
    let wt = TestRepo { path: env.root_dir().join("工作 树") };
    r.git(&["worktree", "add", "-q", "-b", "wt", wt.path.to_str().unwrap()]);
    let main = r.head();
    let v = env.ok("rewrite.drop", json!({"root": wt.root(), "commits": [b]})).await;
    assert_eq!((kind(&v), log(&wt), r.head()), ("success", vec!["a".into(), "c".into()], main));
    assert!(!wt.exists("b") && r.exists("b"));
    // 工作树里的常规变基：标记与消息映射位于各自的 git 目录
    let h = wt.head();
    let v = env.ok("rebase.runInteractive", json!({"root": wt.root(), "options": {"upstream": "HEAD~1"}, "entries": [{"action": "edit", "hash": h, "message": "x"}]})).await;
    assert_eq!(kind(&v), "stoppedForEdit");
    env.ok("rebase.abort", json!({"root": wt.root()})).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shelve_policy_saves_and_restores() {
    let env = TestEnv::new().await;
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "shelve"}})).unwrap();
    let r = env.repo("搁置 r");
    env.open(&[&r]);
    r.commit(ODD, "0\n", "odd");
    let (m, s) = diverge(&r);
    r.write(ODD, "本地\n");
    // 直接完成：同一次调用内恢复
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": ["HEAD"]})).await;
    assert_eq!((kind(&v), r.read(ODD).as_str()), ("success", "本地\n"), "{v}");
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    // 停在冲突：记录落盘，中止与完成都会取回
    let args = json!({"root": r.root(), "options": {"upstream": "side"}, "saveChanges": true});
    let v = env.ok("rebase.start", args.clone()).await;
    assert_eq!((kind(&v), &v["savedChanges"], r.read(ODD).as_str()), ("conflicts", &json!("shelf"), "0\n"), "{v}");
    assert_eq!(env.ok("rewrite.savedChanges", json!({"root": r.root()})).await[0]["savedAs"], json!("shelf"));
    env.ok("rebase.abort", json!({"root": r.root()})).await;
    assert_eq!((r.head(), r.read(ODD).as_str(), r.git(&["stash", "list"]).as_str()), (m, "本地\n", ""));
    env.ok("rebase.start", args).await;
    let v = env.ok("rebase.skip", json!({"root": r.root()})).await;
    assert_eq!((kind(&v), r.head(), r.read(ODD).as_str()), ("success", s, "本地\n"), "{v}");
    assert_eq!(env.ok("rewrite.savedChanges", json!({"root": r.root()})).await, json!([]));
}

// ───────────── 应用所选改动 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn apply_selected_changes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    env.open(&[&r]);
    r.commit(ODD, "1\n2\n3\n4\n5\n", "base");
    r.write("n", "new\n");
    let c = r.commit(ODD, "ONE\n2\n3\n4\n5\n", "c");
    let list = active_list(&env).await;
    let args = |rev: bool, paths: Value| json!({"root": r.root(), "commit": c, "paths": paths, "reverse": rev, "changelist": list});
    // 工作区已有不相关改动，并且有暂存内容
    r.write(ODD, "ONE\n2\n3\n4\nmine\n");
    r.write("staged", "s");
    r.git(&["add", "staged"]);
    let v = env.ok("rewrite.applyChanges", args(true, json!([ODD]))).await;
    assert_eq!((kind(&v), r.read(ODD).as_str(), r.read("n").as_str()), ("success", "1\n2\n3\n4\nmine\n", "new\n"), "{v}");
    assert!(status(&r).contains(" M ") && status(&r).contains("A  staged"));
    let v = env.ok("rewrite.applyChanges", args(true, json!([ODD]))).await;
    assert_eq!(v["upToDate"], json!(true));
    let v = env.ok("rewrite.applyChanges", args(false, json!([ODD]))).await;
    assert_eq!((kind(&v), r.read(ODD).as_str()), ("success", "ONE\n2\n3\n4\nmine\n"));
    // 反向应用“新增文件” = 删除；再正向应用 = 加回并纳入版本控制
    env.ok("rewrite.applyChanges", args(true, json!(["n"]))).await;
    assert!(!r.exists("n"));
    r.git(&["rm", "-q", "--cached", "n"]);
    env.ok("rewrite.applyChanges", args(false, json!(["n"]))).await;
    assert_eq!((r.read("n").as_str(), r.git(&["ls-files", "n"]).as_str()), ("new\n", "n"));
    // 冲突：登记为未合并，双方内容都保留
    r.write(ODD, "其他\n2\n3\n4\nmine\n");
    let v = env.ok("rewrite.applyChanges", args(true, json!([ODD]))).await;
    assert_eq!((kind(&v), &v["files"]), ("conflicts", &json!([ODD])));
    assert!(r.read(ODD).contains("<<<<<<<") && r.git(&["show", &format!(":2:{ODD}")]).starts_with("其他"));
    assert_eq!(env.rpc("rewrite.applyChanges", args(true, json!([ODD]))).await.unwrap_err().code, "unmerged");
    assert!(status(&r).contains("A  staged"));
    assert!(std::fs::read_dir(r.path.join(".git/gitloom")).unwrap().next().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn apply_binary_crlf_and_untracked() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.git(&["config", "core.autocrlf", "true"]);
    r.commit("t", "a\r\nb\r\n", "base");
    std::fs::write(r.path.join("bin"), [0u8, 1, 2, 255]).unwrap();
    let c = r.commit("t", "a\r\nB\r\n", "c");
    let args = |rev: bool, p: &str| json!({"root": r.root(), "commit": c, "paths": [p], "reverse": rev});
    env.ok("rewrite.applyChanges", args(true, "t")).await;
    assert_eq!(r.read("t"), "a\r\nb\r\n");
    r.git(&["rm", "-q", "--cached", "bin"]);
    r.git(&["commit", "-q", "-m", "rm bin"]);
    // 同名未跟踪文件内容不同：冲突而不是覆盖
    std::fs::write(r.path.join("bin"), [9u8, 0]).unwrap();
    let v = env.ok("rewrite.applyChanges", args(false, "bin")).await;
    assert_eq!((kind(&v), std::fs::read(r.path.join("bin")).unwrap()), ("conflicts", vec![9u8, 0]));
}

#[tokio::test(flavor = "multi_thread")]
async fn get_from_revision() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c = r.commit(ODD, "old\n", "one");
    r.write("目录 a/含'引号 b1.txt", "通配符不应匹配到我\n");
    r.commit(ODD, "new\n", "two");
    r.write("目录 a/含'引号 b1.txt", "mine\n");
    r.commit("extra", "x", "three");
    env.ok("rewrite.getFromRevision", json!({"root": r.root(), "rev": c, "paths": [ODD, "extra"]})).await;
    assert_eq!((r.read(ODD).as_str(), r.exists("extra")), ("old\n", false));
    assert_eq!(r.read("目录 a/含'引号 b1.txt"), "mine\n");
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(env.rpc("rewrite.getFromRevision", json!({"root": r.root(), "rev": "nope", "paths": ["a"]})).await.unwrap_err().code, "invalidRef");
}

// ───────────── 性质测试 ─────────────

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

/// 随机线性历史：每个提交只动自己的文件，或共享文件中自己专属的一行，因此任意改写都不会冲突，
/// 最终树可由保留下来的提交集合直接推出。
#[tokio::test(flavor = "multi_thread")]
async fn random_linear_histories() {
    let env = TestEnv::new().await;
    for seed in 1..=12u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let r = env.repo(&format!("随机 {seed}"));
        let n = 3 + rng.below(6);
        // 每行之间留足上下文，保证三方合并互不影响
        let render = |on: &[bool]| (0..n).map(|i| format!("{}{}\n1\n2\n3\n4\n", if on[i] { "改" } else { "原" }, i)).collect::<String>();
        let mut on = vec![false; n];
        r.commit("shared", &render(&on), "base");
        let mut own = vec![false; n];
        let mut hashes = vec![];
        for i in 0..n {
            own[i] = rng.below(2) == 0;
            on[i] = true;
            r.write("shared", &render(&on));
            if own[i] {
                r.write(&format!("目录 {i}/文件 '{i}'.txt"), &format!("{i}\n"));
            }
            hashes.push(commit_as(&r, "shared", &render(&on), &format!("c{i}\n\n正文 {i}"), i));
        }
        let picked: Vec<usize> = (0..n).filter(|_| rng.below(2) == 0).collect();
        let chosen: Vec<&String> = picked.iter().map(|i| &hashes[*i]).collect();
        let (mut expect, mut kept): (Vec<(String, usize)>, Vec<bool>) = ((0..n).map(|i| (format!("c{i}"), i)).collect(), vec![true; n]);
        let head = r.head();
        let v = match rng.below(3) {
            0 if !picked.is_empty() => {
                picked.iter().for_each(|i| kept[*i] = false);
                expect.retain(|e| kept[e.1]);
                env.ok("rewrite.drop", json!({"root": r.root(), "commits": chosen})).await
            }
            1 if picked.len() >= 2 => {
                expect.retain(|e| !picked[1..].contains(&e.1));
                expect.iter_mut().find(|e| e.1 == picked[0]).unwrap().0 = "合并后".into();
                env.ok("rewrite.squash", json!({"root": r.root(), "commits": chosen, "message": "合并后"})).await
            }
            _ => {
                let t = rng.below(n);
                expect[t].0 = "改写后".into();
                env.ok("rewrite.reword", json!({"root": r.root(), "commit": hashes[t], "message": "改写后"})).await
            }
        };
        assert_eq!(kind(&v), "success", "seed {seed}: {v}");
        assert_eq!(r.read("shared"), render(&kept), "seed {seed}");
        for i in 0..n {
            assert_eq!(r.exists(&format!("目录 {i}/文件 '{i}'.txt")), own[i] && kept[i], "seed {seed} file {i}");
        }
        assert_eq!(status(&r), "", "seed {seed}");
        assert_eq!(log(&r)[1..], expect.iter().map(|e| e.0.clone()).collect::<Vec<_>>(), "seed {seed}");
        let actual: Vec<String> = r.git(&["log", "--reverse", "--format=%an|%ad", "--date=raw"]).lines().skip(1).map(|s| s.to_string()).collect();
        assert_eq!(actual, expect.iter().map(|e| format!("作者{}|{} +0530", e.1, 1_600_000_000 + e.1 * 1000)).collect::<Vec<_>>(), "seed {seed}");
        if let Some(t) = v.get("undo") {
            env.ok("rewrite.undo", json!({"token": t})).await;
            assert_eq!((r.head(), r.read("shared")), (head, render(&vec![true; n])));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn continue_can_keep_messages() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    diverge(&r);
    r.git(&["checkout", "-q", "side"]);
    env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "main"}})).await;
    r.write("f.txt", "resolved\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("rebase.continue", json!({"root": r.root(), "keepMessages": true})).await;
    assert_eq!((kind(&v), r.git(&["log", "-1", "--format=%B"]).as_str()), ("success", "side change"));
    assert!(env.events_named("interaction").is_empty());
}

/// 活动 changelist 的真实 id。
async fn active_list(env: &TestEnv) -> String {
    let project = env.eng.projects.read().keys().next().unwrap().clone();
    let v = env.ok("changes.get", json!({"project": project})).await;
    v["changelists"].as_array().unwrap().iter().find(|l| l["active"] == true).unwrap()["id"].as_str().unwrap().to_string()
}

// ───────────── 审查发现的回归 ─────────────

/// 因签名失败（不是冲突）停下时，剩余提交同样要能接着做。
#[tokio::test(flavor = "multi_thread")]
async fn queue_survives_non_conflict_stop() {
    for op in ["pick", "revert"] {
        let env = TestEnv::new().await;
        let r = env.repo("r");
        r.commit("base", "0", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        let picks: Vec<String> = ["x", "y", "z"].iter().map(|n| r.commit(n, n, n)).collect();
        if op == "pick" {
            r.git(&["checkout", "-q", "main"]);
        }
        let before = log(&r).len();
        r.git(&["config", "commit.gpgsign", "true"]);
        r.git(&["config", "gpg.program", "gitloom-no-such-gpg"]);
        let v = env.ok(&format!("{op}.start"), json!({"root": r.root(), "commits": picks})).await;
        assert_eq!((kind(&v), v["remaining"].as_array().unwrap().len()), ("error", 3), "{v}");
        // 命令行与界面都应看到进行中的操作，可以中止。
        assert!(r.exists(if op == "pick" { ".git/CHERRY_PICK_HEAD" } else { ".git/REVERT_HEAD" }));
        env.ok("pick.abort", json!({"root": r.root()})).await;
        assert_eq!((status(&r), log(&r).len()), ("".into(), before));
        env.ok(&format!("{op}.start"), json!({"root": r.root(), "commits": picks})).await;
        // 仍未修好时重复继续，队列不能变短。
        let v = env.ok("pick.continue", json!({"root": r.root()})).await;
        assert_eq!((kind(&v), v["remaining"].as_array().unwrap().len()), ("error", 3), "{v}");
        r.git(&["config", "commit.gpgsign", "false"]);
        let v = env.ok("pick.continue", json!({"root": r.root()})).await;
        assert_eq!((kind(&v), v["commits"].as_u64(), &v["remaining"]), ("success", Some(3), &json!([])), "{v}");
        assert_eq!(log(&r).len(), before + 3);
        assert_eq!(["x", "y", "z"].iter().all(|n| r.exists(n)), op == "pick");
    }
}

/// 应用设置里开启的签名，在继续时也要生效。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn continue_signs_when_enabled_in_settings() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    env.eng.settings.patch(json!({"commit": {"gpgSign": true, "gpgKey": "KEY1"}})).unwrap();
    let r = env.repo("r");
    let (_, s) = diverge(&r);
    let gpg = env.root_dir().join("gpg.sh");
    std::fs::write(&gpg, "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED ' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\n%s\\n-----END PGP SIGNATURE-----\\n' \"$*\"\n").unwrap();
    std::fs::set_permissions(&gpg, std::fs::Permissions::from_mode(0o755)).unwrap();
    r.git(&["config", "gpg.program", gpg.to_str().unwrap()]);
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [s]})).await;
    assert_eq!(kind(&v), "conflicts", "{v}");
    r.write("f.txt", "resolved\n");
    r.git(&["add", "f.txt"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!(kind(&v), "success", "{v}");
    let raw = r.git(&["cat-file", "commit", "HEAD"]);
    assert!(raw.contains("gpgsig") && raw.contains("KEY1"), "{raw}");
}

/// 只存在于暂存区的内容无法按原样放回时，stash 必须保留并报告。
#[tokio::test(flavor = "multi_thread")]
async fn stash_keeps_index_only_content() {
    for staging in [true, false] {
        let env = TestEnv::new().await;
        stash_policy(&env);
        env.eng.settings.patch(json!({"git": {"stagingAreaEnabled": staging}})).unwrap();
        let r = env.repo("r");
        r.commit("a", "A\n", "base");
        r.commit("b", "1\n2\n3\n4\n5\n", "b");
        r.git(&["checkout", "-q", "-b", "up"]);
        r.commit("a", "C\n", "up");
        r.git(&["checkout", "-q", "main"]);
        r.commit("own", "1", "own");
        // 暂存 B，工作区又改回 A。
        r.write("a", "B\n");
        r.git(&["add", "a"]);
        r.write("a", "A\n");
        r.write("b", "1\n2\n3\n4\nmine\n");
        let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "up"}, "saveChanges": true})).await;
        assert_eq!(kind(&v), "success", "{v}");
        let c = &v["restoreConflicts"][0];
        assert_eq!((c["savedAs"].as_str(), &c["files"], &c["indexOnly"]), (Some("stash"), &json!(["a"]), &json!(true)), "{v}");
        assert_eq!((r.read("a"), r.read("b")), ("C\n".into(), "1\n2\n3\n4\nmine\n".into()));
        assert_eq!(c["hash"].as_str(), Some(r.git(&["rev-parse", "stash@{0}"]).as_str()));
        assert_eq!(r.git(&["show", "stash@{0}^2:a"]), "B");

        // 能原样放回时连暂存内容一起恢复，不留 stash。
        let q = env.repo("q");
        q.commit("a", "A\n", "base");
        q.git(&["checkout", "-q", "-b", "up"]);
        q.commit("z", "1", "up");
        q.git(&["checkout", "-q", "main"]);
        q.commit("own", "1", "own");
        q.write("a", "B\n");
        q.git(&["add", "a"]);
        q.write("a", "A\n");
        let v = env.ok("rebase.start", json!({"root": q.root(), "options": {"upstream": "up"}, "saveChanges": true})).await;
        assert!(v.get("restoreConflicts").is_none(), "{v}");
        assert_eq!((q.git(&["show", ":a"]), q.read("a"), q.git(&["stash", "list"])), ("B".into(), "A\n".into(), "".into()));
    }
}

/// 暂存内容与工作区一致时，索引放不回去也没有丢失内容，不必保留 stash。
#[tokio::test(flavor = "multi_thread")]
async fn stash_dropped_when_index_is_in_worktree() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    env.eng.settings.patch(json!({"git": {"stagingAreaEnabled": true}})).unwrap();
    let r = env.repo("r");
    r.commit("a", "1\n2\n3\n4\n5\n6\n7\n", "base");
    r.git(&["checkout", "-q", "-b", "up"]);
    r.commit("a", "1\n2\nTHREE\n4\n5\n6\n7\n", "up");
    r.git(&["checkout", "-q", "main"]);
    r.commit("own", "1", "own");
    r.write("a", "1\n2\n3\n4\n5\nmine\n7\n");
    r.git(&["add", "a"]);
    let v = env.ok("rebase.start", json!({"root": r.root(), "options": {"upstream": "up"}, "saveChanges": true})).await;
    assert!(v.get("restoreConflicts").is_none(), "{v}");
    assert_eq!((r.read("a"), r.git(&["stash", "list"])), ("1\n2\nTHREE\n4\n5\nmine\n7\n".into(), "".into()));
}

/// 写工作区期间取消：要么没有动过，要么冲突已登记，不能只留下冲突标记。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_while_applying_registers_conflicts() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    env.open(&[&r]);
    r.commit("f.txt", "base\n", "base");
    let c = r.commit("f.txt", "changed\n", "c");
    r.commit("f.txt", "other\n", "other");
    let mark = env.root_dir().join("mark");
    r.git(&["config", "filter.slow.smudge", &format!("touch '{}'; sleep 1; cat", mark.display())]);
    r.git(&["config", "filter.slow.clean", "cat"]);
    r.write(".git/info/attributes", "f.txt filter=slow\n");
    let eng = env.eng.clone();
    let m = mark.clone();
    tokio::spawn(async move {
        while !m.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        eng.cancel_task("t")
    });
    let v = env.rpc("rewrite.applyChanges", json!({"root": r.root(), "commit": c, "paths": ["f.txt"], "reverse": true, "changelist": active_list(&env).await, "taskId": "t"})).await;
    assert!(mark.exists());
    assert!(r.read("f.txt").contains("<<<<<<<"));
    assert_ne!(r.git(&["ls-files", "-u"]), "", "{v:?}");
    assert_eq!(kind(&v.unwrap()), "conflicts");
}

/// 撤销凭据只对改写时所在的分支有效。
#[tokio::test(flavor = "multi_thread")]
async fn undo_refuses_other_branch() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1", "one");
    let c = r.commit("a", "2", "two");
    let v = env.ok("rewrite.reword", json!({"root": r.root(), "commit": c, "message": "新"})).await;
    let new = r.head();
    r.git(&["checkout", "-q", "-b", "B"]);
    let undo = json!({"token": v["undo"]});
    assert_eq!(env.rpc("rewrite.undo", undo.clone()).await.unwrap_err().code, "headMoved");
    r.git(&["checkout", "-q", "--detach"]);
    assert_eq!(env.rpc("rewrite.undo", undo.clone()).await.unwrap_err().code, "headMoved");
    assert_eq!((r.git(&["rev-parse", "main"]), r.git(&["rev-parse", "B"])), (new.clone(), new));
    r.git(&["checkout", "-q", "main"]);
    env.ok("rewrite.undo", undo).await;
    assert_eq!(r.head(), c);
    // 游离状态下的改写只能在游离状态下撤销。
    r.git(&["checkout", "-q", "--detach"]);
    let v = env.ok("rewrite.undoCommit", json!({"root": r.root(), "commit": c})).await;
    r.git(&["checkout", "-q", "-b", "C"]);
    assert_eq!(env.rpc("rewrite.undo", json!({"token": v["undo"]})).await.unwrap_err().code, "headMoved");
    r.git(&["checkout", "-q", "--detach"]);
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    assert_eq!(r.head(), c);
}

/// 选中大量提交、路径很深时命令行不能无限变长：Windows 上限为 32767 字符。
/// 这里用包装脚本拦下超长的命令；为缩短用时，上限与提交数按比例缩小。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn long_selections_keep_command_line_short() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let git = env.root_dir().join("git-limited");
    std::fs::write(&git, "#!/bin/sh\nLC_ALL_OLD=$LC_ALL; LC_ALL=C; a=\"$*\"; n=${#a}; LC_ALL=$LC_ALL_OLD\n[ $n -gt 12000 ] && { echo \"command line too long: $n\" >&2; exit 126; }\nexec git \"$@\"\n").unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
    env.eng.settings.patch(json!({"git": {"executable": git}})).unwrap();
    let r = env.repo("r");
    let n = 320;
    let mut s = String::from("commit refs/heads/main\ncommitter T <t@x> 1 +0000\ndata 1\nb\nM 100644 inline f\ndata 1\n0\n");
    for i in 0..n {
        s += &format!("commit refs/heads/main\ncommitter T <t@x> {} +0000\ndata 1\nc\nM 100644 inline d{i}\ndata 1\n0\n", i + 2);
    }
    let mut p = std::process::Command::new("git").current_dir(&r.path).args(["fast-import", "--quiet"]).stdin(std::process::Stdio::piped()).spawn().unwrap();
    std::io::Write::write_all(&mut p.stdin.take().unwrap(), s.as_bytes()).unwrap();
    assert!(p.wait().unwrap().success());
    r.git(&["reset", "-q", "--hard"]);
    let newest: Vec<String> = r.git(&["rev-list", "main"]).lines().map(|s| s.to_string()).collect();
    // 首个提交就受阻，只检查排序结果；根提交也在其中。
    r.write(&format!("d{}", n - 1), "dirty");
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": newest.iter().rev().collect::<Vec<_>>()})).await;
    assert_eq!((kind(&v), &v["remaining"]), ("localChanges", &json!(newest)));
    r.git(&["checkout", "-q", "."]);
    let v = env.ok("rewrite.drop", json!({"root": r.root(), "commits": newest[..n]})).await;
    assert_eq!((kind(&v), log(&r).len()), ("success", 1), "{v}");

    let deep = ["很深的目录x".repeat(6), "y".repeat(120)].join("/");
    let paths: Vec<String> = (0..120).map(|i| format!("{deep}/{i}")).collect();
    for p in &paths {
        r.write(p, "1");
    }
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-m", "deep"]);
    let v = env.ok("rewrite.applyChanges", json!({"root": r.root(), "commit": "HEAD", "paths": paths, "reverse": true})).await;
    assert_eq!((kind(&v), r.exists(&paths[7])), ("success", false), "{v}");
}
