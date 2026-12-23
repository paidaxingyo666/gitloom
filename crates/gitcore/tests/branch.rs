//! branch / tag / remote / worktree / submodule 命令。
mod common;
use common::{TestEnv, TestRepo};
use gitcore::GitCmd;
use serde_json::{json, Value};
use std::path::Path;

const ODD: &str = "目录 a/带 空格 \"引号\" '单' [x]*.txt";
/// Windows 文件名不允许双引号与星号。
fn odd() -> &'static str {
    if cfg!(windows) { "目录 a/带 空格 '单' [x].txt" } else { ODD }
}

fn len(v: &Value) -> usize {
    v.as_array().unwrap().len()
}
fn branches(r: &TestRepo) -> String {
    r.git(&["for-each-ref", "--format=%(refname:short)", "refs/heads"])
}

/// main 与 feature 在同一文件上不同；当前在 main。
fn diverged(env: &TestEnv, name: &str) -> TestRepo {
    let r = env.repo(name);
    r.write("other", "o\n");
    r.commit(odd(), "base\n", "base");
    r.git(&["checkout", "-qb", "feature"]);
    r.commit(odd(), "feature\n", "on feature");
    r.git(&["checkout", "-q", "main"]);
    r
}

async fn stash_policy(env: &TestEnv) {
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "stash"}})).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn checkout_normal_reports_conflicts_without_changes() {
    let env = TestEnv::new().await;
    let (a, b, c) = (env.repo("a"), diverged(&env, "b"), diverged(&env, "c"));
    a.commit("x", "1", "one");
    a.git(&["branch", "feature"]);
    b.write(odd(), "local\n");
    c.write(odd(), "local c\n");
    env.open(&[&a, &b, &c]);
    let r = env.ok("branch.checkout", json!({"roots": [a.path, b.path, c.path], "ref": "feature", "mode": "normal"})).await;
    assert_eq!(r["succeeded"], json!([a.path]));
    // b 由 git 报告，c 由预测得出。
    assert_eq!(r["localChanges"], json!([{"root": b.path, "files": [odd()]}, {"root": c.path, "files": [odd()]}]));
    assert_eq!(len(&r["errors"]), 0);
    assert_eq!(r["previous"][0]["branch"], "main");
    assert_eq!((b.git(&["branch", "--show-current"]), b.read(odd())), ("main".into(), "local\n".into()));
    assert!(!env.events_named("repo.changed").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn checkout_smart_keeps_changes() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    // a 的改动能干净恢复，b 的会冲突。
    a.write("other", "local\n");
    a.git(&["checkout", "-q", "feature"]);
    a.git(&["add", "-A"]);
    a.git(&["commit", "-qm", "other on feature"]);
    a.git(&["checkout", "-q", "main"]);
    a.write("other", "local\n");
    b.write(odd(), "local\n");
    let r = env.ok("branch.checkout", json!({"roots": [a.path, b.path], "ref": "feature", "mode": "smart"})).await;
    assert_eq!(r["succeeded"], json!([a.path, b.path]));
    assert_eq!(a.read("other"), "local\n");
    let id = &r["restoreConflicts"][0]["hash"];
    assert!(id.as_str().is_some_and(|s| !s.is_empty()), "{r}");
    assert_eq!(r["restoreConflicts"], json!([{"root": b.path, "files": [odd()], "savedAs": "stash", "hash": id}]));
    // 冲突时贮藏保留。
    assert_eq!(b.git(&["stash", "list"]).lines().count(), 1);
    assert_eq!(a.git(&["stash", "list"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn checkout_smart_with_shelf() {
    let env = TestEnv::new().await;
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "shelve"}})).unwrap();
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    // a 只有新增的暂存文件，与目标分支上的同名文件无关；b 会在恢复时冲突。
    a.write("新 文件", "n\n");
    a.write("other", "local\n");
    a.git(&["add", "-A"]);
    b.write(odd(), "local\n");
    env.open(&[&a, &b]);
    let r = env.ok("branch.checkout", json!({"roots": [a.path, b.path], "ref": "feature", "mode": "smart"})).await;
    assert_eq!(len(&r["succeeded"]), 2, "{r}");
    assert_eq!((a.read("新 文件"), a.read("other")), ("n\n".into(), "local\n".into()));
    let id = &r["restoreConflicts"][0]["shelfId"];
    assert!(id.as_str().is_some_and(|s| !s.is_empty()), "{r}");
    assert_eq!(r["restoreConflicts"], json!([{"root": b.path, "files": [odd()], "savedAs": "shelf", "shelfId": id}]));
    assert_eq!(b.git(&["stash", "list"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn checkout_force_drops_only_conflicting() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    r.write(odd(), "local\n");
    r.write("other", "keep\n");
    r.write("untracked", "u\n");
    let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "refs/heads/feature", "mode": "force"})).await;
    assert_eq!(v["succeeded"], json!([r.path]));
    assert_eq!((r.read(odd()), r.read("other"), r.read("untracked")), ("feature\n".into(), "keep\n".into(), "u\n".into()));
    assert_eq!(r.git(&["branch", "--show-current"]), "feature");
}

#[tokio::test(flavor = "multi_thread")]
async fn untracked_files_block_every_mode() {
    let env = TestEnv::new().await;
    stash_policy(&env).await;
    let r = diverged(&env, "a");
    r.git(&["checkout", "-q", "feature"]);
    r.commit("新 文件", "f\n", "add");
    r.git(&["checkout", "-q", "main"]);
    r.write("新 文件", "mine\n");
    r.write(odd(), "local\n");
    r.git(&["add", odd().split('/').next().unwrap()]);
    for mode in ["smart", "force"] {
        let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "feature", "mode": mode})).await;
        assert_eq!(v["untracked"], json!([{"root": r.path, "files": ["新 文件"]}]), "{mode}");
        assert_eq!((r.read("新 文件"), r.read(odd())), ("mine\n".into(), "local\n".into()));
    }
    assert_eq!(r.git(&["stash", "list"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn checkout_other_outcomes() {
    let env = TestEnv::new().await;
    let (a, b) = (diverged(&env, "a"), env.repo("空 仓库"));
    let v = env.ok("branch.checkout", json!({"roots": [b.path, a.path], "ref": "feature", "mode": "normal"})).await;
    assert_eq!((v["skipped"].clone(), v["succeeded"].clone()), (json!([b.path]), json!([a.path])));
    // 标签与 detach 都进入游离状态。
    a.git(&["tag", "v1"]);
    env.ok("branch.checkout", json!({"roots": [a.path], "ref": "refs/tags/v1", "mode": "normal"})).await;
    assert_eq!(a.git(&["branch", "--show-current"]), "");
    env.ok("branch.checkout", json!({"roots": [a.path], "ref": "main", "detach": true, "mode": "normal"})).await;
    assert_eq!(a.git(&["branch", "--show-current"]), "");
    let e = env.rpc("branch.checkout", json!({"roots": [a.path], "ref": "--orphan", "mode": "normal"})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
    // 未合并文件。
    a.git(&["checkout", "-q", "main"]);
    a.commit(odd(), "main\n", "main change");
    a.try_git(&["merge", "feature"]);
    let v = env.ok("branch.checkout", json!({"roots": [a.path], "ref": "feature", "mode": "smart"})).await;
    assert_eq!(v["unmerged"], json!([a.path]));
}

#[tokio::test(flavor = "multi_thread")]
async fn create_and_rollback() {
    let env = TestEnv::new().await;
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    b.git(&["branch", "topic/x", "feature"]);
    let theirs = b.git(&["rev-parse", "topic/x"]);
    let v = env.ok("branch.create", json!({"roots": [a.path, b.path], "name": "topic/x", "checkout": true, "mode": "normal"})).await;
    assert_eq!(v["succeeded"], json!([a.path]));
    assert_eq!(v["errors"][0]["reason"], "alreadyExists");
    // 误把失败仓库也传进来时，不得删掉它原有的同名分支。
    a.write("other", "edited\n");
    let v = env.ok("branch.rollbackCheckout", json!({"previous": v["previous"], "deleteBranch": "topic/x"})).await;
    assert_eq!((v["succeeded"].clone(), v["skipped"].clone()), (json!([a.path]), json!([b.path])));
    assert_eq!((branches(&a), a.git(&["branch", "--show-current"]), a.read("other")), ("feature\nmain".into(), "main".into(), "edited\n".into()));
    assert_eq!(b.git(&["rev-parse", "topic/x"]), theirs);

    // 覆盖已有分支后回滚，恢复原位置。
    let v = env.ok("branch.create", json!({"roots": [b.path], "name": "topic/x", "start": "main", "checkout": false, "overwrite": true, "mode": "normal"})).await;
    assert_eq!(b.git(&["rev-parse", "topic/x"]), b.head());
    env.ok("branch.rollbackCheckout", json!({"previous": v["previous"], "deleteBranch": "topic/x"})).await;
    assert_eq!(b.git(&["rev-parse", "topic/x"]), theirs);
}

#[tokio::test(flavor = "multi_thread")]
async fn create_variants() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    let bare = env.bare("r.git");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    r.git(&["push", "-q", "origin", "feature", "main"]);
    let up = |b: &str| r.try_git(&["rev-parse", "--abbrev-ref", &format!("{b}@{{u}}")]);
    let mk = |v: Value| {
        let mut o = json!({"roots": [r.path], "checkout": false, "mode": "normal"});
        o.as_object_mut().unwrap().extend(v.as_object().unwrap().clone());
        o
    };
    env.ok("branch.create", mk(json!({"name": "t1", "start": "origin/feature"}))).await;
    assert_eq!(up("t1").1.trim(), "origin/feature");
    env.ok("branch.create", mk(json!({"name": "t2", "start": "origin/feature", "track": false}))).await;
    assert!(!up("t2").0);
    env.ok("branch.create", mk(json!({"name": "t3", "track": "origin/main", "checkout": true}))).await;
    assert_eq!((up("t3").1.trim(), r.git(&["branch", "--show-current"]).as_str()), ("origin/main", "t3"));
    // 重置当前分支且不勾选检出。
    let v = env.ok("branch.create", mk(json!({"name": "t3", "start": "feature", "overwrite": true}))).await;
    assert_eq!((len(&v["succeeded"]), r.head()), (1, r.git(&["rev-parse", "feature"])));
    let v = env.ok("branch.create", mk(json!({"name": "t4", "track": "origin/nope"}))).await;
    assert_eq!(v["errors"][0]["reason"], "invalidRef");
    assert!(!branches(&r).contains("t4"));
    for bad in ["a b", "-x", "HEAD", "a..b", ""] {
        assert_eq!(env.rpc("branch.create", mk(json!({"name": bad}))).await.unwrap_err().code, "invalidArgs");
    }
    // 空仓库可以检出新分支，回滚后回到原来的未出生分支。
    let e = env.repo("empty");
    let v = env.ok("branch.create", json!({"roots": [e.path], "name": "dev", "checkout": true, "mode": "normal"})).await;
    assert_eq!((len(&v["succeeded"]), e.git(&["symbolic-ref", "HEAD"])), (1, "refs/heads/dev".into()));
    env.ok("branch.rollbackCheckout", json!({"previous": v["previous"], "deleteBranch": "dev"})).await;
    assert_eq!(e.git(&["symbolic-ref", "HEAD"]), "refs/heads/main");
}

#[tokio::test(flavor = "multi_thread")]
async fn rename() {
    let env = TestEnv::new().await;
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    b.git(&["branch", "taken"]);
    a.git(&["branch", "--set-upstream-to=main", "feature"]);
    let v = env.ok("branch.rename", json!({"roots": [a.path, b.path], "oldName": "feature", "newName": "taken", "unsetUpstream": true})).await;
    assert_eq!((v["succeeded"].clone(), v["errors"][0]["reason"].clone()), (json!([a.path]), json!("alreadyExists")));
    assert!(!a.try_git(&["rev-parse", "taken@{u}"]).0);
    // 只改大小写。
    let v = env.ok("branch.rename", json!({"roots": [a.path], "oldName": "taken", "newName": "Taken"})).await;
    assert_eq!(len(&v["succeeded"]), 1, "{v}");
    assert_eq!(branches(&a), "Taken\nmain");
    let v = env.ok("branch.rename", json!({"roots": [a.path], "oldName": "gone", "newName": "x"})).await;
    assert_eq!(len(&v["skipped"]), 1);
    // 空仓库改名。
    let e = env.repo("empty");
    env.ok("branch.rename", json!({"roots": [e.path], "oldName": "main", "newName": "开发"})).await;
    assert_eq!(e.git(&["symbolic-ref", "HEAD"]), "refs/heads/开发");
}

#[tokio::test(flavor = "multi_thread")]
async fn delete_and_restore() {
    let env = TestEnv::new().await;
    let (a, b) = (diverged(&env, "a"), diverged(&env, "b"));
    let bare = env.bare("r.git");
    b.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    b.git(&["push", "-qu", "origin", "feature"]);
    let tip = a.git(&["rev-parse", "feature"]);
    // b 与上游一致算已合并，a 未合并：整体拒绝，b 也不删除。
    let e = env.rpc("branch.delete", json!({"roots": [b.path, a.path], "name": "feature", "force": false})).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.unwrap()), ("notFullyMerged", json!({"root": a.path, "branch": "feature", "base": "main", "commits": 1})));
    assert!(branches(&b).contains("feature"));
    let v = env.ok("branch.delete", json!({"roots": [a.path, b.path], "name": "feature", "force": true})).await;
    assert_eq!(v["deleted"][0], json!({"root": a.path, "hash": tip, "merged": false, "base": "main"}));
    assert_eq!((v["deleted"][1]["merged"].clone(), v["deleted"][1]["upstream"].clone()), (json!(true), json!("origin/feature")));
    assert_eq!(branches(&a), "main");
    // 上游引用已被删除时仍能恢复跟踪关系。
    b.git(&["update-ref", "-d", "refs/remotes/origin/feature"]);
    let items: Vec<Value> = v["deleted"].as_array().unwrap().iter().map(|d| {
        let mut d = d.clone();
        d["name"] = json!("feature");
        d
    }).collect();
    env.ok("branch.restore", json!({"items": items})).await;
    assert_eq!(a.git(&["rev-parse", "feature"]), tip);
    assert_eq!(b.git(&["config", "branch.feature.merge"]), "refs/heads/feature");
    let e = env.rpc("branch.restore", json!({"items": [{"root": a.path, "name": "feature", "hash": tip}]})).await.unwrap_err();
    assert_eq!(e.details.unwrap()["errors"][0]["root"], json!(a.path));

    let v = env.ok("branch.delete", json!({"roots": [a.path], "name": "main", "force": false})).await;
    assert_eq!(v["errors"][0]["reason"], "checkedOut");
    let v = env.ok("branch.delete", json!({"roots": [a.path], "name": "nope", "force": true})).await;
    assert_eq!(v["errors"][0]["reason"], "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn upstream_validate_compare() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    let bare = env.bare("r.git");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    r.git(&["push", "-q", "origin", "main"]);
    env.ok("branch.setUpstream", json!({"root": r.path, "branch": "feature", "upstream": "origin/main"})).await;
    assert_eq!(r.git(&["rev-parse", "--abbrev-ref", "feature@{u}"]), "origin/main");
    for _ in 0..2 {
        env.ok("branch.setUpstream", json!({"root": r.path, "branch": "feature", "upstream": null})).await;
    }
    assert!(env.rpc("branch.setUpstream", json!({"root": r.path, "branch": "feature", "upstream": "origin/x"})).await.is_err());

    r.git(&["branch", "dir/one"]);
    let val = |n: &'static str| env.ok("branch.validateName", json!({"roots": [r.path], "name": n}));
    assert_eq!(val("ok/名称").await, json!({"valid": true, "existsLocal": [], "existsRemote": [], "prefixConflict": null}));
    assert_eq!(val("feature").await["existsLocal"], json!([r.path]));
    assert_eq!(val("origin/main").await["existsRemote"], json!([r.path]));
    assert_eq!(val("dir").await["prefixConflict"], "dir/one");
    assert_eq!(val("feature/sub").await["prefixConflict"], "feature");
    for bad in ["", "-a", "HEAD", "a..b", "a b", "x.lock", "@{u}"] {
        assert_eq!(val(bad).await["valid"], false, "{bad}");
    }

    r.commit("only main", "1\n2\n", "m2");
    r.git(&["mv", "other", "改名"]);
    r.git(&["commit", "-qm", "rename"]);
    let v = env.ok("branch.compare", json!({"root": r.path, "a": "feature", "b": "main"})).await;
    assert_eq!((v["onlyInA"].clone(), v["onlyInB"].clone()), (json!(1), json!(2)));
    let files = v["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    assert!(files.iter().any(|f| f["path"] == odd() && f["status"] == "modified"));
    assert!(files.iter().any(|f| f["path"] == "改名" && f["oldPath"] == "other"));
    assert_eq!(env.rpc("branch.compare", json!({"root": r.path, "a": "nope", "b": "main"})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn delete_remote_branch() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    let bare = env.bare("r.git");
    // 远程名含斜杠时按最长匹配。
    r.git(&["remote", "add", "up/stream", bare.to_str().unwrap()]);
    r.git(&["push", "-qu", "up/stream", "feature", "main", "feature:f2", "feature:f3"]);
    r.git(&["branch", "--track", "local-f2", "up/stream/f2"]);
    let v = env.ok("branch.deleteRemote", json!({"roots": [r.path], "remoteBranch": "up/stream/f2", "deleteTracking": ["local-f2"]})).await;
    assert_eq!((len(&v["errors"]), v["deletedLocal"][0]["name"].clone()), (0, json!("local-f2")), "{v}");
    assert_eq!(branches(&r), "feature\nmain");
    // 他人已删除：清理本地残留引用并视为成功。
    std::process::Command::new("git").current_dir(&bare).args(["branch", "-D", "f3"]).output().unwrap();
    let v = env.ok("branch.deleteRemote", json!({"roots": [r.path], "remoteBranch": "up/stream/f3"})).await;
    assert_eq!(len(&v["errors"]), 0, "{v}");
    assert!(!r.try_git(&["rev-parse", "--verify", "refs/remotes/up/stream/f3"]).0);
    let v = env.ok("branch.deleteRemote", json!({"roots": [r.path], "remoteBranch": "up/stream/main"})).await;
    assert_eq!(v["errors"][0]["reason"], "protectedBranch");
    let v = env.ok("branch.deleteRemote", json!({"roots": [r.path], "remoteBranch": "nope/x"})).await;
    assert_eq!(v["errors"][0]["reason"], "notFound");
}

/// 前端把各仓库的跟踪分支名合并成一份列表；只删除确实跟踪该远程分支的那些。
#[tokio::test(flavor = "multi_thread")]
async fn delete_remote_keeps_unrelated_local_branch() {
    let env = TestEnv::new().await;
    let (a, b, c) = (diverged(&env, "a"), diverged(&env, "b"), diverged(&env, "c"));
    for (r, name) in [(&a, "a.git"), (&b, "b.git"), (&c, "c.git")] {
        let bare = env.bare(name);
        r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
        r.git(&["push", "-q", "origin", "main:topic", "main:other"]);
        r.git(&["branch", "-q", "--no-track", "topic", "feature"]);
    }
    a.git(&["branch", "-q", "--set-upstream-to=origin/topic", "topic"]);
    // b 没有上游，c 跟踪的是另一个远程分支。
    c.git(&["branch", "-q", "--set-upstream-to=origin/other", "topic"]);
    let v = env.ok("branch.deleteRemote", json!({"roots": [a.path, b.path, c.path], "remoteBranch": "origin/topic", "deleteTracking": ["topic"]})).await;
    assert_eq!((len(&v["errors"]), len(&v["deletedLocal"])), (0, 1), "{v}");
    assert_eq!(v["deletedLocal"][0]["root"], json!(a.path));
    assert_eq!(branches(&a), "feature\nmain");
    assert_eq!((branches(&b), branches(&c)), ("feature\nmain\ntopic".into(), "feature\nmain\ntopic".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn tags() {
    let env = TestEnv::new().await;
    let (r, other) = (diverged(&env, "a"), env.repo("b"));
    let bare = env.bare("r.git");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    env.ok("tag.create", json!({"root": r.path, "name": "light"})).await;
    assert_eq!(r.git(&["cat-file", "-t", "light"]), "commit");
    env.ok("tag.create", json!({"root": r.path, "name": "发布/1.0", "target": "feature", "message": "# 标题\n\n\"正文\""})).await;
    assert_eq!(r.git(&["tag", "-l", "--format=%(contents)", "发布/1.0"]).trim_end(), "# 标题\n\n\"正文\"");
    assert_eq!(r.git(&["rev-parse", "发布/1.0^{commit}"]), r.git(&["rev-parse", "feature"]));
    assert_eq!(env.rpc("tag.create", json!({"root": r.path, "name": "light"})).await.unwrap_err().code, "alreadyExists");
    env.ok("tag.create", json!({"root": r.path, "name": "light", "target": "feature", "force": true})).await;
    assert_eq!(env.rpc("tag.create", json!({"root": r.path, "name": "a b"})).await.unwrap_err().code, "invalidArgs");
    assert!(env.rpc("tag.create", json!({"root": other.path, "name": "x"})).await.is_err());

    env.ok("tag.push", json!({"root": r.path, "remote": "origin", "name": "发布/1.0"})).await;
    // 远程已有不同的同名标签。
    env.ok("tag.push", json!({"root": r.path, "remote": "origin", "name": "light"})).await;
    r.git(&["tag", "-f", "light", "main"]);
    let e = env.rpc("tag.push", json!({"root": r.path, "remote": "origin", "name": "light"})).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.unwrap()["reason"].clone()), ("rejected", json!("already exists")));
    // 远程标签已指向别处：按已知哈希删除必须被拒绝。
    let moved = json!({"root": r.path, "remote": "origin", "name": "light", "delete": true, "expected": r.git(&["rev-parse", "light"]).trim()});
    assert_eq!(env.rpc("tag.push", moved).await.unwrap_err().code, "rejected");
    env.ok("tag.push", json!({"root": r.path, "remote": "origin", "name": "light", "delete": true})).await;
    assert_eq!(env.rpc("tag.push", json!({"root": r.path, "remote": "origin", "name": "light", "delete": true})).await.unwrap_err().code, "tagNotOnRemote");
    assert_eq!(env.rpc("tag.push", json!({"root": r.path, "remote": "file:///x", "name": "light"})).await.unwrap_err().code, "notFound");
    assert!(r.git(&["ls-remote", "--tags", "origin"]).contains("发布/1.0"));

    // 删除后用返回的哈希恢复，附注标签的消息不丢。
    let v = env.ok("tag.delete", json!({"roots": [r.path, other.path], "name": "发布/1.0"})).await;
    assert_eq!((len(&v["deleted"]), len(&v["errors"])), (1, 0));
    env.ok("tag.create", json!({"root": r.path, "name": "发布/1.0", "target": v["deleted"][0]["hash"]})).await;
    assert_eq!(r.git(&["cat-file", "-t", "refs/tags/发布/1.0"]), "tag");
    let v = env.ok("tag.delete", json!({"roots": [r.path], "name": "nope"})).await;
    assert_eq!(v["errors"][0]["reason"], "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn remotes() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    let bare = env.bare("远程 r.git");
    let url = bare.to_str().unwrap();
    env.ok("remote.add", json!({"root": r.path, "name": "origin", "url": url})).await;
    assert_eq!(env.rpc("remote.add", json!({"root": r.path, "name": "origin", "url": url})).await.unwrap_err().code, "alreadyExists");
    assert_eq!(env.rpc("remote.add", json!({"root": r.path, "name": "a b", "url": url})).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("remote.add", json!({"root": r.path, "name": "x", "url": "--upload-pack=x"})).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.ok("remote.check", json!({"root": r.path, "url": url})).await, json!({"ok": true}));
    assert_eq!(env.ok("remote.check", json!({"root": r.path, "url": env.root_dir().join("none")})).await["ok"], false);
    r.git(&["push", "-qu", "origin", "main"]);
    let edit = |old: &str, new: &str, url: &str| env.rpc("remote.edit", json!({"root": r.path, "oldName": old, "name": new, "url": url}));
    // 只改大小写：配置、跟踪引用、上游都要一致。
    edit("origin", "Origin", url).await.unwrap();
    assert_eq!(r.git(&["for-each-ref", "--format=%(refname)", "refs/remotes"]), "refs/remotes/Origin/main");
    assert_eq!(r.git(&["config", "branch.main.remote"]), "Origin");
    edit("Origin", "up", "https://example.com/x.git").await.unwrap();
    assert_eq!(r.git(&["config", "remote.up.url"]), "https://example.com/x.git");
    r.git(&["remote", "add", "second", url]);
    assert_eq!(edit("up", "second", url).await.unwrap_err().code, "alreadyExists");
    assert_eq!(edit("none", "z", url).await.unwrap_err().code, "notFound");
    env.ok("remote.remove", json!({"root": r.path, "name": "up"})).await;
    assert_eq!(r.git(&["remote"]), "second");
    assert_eq!(env.rpc("remote.remove", json!({"root": r.path, "name": "up"})).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn worktrees() {
    let env = TestEnv::new().await;
    let r = diverged(&env, "a");
    let bare = env.bare("r.git");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    r.git(&["push", "-q", "origin", "feature:远程"]);
    let w = env.root_dir().join("工作树 1");
    let add = |p: &Path, re: &str, nb: Option<&str>| env.rpc("worktree.add", json!({"root": r.path, "path": p, "ref": re, "newBranch": nb}));
    add(&w, "feature", None).await.unwrap();
    // 分支已被占用。
    assert_eq!(add(&env.root_dir().join("w2"), "feature", None).await.unwrap_err().code, "checkedOut");
    let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "feature", "mode": "normal"})).await;
    assert_eq!(v["errors"][0]["reason"], "checkedOut");
    assert_eq!(add(&w, "main", Some("n")).await.unwrap_err().code, "alreadyExists");
    // 远程分支自动建立同名本地分支并跟踪。
    let w3 = env.root_dir().join("w3");
    add(&w3, "origin/远程", None).await.unwrap();
    assert_eq!(r.git(&["config", "branch.远程.merge"]), "refs/heads/远程");
    // 失败时不残留新分支。
    assert!(add(&env.root_dir().join("w4"), "nope", Some("left")).await.is_err());
    assert!(!branches(&r).contains("left"));
    assert_eq!(env.rpc("worktree.add", json!({"root": r.path, "path": "rel", "ref": "main"})).await.unwrap_err().code, "invalidArgs");

    let rm = |p: &Path, f: bool| env.rpc("worktree.remove", json!({"root": r.path, "path": p, "force": f}));
    std::fs::write(w.join("新"), "x").unwrap();
    assert_eq!(rm(&w, false).await.unwrap_err().code, "worktreeDirty");
    for _ in 0..2 {
        env.ok("worktree.lock", json!({"root": r.path, "path": w, "lock": true})).await;
    }
    assert_eq!(rm(&w, true).await.unwrap_err().code, "worktreeLocked");
    env.ok("worktree.lock", json!({"root": r.path, "path": w, "lock": false})).await;
    rm(&w, true).await.unwrap();
    assert!(!w.exists());
    assert_eq!(rm(&r.path, true).await.unwrap_err().code, "invalidArgs");
    std::fs::remove_dir_all(&w3).unwrap();
    env.ok("worktree.prune", json!({"root": r.path})).await;
    assert_eq!(r.git(&["worktree", "list", "--porcelain"]).matches("worktree ").count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn submodules() {
    let env = TestEnv::new().await;
    let (lib, main) = (env.repo("lib"), env.repo("main"));
    lib.commit("f", "1", "one");
    main.commit("m", "1", "one");
    main.git(&["submodule", "add", "-q", lib.path.to_str().unwrap(), "子 模块"]);
    main.git(&["commit", "-qm", "add sub"]);
    let clone = env.root_dir().join("clone");
    GitCmd::new(&env.eng, env.root_dir(), "clone").args(["-q", main.path.to_str().unwrap(), clone.to_str().unwrap()]).run_ok().await.unwrap();
    assert!(!clone.join("子 模块/f").exists());
    env.ok("submodule.update", json!({"root": clone, "init": true, "recursive": true})).await;
    assert!(clone.join("子 模块/f").exists());
    std::fs::remove_dir_all(&lib.path).unwrap();
    std::fs::remove_dir_all(clone.join(".git/modules")).unwrap();
    std::fs::remove_dir_all(clone.join("子 模块")).unwrap();
    assert!(env.rpc("submodule.update", json!({"root": clone, "init": true, "recursive": false})).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_command() {
    let env = TestEnv::new().await;
    assert_eq!(env.rpc("branch.nope", json!({})).await.unwrap_err().code, "unknownCommand");
}
