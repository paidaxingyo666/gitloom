//! sync 命令；远程用本地裸仓库。
mod common;
use common::{TestEnv, TestRepo};
use serde_json::{json, Value};
use std::path::PathBuf;

fn len(v: &Value) -> usize {
    v.as_array().unwrap().len()
}

/// 裸远程 + 两个克隆，均在 main 且跟踪 origin/main。
struct Pair {
    bare: PathBuf,
    mine: TestRepo,
    theirs: TestRepo,
}

fn pair(env: &TestEnv, name: &str) -> Pair {
    let bare = env.bare(&format!("{name}.git"));
    let theirs = env.repo(&format!("{name} 他人"));
    theirs.write("共享 \"f\"".replace('"', "'").as_str(), "base\n");
    theirs.commit("a.txt", "a\n", "base");
    theirs.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    theirs.git(&["push", "-qu", "origin", "main"]);
    let path = env.root_dir().join(format!("{name} 我的"));
    theirs.git(&["clone", "-q", bare.to_str().unwrap(), path.to_str().unwrap()]);
    Pair { bare, mine: TestRepo { path }, theirs }
}

impl Pair {
    fn incoming(&self, path: &str, text: &str) -> String {
        let h = self.theirs.commit(path, text, &format!("incoming {path}"));
        self.theirs.git(&["push", "-q", "origin", "main"]);
        h
    }
}

async fn stash_policy(env: &TestEnv) {
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "stash"}})).unwrap();
}

fn push_args(r: &TestRepo, source: &str, target: &str) -> Value {
    json!({"specs": [{"root": r.path, "source": source, "target": {"remote": "origin", "branch": target}}], "force": false, "tags": "none", "noVerify": false})
}
fn with(mut v: Value, extra: Value) -> Value {
    v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    v
}

#[cfg(unix)]
fn hook(dir: &std::path::Path, name: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn fetch_all_and_prune() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let second = env.bare("second.git");
    p.theirs.git(&["push", "-q", second.to_str().unwrap(), "main"]);
    p.mine.git(&["remote", "add", "second", second.to_str().unwrap()]);
    p.theirs.git(&["push", "-q", "origin", "main:old"]);
    p.mine.git(&["fetch", "-q", "origin"]);
    p.theirs.git(&["push", "-q", "origin", ":old", "main:新 x".replace(' ', "-").as_str()]);
    p.incoming("b", "b\n");
    let none = env.repo("no remote");
    let v = env.ok("sync.fetch", json!({"roots": [p.mine.path, none.path], "taskId": "t"})).await;
    // origin/main、origin/新-x、second/main 更新，origin/old 清理。
    assert_eq!((v["updatedRefs"].clone(), len(&v["errors"])), (json!(4), 0), "{v}");
    assert_eq!(v["pruned"], json!([{"root": p.mine.path, "refs": ["origin/old"]}]));
    assert_eq!(env.ok("sync.fetch", json!({"roots": [p.mine.path]})).await["updatedRefs"], 0);

    std::fs::remove_dir_all(&second).unwrap();
    let h = p.incoming("c", "c\n");
    let v = env.ok("sync.fetch", json!({"roots": [p.mine.path]})).await;
    assert_eq!((v["updatedRefs"].clone(), len(&v["errors"])), (json!(1), 1));
    assert!(v["errors"][0]["message"].as_str().unwrap().starts_with("second: "));
    assert_eq!(p.mine.git(&["rev-parse", "origin/main"]), h);
    let v = env.ok("sync.fetch", json!({"roots": [p.mine.path], "remote": "nope"})).await;
    assert_eq!(v["errors"][0]["reason"], "notFound");
    let e = env.rpc("sync.fetch", json!({"roots": [p.mine.path], "remote": "--upload-pack=x"})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn fetch_refspec_unshallow_and_incoming() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    p.incoming("b", "b\n");
    let path = env.root_dir().join("shallow");
    let url = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, p.bare.to_string_lossy().replace('\\', "/"));
    p.mine.git(&["clone", "-q", "--depth=1", &url, path.to_str().unwrap()]);
    let s = TestRepo { path };
    assert_eq!(s.git(&["rev-list", "--count", "HEAD"]), "1");
    for _ in 0..2 {
        // 第二次已是完整仓库，不得报错。
        let v = env.ok("sync.fetch", json!({"roots": [s.path], "unshallow": true})).await;
        assert_eq!(len(&v["errors"]), 0, "{v}");
    }
    assert_eq!(s.git(&["rev-list", "--count", "HEAD"]), "2");
    env.ok("sync.fetch", json!({"roots": [s.path], "refspec": "refs/heads/main:refs/heads/copy"})).await;
    assert_eq!(s.git(&["rev-parse", "copy"]), s.head());

    assert_eq!(env.ok("sync.checkIncoming", json!({"roots": [s.path]})).await[0]["branches"], json!([]));
    p.incoming("c", "c\n");
    assert_eq!(env.ok("sync.checkIncoming", json!({"roots": [s.path]})).await[0]["branches"], json!(["main"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn preview_targets_and_commits() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    let first = r.commit("x", "1", "一");
    r.commit("y", "1", "二");
    let v = env.ok("sync.pushPreview", json!({"root": r.path})).await;
    assert_eq!(v["target"], json!({"remote": "origin", "branch": "main"}));
    assert_eq!((v["newBranch"].clone(), v["protected"].clone(), v["isUpstream"].clone(), v["totalCommits"].clone()), (json!(false), json!(true), json!(true), json!(2)));
    assert_eq!(v["commits"][0]["subject"], "二");
    // 新分支只列该远程没有的提交。
    r.git(&["checkout", "-qb", "topic/新"]);
    r.git(&["commit", "-q", "--allow-empty", "-m", "三"]);
    let v = env.ok("sync.pushPreview", json!({"root": r.path})).await;
    assert_eq!((v["newBranch"].clone(), v["willSetUpstream"].clone(), len(&v["commits"])), (json!(true), json!(true), 3));
    assert_eq!(v["target"]["branch"], "topic/新");
    // 推送到指定提交；目标可覆盖。
    let v = env.ok("sync.pushPreview", json!({"root": r.path, "source": first, "target": {"remote": "origin", "branch": "main"}})).await;
    assert_eq!((v["source"].clone(), len(&v["commits"])), (json!(first), 1));
    // push refspec 优先于上游。
    r.git(&["config", "remote.origin.push", "refs/heads/*:refs/for/*"]);
    let v = env.ok("sync.pushPreview", json!({"root": r.path, "source": "main"})).await;
    assert_eq!((v["target"]["branch"].clone(), v["newBranch"].clone(), v["protected"].clone()), (json!("refs/for/main"), json!(true), json!(false)));

    r.git(&["checkout", "-q", "--detach"]);
    let v = env.ok("sync.pushPreview", json!({"root": r.path})).await;
    assert_eq!((v["source"].clone(), v["target"].clone()), (Value::Null, Value::Null));
    let e = env.repo("empty");
    let v = env.ok("sync.pushPreview", json!({"root": e.path})).await;
    assert_eq!((v["source"].clone(), len(&v["commits"])), (Value::Null, 0));
    e.commit("f", "1", "one");
    assert_eq!(env.ok("sync.pushPreview", json!({"root": e.path})).await["target"], Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn preview_truncates() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let mut s = String::new();
    for i in 0..1100 {
        let from = if i == 0 { "from refs/heads/main^0\n" } else { "" };
        s += &format!("commit refs/heads/big\ncommitter T <t@e> {} +0000\ndata 1\nx\n{from}\n", 1_700_000_000 + i);
    }
    gitcore::GitCmd::new(&env.eng, &p.mine.path, "fast-import").arg("--quiet").stdin(s).run_ok().await.unwrap();
    let v = env.ok("sync.pushPreview", json!({"root": p.mine.path, "source": "big"})).await;
    assert_eq!((len(&v["commits"]), v["totalCommits"].clone()), (1000, json!(1100)));
}

#[tokio::test(flavor = "multi_thread")]
async fn push_files_are_zipped() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c1 = r.commit("带 空格.txt", "1\n2\n3\n", "root");
    let v = env.ok("sync.pushFiles", json!({"commits": [{"root": r.path, "hash": c1}]})).await;
    assert_eq!(v[0]["changes"], json!([{"path": "带 空格.txt", "status": "added", "additions": 3, "deletions": 0}]));
    r.git(&["mv", "带 空格.txt", "改名.txt"]);
    let c2 = r.commit("bin", "\0\0", "rename");
    let c3 = r.commit("改名.txt", "1\n2\n3\n4\n", "edit");
    let v = env.ok("sync.pushFiles", json!({"commits": [{"root": r.path, "hash": c3}, {"root": r.path, "hash": c2}]})).await;
    let ch = v[0]["changes"].as_array().unwrap();
    assert_eq!(ch.len(), 2);
    assert_eq!((ch[1]["path"].clone(), ch[1]["oldPath"].clone(), ch[1]["status"].clone()), (json!("改名.txt"), json!("带 空格.txt"), json!("renamed")));
    // 合并提交只列解决冲突的文件。
    r.git(&["checkout", "-qb", "side", &c2]);
    r.commit("改名.txt", "side\n", "s");
    r.commit("side only", "x", "s2");
    r.git(&["checkout", "-q", "main"]);
    r.try_git(&["merge", "side"]);
    let m = r.commit("改名.txt", "resolved\n", "merge");
    let v = env.ok("sync.pushFiles", json!({"commits": [{"root": r.path, "hash": m}]})).await;
    assert_eq!(v[0]["changes"], json!([{"path": "改名.txt", "status": "modified"}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn push_success_variants() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    r.commit("x", "1", "one");
    let two = r.commit("y", "1", "two");
    r.commit("z", "1", "three");
    r.git(&["tag", "-a", "-m", "m", "v1", &two]);
    // 推送到指定提交。
    let v = env.ok("sync.push", with(push_args(r, &two, "main"), json!({"tags": "followTags"}))).await;
    let x = &v["results"][0];
    assert_eq!((x["status"].clone(), x["commits"].clone(), x["pushedTags"].clone()), (json!("success"), json!(2), json!(["v1"])), "{v}");
    let v = env.ok("sync.push", push_args(r, "main", "main")).await;
    assert_eq!(v["results"][0]["commits"], 1);
    r.git(&["tag", "light"]);
    let v = env.ok("sync.push", with(push_args(r, "main", "main"), json!({"tags": "all"}))).await;
    assert_eq!((v["results"][0]["status"].clone(), v["results"][0]["pushedTags"].clone()), (json!("upToDate"), json!(["light"])));
    // 新分支：自动设置上游；明确 false 时不设置。
    r.git(&["checkout", "-qb", "新/topic"]);
    r.commit("w", "1", "four");
    let v = env.ok("sync.push", push_args(r, "新/topic", "新/topic")).await;
    assert_eq!((v["results"][0]["status"].clone(), v["results"][0]["commits"].clone()), (json!("newBranch"), json!(1)));
    assert_eq!(r.git(&["rev-parse", "--abbrev-ref", "@{u}"]), "origin/新/topic");
    r.git(&["branch", "b2"]);
    let mut a = push_args(r, "b2", "b2");
    a["specs"][0]["setUpstream"] = json!(false);
    env.ok("sync.push", a).await;
    assert!(!r.try_git(&["rev-parse", "b2@{u}"]).0);
    assert!(v["output"].as_str().unwrap().contains("[new branch]"));
}

#[tokio::test(flavor = "multi_thread")]
async fn push_rejections_and_force() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    r.git(&["push", "-q", "origin", "main:dev"]);
    r.git(&["checkout", "-q", "--track", "-b", "dev", "origin/dev"]);
    r.commit("x", "1", "mine");
    p.theirs.git(&["fetch", "-q"]);
    p.theirs.git(&["checkout", "-q", "dev"]);
    p.theirs.commit("t", "1", "theirs");
    p.theirs.git(&["push", "-q", "origin", "dev"]);
    let theirs = p.theirs.head();
    let v = env.ok("sync.push", push_args(r, "dev", "dev")).await;
    assert_eq!((v["results"][0]["status"].clone(), v["results"][0]["canUpdate"].clone()), (json!("rejectedNoFf"), json!(true)), "{v}");
    // 本地不知道远程的新提交，lease 必须拒绝。
    let force = |x: Value| with(push_args(r, "dev", "dev"), with(json!({"force": true}), x));
    let v = env.ok("sync.push", force(json!({}))).await;
    assert_eq!(v["results"][0]["status"], "rejectedStale", "{v}");
    assert_eq!(r.git(&["ls-remote", "origin", "refs/heads/dev"]).split('\t').next().unwrap(), theirs);
    let v = env.ok("sync.push", force(json!({"noLease": true}))).await;
    assert_eq!(v["results"][0]["status"], "forced");
    // 知道最新位置后 lease 通过。
    r.git(&["commit", "-q", "--amend", "-m", "amended"]);
    assert_eq!(env.ok("sync.push", force(json!({}))).await["results"][0]["status"], "forced");
    // 受保护分支，全名也不能绕过。
    for t in ["main", "refs/heads/main"] {
        let e = env.rpc("sync.push", with(push_args(r, "dev", t), json!({"force": true}))).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.details.unwrap()["branch"].clone()), ("protectedBranch", json!("main")));
    }
    let e = env.rpc("sync.push", push_args(r, "dev", "a:b")).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn push_hooks() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    r.commit("x", "1", "one");
    hook(&r.path.join(".git/hooks"), "pre-push", "echo local-hook-says-no >&2; exit 1");
    assert_eq!(env.ok("sync.pushPreview", json!({"root": r.path})).await["hasPrePushHook"], true);
    let v = env.ok("sync.push", push_args(r, "main", "main")).await;
    assert_eq!(v["results"][0]["status"], "error");
    assert!(v["output"].as_str().unwrap().contains("local-hook-says-no"));
    hook(&p.bare.join("hooks"), "pre-receive", "echo remote-says-no; exit 1");
    let v = env.ok("sync.push", with(push_args(r, "main", "main"), json!({"noVerify": true}))).await;
    assert_eq!(v["results"][0]["status"], "rejectedOther");
    assert!(v["results"][0]["message"].as_str().unwrap().contains("remote-says-no"));
}

#[tokio::test(flavor = "multi_thread")]
async fn push_many_continues_after_error() {
    let env = TestEnv::new().await;
    let (a, b) = (pair(&env, "a"), pair(&env, "b"));
    a.mine.commit("x", "1", "one");
    b.mine.commit("x", "1", "one");
    std::fs::remove_dir_all(&a.bare).unwrap();
    let mut args = push_args(&a.mine, "main", "main");
    let other = push_args(&b.mine, "main", "main")["specs"][0].clone();
    args["specs"].as_array_mut().unwrap().push(other);
    let v = env.ok("sync.push", args).await;
    assert_eq!((v["results"][0]["status"].clone(), v["results"][1]["status"].clone()), (json!("error"), json!("success")));
}

#[tokio::test(flavor = "multi_thread")]
async fn update_merge_and_rebase() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    for method in ["merge", "rebase"] {
        let p = pair(&env, method);
        let r = &p.mine;
        let from = r.head();
        r.commit("本地 1", "1", "local");
        p.incoming("in 1", "1\n");
        let to = p.incoming("a.txt", "a\nincoming\n");
        // 与传入文件重叠，必须先保存。
        r.write("a.txt", "local\na\n");
        let proj = env.open(&[r]);
        let v = env.ok("sync.update", json!({"project": proj.id, "method": method})).await;
        assert_eq!(v["updated"], json!([{"root": r.path, "branch": "main", "from": from, "to": to, "commits": 2, "files": 2}]), "{v}");
        assert_eq!(r.git(&["rev-list", "--count", "--merges", "HEAD"]), if method == "merge" { "1" } else { "0" });
        if method == "merge" {
            assert_eq!(r.git(&["log", "-1", "--format=%s"]), "Merge remote-tracking branch 'origin/main'");
        }
        // 相邻行可能冲突，但改动一定没有丢。
        if len(&v["restoreConflicts"]) == 0 {
            assert!(r.read("a.txt").contains("local"));
            assert_eq!(r.git(&["stash", "list"]), "");
        } else {
            assert_eq!(r.git(&["stash", "list"]).lines().count(), 1);
            r.git(&["reset", "-q", "--hard"]);
        }
        let v = env.ok("sync.update", json!({"project": proj.id, "method": method})).await;
        assert_eq!(v["upToDate"], json!([r.path]));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn update_avoids_needless_saving() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let p = pair(&env, "a");
    p.incoming("in", "1\n");
    // 不重叠的改动：变基时快进即可，不产生贮藏。
    p.mine.write("a.txt", "local\n");
    let proj = env.open(&[&p.mine]);
    let v = env.ok("sync.update", json!({"project": proj.id, "method": "rebase"})).await;
    assert_eq!(len(&v["updated"]), 1);
    p.incoming("in2", "1\n");
    env.ok("sync.update", json!({"project": proj.id, "method": "merge"})).await;
    assert_eq!(p.mine.read("a.txt"), "local\n");
    let cmds: Vec<String> = env.events_named("console").iter().map(|e| e["text"].as_str().unwrap().to_string()).collect();
    assert!(!cmds.iter().any(|c| c.contains("stash push")));
}

#[tokio::test(flavor = "multi_thread")]
async fn update_conflicts_keep_changes_saved() {
    let env = TestEnv::new().await;
    // 变基续行时会询问提交消息，原样应答。
    env.auto_respond(|e| json!({"message": e["payload"]["message"]}));
    for (method, policy) in [("merge", "stash"), ("rebase", "stash"), ("merge", "shelve"), ("rebase", "shelve")] {
        env.eng.settings.patch(json!({"git": {"saveChangesPolicy": policy}})).unwrap();
        let (p, q) = (pair(&env, &format!("p {method} {policy}")), pair(&env, &format!("q {method} {policy}")));
        p.incoming("a.txt", "theirs\n");
        p.mine.commit("a.txt", "mine\n", "mine");
        q.incoming("b", "1\n");
        q.mine.commit("c", "1\n", "local");
        for r in [&p.mine, &q.mine] {
            r.write("共享 'f'", "edited\n");
            r.git(&["add", "-A"]);
        }
        let proj = env.open(&[&p.mine, &q.mine]);
        let v = env.ok("sync.update", json!({"project": proj.id, "method": method})).await;
        assert_eq!(v["conflicts"], json!([p.mine.path]), "{v}");
        assert_eq!(v["notRestored"], json!([{"root": p.mine.path, "savedAs": if policy == "stash" { "stash" } else { "shelf" }}]));
        assert_eq!(v["updated"][0]["root"], json!(q.mine.path));
        assert_eq!(p.mine.git(&["stash", "list"]).lines().count(), usize::from(policy == "stash"));
        assert_eq!(q.mine.read("共享 'f'"), "edited\n");
        // 有进行中的操作时，任何仓库都不动。
        q.incoming("d", "1\n");
        let before = q.mine.head();
        let v = env.ok("sync.update", json!({"project": proj.id, "method": method})).await;
        assert_eq!(v["skipped"], json!([{"root": p.mine.path, "reason": "operationInProgress"}]));
        assert_eq!(q.mine.head(), before);
        // 冲突解决、操作结束后，保存的改动能取回。
        p.mine.write("a.txt", "both\n");
        p.mine.git(&["add", "a.txt"]);
        if method == "rebase" {
            env.ok("rebase.continue", json!({"root": p.mine.path})).await;
        } else {
            p.mine.git(&["commit", "-q", "--no-edit"]);
            assert_eq!(env.ok("rewrite.restoreSaved", json!({"root": p.mine.path})).await, json!([]));
        }
        assert_eq!(p.mine.read("共享 'f'"), "edited\n");
        assert_eq!(env.ok("rewrite.savedChanges", json!({"root": p.mine.path})).await, json!([]));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn update_skips_and_errors() {
    let env = TestEnv::new().await;
    let (det, no, gone, ok) = (pair(&env, "det"), pair(&env, "no"), pair(&env, "gone"), pair(&env, "ok"));
    det.mine.git(&["checkout", "-q", "--detach"]);
    no.mine.git(&["branch", "--unset-upstream"]);
    gone.theirs.git(&["push", "-q", "origin", "main:tmp"]);
    gone.mine.git(&["fetch", "-q"]);
    gone.mine.git(&["checkout", "-q", "--track", "-b", "tmp", "origin/tmp"]);
    gone.theirs.git(&["push", "-q", "origin", ":tmp"]);
    ok.incoming("新", "1\n");
    let proj = env.open(&[&det.mine, &no.mine, &gone.mine, &ok.mine]);
    let v = env.ok("sync.update", json!({"project": proj.id, "method": "merge"})).await;
    let reasons: Vec<_> = v["skipped"].as_array().unwrap().iter().map(|s| s["reason"].as_str().unwrap()).collect();
    assert_eq!(reasons, ["detached", "noUpstream", "upstreamGone"]);
    assert_eq!(len(&v["updated"]), 1);
    // 未版本文件挡住：报告文件名，不覆盖。
    ok.incoming("挡 路", "1\n");
    ok.mine.write("挡 路", "mine\n");
    let v = env.ok("sync.update", json!({"project": proj.id, "roots": [ok.mine.path], "method": "merge"})).await;
    assert_eq!((v["errors"][0]["reason"].clone(), v["errors"][0]["files"].clone()), (json!("untracked"), json!(["挡 路"])));
    assert_eq!(ok.mine.read("挡 路"), "mine\n");
    // fetch 失败时什么都不做。
    std::fs::remove_dir_all(&ok.bare).unwrap();
    let v = env.ok("sync.update", json!({"project": proj.id, "roots": [ok.mine.path], "method": "merge"})).await;
    assert_eq!((len(&v["errors"]), len(&v["updated"])), (1, 0));
    assert_eq!(env.rpc("sync.update", json!({"project": "x", "method": "merge"})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn update_empty_repository() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let e = env.repo("empty");
    e.git(&["remote", "add", "origin", p.bare.to_str().unwrap()]);
    e.git(&["config", "branch.main.remote", "origin"]);
    e.git(&["config", "branch.main.merge", "refs/heads/main"]);
    let proj = env.open(&[&e]);
    let v = env.ok("sync.update", json!({"project": proj.id, "method": "rebase"})).await;
    assert_eq!((v["updated"][0]["from"].clone(), v["updated"][0]["commits"].clone(), v["updated"][0]["files"].clone()), (json!(""), json!(1), json!(2)), "{v}");
    assert_eq!(e.head(), p.theirs.head());
}

#[tokio::test(flavor = "multi_thread")]
async fn update_detached_submodule() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let lib = pair(&env, "lib");
    let p = pair(&env, "main");
    p.theirs.git(&["submodule", "add", "-q", lib.bare.to_str().unwrap(), "子 模块"]);
    p.incoming("x", "1");
    p.mine.git(&["pull", "-q"]);
    p.mine.git(&["submodule", "update", "-q", "--init"]);
    let sub = TestRepo { path: p.mine.path.join("子 模块") };
    let from = sub.head();
    let to = lib.incoming("new", "1\n");
    p.theirs.git(&["-C", "子 模块", "pull", "-q"]);
    p.incoming("y", "1");
    sub.write("a.txt", "local\n");
    let proj = env.open(&[&p.mine, &sub]);
    let v = env.ok("sync.update", json!({"project": proj.id, "method": "merge"})).await;
    let u = v["updated"].as_array().unwrap().iter().find(|u| u["root"] == json!(sub.path)).unwrap_or_else(|| panic!("{v}"));
    assert_eq!((u["from"].clone(), u["to"].clone(), u["commits"].clone()), (json!(from), json!(to), json!(1)));
    assert_eq!((sub.head(), sub.read("a.txt")), (to, "local\n".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn update_branch_fast_forward_only() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    r.git(&["checkout", "-qb", "work"]);
    let from = r.git(&["rev-parse", "main"]);
    let to = p.incoming("b", "1\n");
    let v = env.ok("sync.updateBranch", json!({"root": r.path, "branch": "main"})).await;
    assert_eq!(v["updated"], json!([{"root": r.path, "branch": "main", "from": from, "to": to, "commits": 1, "files": 1}]), "{v}");
    assert_eq!(r.git(&["branch", "--show-current"]), "work");
    assert_eq!(len(&env.ok("sync.updateBranch", json!({"root": r.path, "branch": "main"})).await["upToDate"]), 1);
    let v = env.ok("sync.updateBranch", json!({"root": r.path, "branch": "work"})).await;
    assert_eq!(v["skipped"][0]["reason"], "noUpstream");
    // 分叉。
    r.git(&["branch", "-f", "main", &from]);
    r.git(&["checkout", "-q", "main"]);
    let mine = r.commit("m", "1", "mine");
    r.git(&["checkout", "-q", "work"]);
    let v = env.ok("sync.updateBranch", json!({"root": r.path, "branch": "main"})).await;
    assert_eq!(v["errors"][0]["reason"], "rejectedNoFf", "{v}");
    assert_eq!(r.git(&["rev-parse", "main"]), mine);
    // 其他工作树占用。
    r.git(&["worktree", "add", "-q", env.root_dir().join("w").to_str().unwrap(), "main"]);
    let v = env.ok("sync.updateBranch", json!({"root": r.path, "branch": "main"})).await;
    assert_eq!(v["errors"][0]["reason"], "checkedOut", "{v}");
    // 当前分支走完整流程。
    r.git(&["branch", "--set-upstream-to=origin/main"]);
    let v = env.ok("sync.updateBranch", json!({"root": r.path, "branch": "work"})).await;
    assert_eq!(v["updated"][0]["branch"], "work");
}

#[tokio::test(flavor = "multi_thread")]
async fn rebase_check() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    let check = || env.ok("sync.rebaseCheck", json!({"roots": [r.path]}));
    assert_eq!(check().await, json!({"mergeCommits": [], "published": []}));
    r.git(&["push", "-q", "origin", "main:dev"]);
    r.git(&["checkout", "-qb", "side"]);
    r.commit("a.txt", "side\n", "side");
    r.git(&["checkout", "-q", "main"]);
    r.commit("a.txt", "main\n", "main");
    r.try_git(&["merge", "side"]);
    r.commit("a.txt", "resolved\n", "merge");
    assert_eq!(check().await["mergeCommits"], json!([r.path]));
    r.git(&["push", "-q", "origin", "main"]);
    r.git(&["branch", "--set-upstream-to=origin/dev"]);
    assert_eq!(check().await["published"], json!([{"root": r.path, "branch": "origin/main"}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn pull_options() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    let pull = |o: Vec<&'static str>| env.rpc("sync.pull", json!({"root": r.path, "remote": "origin", "branch": "main", "options": o}));
    assert_eq!(len(&pull(vec![]).await.unwrap()["upToDate"]), 1);
    // 分叉且没有任何 pull.* 配置时也要按合并执行。
    r.commit("本地", "1", "local");
    p.incoming("b", "1\n");
    let v = pull(vec![]).await.unwrap();
    assert_eq!((v["updated"][0]["commits"].clone(), v["updated"][0]["files"].clone()), (json!(1), json!(1)), "{v}");
    p.incoming("c", "1\n");
    let v = pull(vec!["--ff-only"]).await.unwrap();
    assert_eq!((len(&v["errors"]), len(&v["updated"])), (1, 0));
    let head = r.head();
    let v = pull(vec!["--no-commit", "--no-ff"]).await.unwrap();
    assert_eq!((v["pendingCommit"].clone(), r.head()), (json!([r.path]), head.clone()));
    assert_eq!(pull(vec![]).await.unwrap()["skipped"][0]["reason"], "operationInProgress");
    r.git(&["merge", "--abort"]);
    let v = pull(vec!["--squash"]).await.unwrap();
    assert_eq!((v["pendingCommit"].clone(), r.exists("c")), (json!([r.path]), true));
    r.git(&["commit", "-qm", "squashed"]);
    // 本地改动挡住：报告文件，不自动保存。
    p.incoming("a.txt", "theirs\n");
    r.write("a.txt", "mine\n");
    let v = pull(vec![]).await.unwrap();
    assert_eq!((v["errors"][0]["reason"].clone(), v["errors"][0]["files"].clone()), (json!("localChanges"), json!(["a.txt"])));
    r.git(&["checkout", "-q", "a.txt"]);
    r.commit("a.txt", "mine\n", "conflicting");
    assert_eq!(pull(vec![]).await.unwrap()["conflicts"], json!([r.path]));
    r.git(&["merge", "--abort"]);
    assert_eq!(pull(vec!["--rebase", "--squash"]).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("sync.pull", json!({"root": r.path, "remote": "nope", "branch": "main", "options": []})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn pull_rebase_saves_changes() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let p = pair(&env, "a");
    let r = &p.mine;
    // 从非上游的分支拉取。
    p.theirs.git(&["checkout", "-qb", "其他"]);
    let to = p.theirs.commit("o", "1", "other");
    p.theirs.git(&["push", "-q", "origin", "其他"]);
    r.commit("local", "1", "local");
    r.write("a.txt", "edited\n");
    let v = env.ok("sync.pull", json!({"root": r.path, "remote": "origin", "branch": "其他", "options": ["--rebase"]})).await;
    assert_eq!(v["updated"][0]["to"], json!(to), "{v}");
    assert_eq!((r.git(&["rev-parse", "HEAD~1"]), r.read("a.txt")), (to, "edited\n".into()));
    let v = env.ok("sync.pull", json!({"root": r.path, "remote": "origin", "branch": "缺失", "options": ["--rebase"]})).await;
    assert_eq!(v["errors"][0]["reason"], "invalidRef");
}

/// 远程只配置抓取 main（single-branch 克隆等）时，选中的其他分支也要取到最新。
#[tokio::test(flavor = "multi_thread")]
async fn pull_rebase_fetches_chosen_branch() {
    let env = TestEnv::new().await;
    let p = pair(&env, "a");
    let r = &p.mine;
    p.theirs.git(&["checkout", "-qb", "topic"]);
    p.theirs.commit("o", "1", "old");
    p.theirs.git(&["push", "-q", "origin", "topic"]);
    r.git(&["fetch", "-q", "origin", "refs/heads/topic:refs/remotes/origin/topic"]);
    r.git(&["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    r.git(&["merge", "-q", "origin/topic"]);
    r.commit("local", "1", "local");
    let args = json!({"root": r.path, "remote": "origin", "branch": "topic", "options": ["--rebase"]});
    let to = p.theirs.commit("o", "2", "new");
    p.theirs.git(&["push", "-q", "origin", "topic"]);
    let v = env.ok("sync.pull", args.clone()).await;
    assert_eq!((&v["updated"][0]["to"], r.git(&["rev-parse", "HEAD~1"])), (&json!(to), to), "{v}");
    // 本地从未有过跟踪引用；远程改写过历史也能更新。
    r.git(&["update-ref", "-d", "refs/remotes/origin/topic"]);
    let v = env.ok("sync.pull", args.clone()).await;
    assert_eq!(v["upToDate"], json!([r.path]), "{v}");
    p.theirs.git(&["commit", "-q", "--amend", "-m", "amended"]);
    p.theirs.git(&["push", "-qf", "origin", "topic"]);
    let v = env.ok("sync.pull", args).await;
    assert_eq!((len(&v["errors"]), r.git(&["rev-parse", "origin/topic"])), (0, p.theirs.head()), "{v}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_restores_local_changes() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let p = pair(&env, "a");
    let r = &p.mine;
    r.commit("local", "1", "local");
    let head = r.head();
    p.incoming("a.txt", "theirs\n");
    r.write("a.txt", "edited\n");
    let mark = env.root_dir().join("mark");
    hook(&r.path.join(".git/hooks"), "pre-merge-commit", &format!("touch '{}'; sleep 20", mark.display()));
    let proj = env.open(&[r]);
    let eng = env.eng.clone();
    let m = mark.clone();
    tokio::spawn(async move {
        while !m.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        eng.cancel_task("up");
    });
    let e = env.rpc("sync.update", json!({"project": proj.id, "method": "merge", "taskId": "up"})).await.unwrap_err();
    assert_eq!(e.code, "canceled");
    assert_eq!((r.head(), r.read("a.txt"), r.git(&["stash", "list"])), (head, "edited\n".into(), "".into()));
    assert!(!r.path.join(".git/MERGE_HEAD").exists());
}

/// 极简 HTTP 服务：总是要求认证，用于验证失败后只重试一次。
#[tokio::test(flavor = "multi_thread")]
async fn auth_failure_retries_once() {
    use std::io::{Read, Write};
    let env = TestEnv::new().await;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in listener.incoming() {
            let Ok(mut s) = s else { break };
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            });
        }
    });
    let r = env.repo("r");
    r.commit("f", "1", "one");
    r.git(&["remote", "add", "origin", &format!("http://127.0.0.1:{port}/x.git")]);
    let args = json!({"roots": [r.path]});
    // 静默模式从不询问。
    let v = env.ok("sync.fetch", with(args.clone(), json!({"silent": true}))).await;
    assert_eq!((len(&v["errors"]), env.events_named("interaction").len()), (1, 0));
    env.auto_respond(|_| json!({"username": "u", "password": "wrong"}));
    let v = env.ok("sync.fetch", args.clone()).await;
    assert_eq!(v["errors"][0]["reason"], "authFailed", "{v}");
    assert_eq!(env.events_named("interaction").len(), 2);
}

/// 只接受 u:good 的 HTTP 服务，内容是没有任何引用的仓库；返回地址与收到的 Authorization 数。
fn auth_server() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut s in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                let n = s.read(&mut buf).unwrap_or(0);
                // u:good
                let ok = String::from_utf8_lossy(&buf[..n]).contains("Basic dTpnb29k");
                let head = if ok { "200 OK\r\nContent-Type: text/plain" } else { "401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"" };
                let _ = s.write_all(format!("HTTP/1.1 {head}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

fn asked(env: &TestEnv) -> Vec<Value> {
    env.events_named("interaction").iter().map(|e| e["payload"].clone()).collect()
}

/// 密码错误后再问一次并说明原因；成功后按选择记住，后台检查也能使用。
#[tokio::test(flavor = "multi_thread")]
async fn http_login_is_remembered() {
    let env = TestEnv::new().await;
    let url = auth_server();
    let r = env.repo("r");
    r.git(&["remote", "add", "origin", &format!("{url}/x.git")]);
    let args = json!({"roots": [r.path]});
    env.auto_respond(|e| json!({"username": "u", "password": if e["payload"]["failed"] == true { "good" } else { "bad" }, "remember": true}));
    let v = env.ok("sync.fetch", args.clone()).await;
    assert_eq!(len(&v["errors"]), 0, "{v}");
    let a = asked(&env);
    assert_eq!(a.len(), 2);
    assert_eq!((&a[0]["failed"], &a[1]["failed"], &a[1]["lastUsername"], &a[1]["helper"]), (&json!(false), &json!(true), &json!("u"), &json!(null)));
    for silent in [false, true] {
        let v = env.ok("sync.fetch", with(args.clone(), json!({"silent": silent}))).await;
        assert_eq!((len(&v["errors"]), asked(&env).len()), (0, 2), "{v}");
    }
}

/// 同一次获取的多个远程一次只问一个；取消一个，其余也不再询问。
#[tokio::test(flavor = "multi_thread")]
async fn cancel_login_stops_all_remotes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    for n in ["a", "b", "c"] {
        r.git(&["remote", "add", n, &format!("{}/x.git", auth_server())]);
    }
    env.auto_respond(|_| Value::Null);
    let v = env.ok("sync.fetch", json!({"roots": [r.path], "taskId": "t"})).await;
    assert_eq!(asked(&env).len(), 1);
    assert_eq!(len(&v["errors"]), 3);
    assert!(v["errors"].as_array().unwrap().iter().all(|e| e["reason"] == "canceled"), "{v}");
}

/// 任务取消后命令与对话框一起结束。
#[tokio::test(flavor = "multi_thread")]
async fn cancel_task_closes_login() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.git(&["remote", "add", "origin", &format!("{}/x.git", auth_server())]);
    let run = env.rpc("sync.fetch", json!({"roots": [r.path], "taskId": "t"}));
    let cancel = async {
        while asked(&env).is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        env.ok("app.cancelTask", json!({"taskId": "t"})).await;
    };
    let (v, _) = tokio::join!(run, cancel);
    assert_eq!(v.unwrap_err().code, "canceled");
    for _ in 0..200 {
        if !env.events_named("interaction.closed").is_empty() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("dialog was not closed");
}

/// 设置为不使用凭据助手，但 git 已配置：选择改用后命令自动重跑，以后不再询问。
#[tokio::test(flavor = "multi_thread")]
async fn switch_to_credential_helper() {
    let env = TestEnv::new().await;
    env.eng.settings.patch(json!({"git": {"useCredentialHelper": false}})).unwrap();
    let r = env.repo("r");
    r.git(&["remote", "add", "origin", &format!("{}/x.git", auth_server())]);
    r.git(&["config", "credential.helper", "!f() { test \"$1\" = get && printf 'username=u\\npassword=good\\n'; }; f"]);
    env.auto_respond(|_| json!({"useHelper": true}));
    for _ in 0..2 {
        let v = env.ok("sync.fetch", json!({"roots": [r.path]})).await;
        assert_eq!(len(&v["errors"]), 0, "{v}");
    }
    let a = asked(&env);
    assert_eq!((a.len(), &a[0]["helper"]), (1, &json!("available")));
    assert!(env.eng.settings.get().git.use_credential_helper);
}

/// 以脚本代替 ssh：确认主机，再要求口令，口令不对时重复询问。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn ssh_prompts() {
    let env = TestEnv::new().await;
    let p = pair(&env, "o");
    hook(
        &env.root_dir(),
        "ssh",
        r#"a=$("$SSH_ASKPASS" "The authenticity of host 'h (1.2.3.4)' can't be established.
Are you sure you want to continue connecting (yes/no/[fingerprint])? ") || exit 255
[ "$a" = yes ] || { echo "Host key verification failed." >&2; exit 255; }
for i in 1 2 3; do
  a=$("$SSH_ASKPASS" "Enter passphrase for key '/k/id rsa': ")
  [ "$a" = good ] && { for c; do :; done; eval "$c"; exit; }
done
echo "git@h: Permission denied (publickey)." >&2
exit 255"#,
    );
    let r = &p.mine;
    r.git(&["config", "core.sshCommand", &format!("'{}/ssh'", env.root_dir().display())]);
    r.git(&["remote", "set-url", "origin", &format!("ssh://git@h{}", p.bare.display())]);
    p.incoming("a.txt", "b\n");
    let args = json!({"roots": [r.path]});
    let kinds = |env: &TestEnv| env.events_named("interaction").iter().map(|e| e["kind"].as_str().unwrap().to_string()).collect::<Vec<_>>();

    env.auto_respond(|e| match e["kind"].as_str().unwrap() {
        "hostKey" => json!({"accept": true}),
        _ => json!({"value": if e["payload"]["failed"] == true { "good" } else { "bad" }, "remember": true}),
    });
    let v = env.ok("sync.fetch", args.clone()).await;
    assert_eq!((len(&v["errors"]), v["updatedRefs"].as_u64()), (0, Some(1)), "{v}");
    assert_eq!(kinds(&env), ["hostKey", "passphrase", "passphrase"]);
    // 口令已记住；主机确认只在同一批次内记住，因为真正的 ssh 会写入 known_hosts。
    env.ok("sync.fetch", args).await;
    assert_eq!(kinds(&env)[3..], ["hostKey"]);
}
