//! 不丢数据：覆盖未跟踪文件、操作期间仓库被别处改动、本应用的记录文件损坏或删不掉。
mod common;
use common::{TestEnv, TestRepo};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

fn stash_policy(env: &TestEnv) {
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "stash"}})).unwrap();
}
fn files(e: &gitcore::RpcError) -> Value {
    e.details.as_ref().unwrap()["files"].clone()
}
/// 已跟踪文件 `path` 换成同名目录，里面放一个未跟踪文件。
fn replace_with_dir(r: &TestRepo, path: &str) -> String {
    std::fs::remove_file(r.path.join(path)).unwrap();
    let inner = format!("{path}/重要 u.txt");
    r.write(&inner, "PRECIOUS");
    inner
}
/// 用包装脚本代替 git；`body` 中 `$*` 为参数。
#[cfg(unix)]
fn wrap_git(env: &TestEnv, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let p = env.root_dir().join("git-wrapped");
    std::fs::write(&p, format!("#!/bin/sh\n{body}\nexec git \"$@\"\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    env.eng.settings.patch(json!({"git": {"executable": p}})).unwrap();
}

// ───────────── 未跟踪 / 被忽略的文件 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn get_from_revision_asks_before_overwriting() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    for f in ["cfg", "ign", "same", "dir", "up/x", "ok", "clean"] {
        r.write(f, "old\n");
    }
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "old"]);
    let old = r.head();
    r.git(&["rm", "-qr", "cfg", "ign", "same", "dir", "up"]);
    r.write(".gitignore", "ign\nskip\n");
    r.commit("ok", "new\n", "new");
    r.write("cfg", "PRECIOUS");
    r.write("ign", "PRECIOUS");
    r.write("same", "old\n");
    r.write("dir/sub/u", "PRECIOUS");
    r.write("dir/skip", "PRECIOUS");
    r.write("up", "PRECIOUS");
    let all = ["cfg", "ign", "same", "dir", "up/x", "ok", "clean"];
    let get = |paths: &[&str], extra: Value| {
        let mut v = json!({"root": r.root(), "rev": old, "paths": paths});
        v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        v
    };
    let e = env.rpc("rewrite.getFromRevision", get(&all, json!({}))).await.unwrap_err();
    assert_eq!((e.code.as_str(), files(&e)), ("wouldOverwrite", json!(["cfg", "dir/skip", "dir/sub/u", "ign", "up"])));
    // 整体不动，没有受影响的文件也不例外。
    assert_eq!((r.read("ok").as_str(), r.read("cfg").as_str(), r.read("ign").as_str(), r.read("up").as_str()), ("new\n", "PRECIOUS", "PRECIOUS", "PRECIOUS"));
    // 内容一致、或本来就受版本控制的文件不必再问。
    env.ok("rewrite.getFromRevision", get(&["same", "ok", "clean"], json!({}))).await;
    assert_eq!(r.read("ok"), "old\n");
    env.ok("rewrite.getFromRevision", get(&all, json!({"overwrite": true}))).await;
    for f in all {
        assert_eq!(r.read(f), "old\n", "{f}");
    }
}

/// 目录变成过文件：取回旧文件会删掉目录里其他受版本控制的内容，同样要先说明。
#[tokio::test(flavor = "multi_thread")]
async fn get_from_revision_reports_replaced_directory() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let old = r.commit("x", "file\n", "one");
    r.git(&["rm", "-q", "x"]);
    r.commit("x/a", "a\n", "two");
    let args = |o: bool| json!({"root": r.root(), "rev": old, "paths": ["x"], "overwrite": o});
    let e = env.rpc("rewrite.getFromRevision", args(false)).await.unwrap_err();
    assert_eq!((files(&e), r.read("x/a").as_str()), (json!(["x/a"]), "a\n"));
    env.ok("rewrite.getFromRevision", args(true)).await;
    assert_eq!(r.read("x"), "file\n");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn get_from_revision_is_batched_for_old_git() {
    for v in ["2.25.0", "2.20.1"] {
        let env = TestEnv::new().await;
        let max = env.root_dir().join("max");
        wrap_git(&env, &format!("for a in \"$@\"; do [ \"$a\" = version ] && {{ echo 'git version {v}'; exit; }}; done\na=\"$*\"; echo ${{#a}} >> '{}'", max.display()));
        let r = env.repo("r");
        let paths: Vec<String> = (0..400).map(|i| format!("{}/{i}", "d".repeat(90))).collect();
        for p in &paths {
            r.write(p, "old");
        }
        r.git(&["add", "-A"]);
        r.git(&["commit", "-qm", "old"]);
        let old = r.head();
        for p in &paths {
            r.write(p, "new");
        }
        r.git(&["commit", "-qam", "new"]);
        env.ok("rewrite.getFromRevision", json!({"root": r.root(), "rev": old, "paths": paths})).await;
        assert!(paths.iter().all(|p| r.read(p) == "old"));
        let longest = std::fs::read_to_string(&max).unwrap().lines().map(|l| l.parse::<usize>().unwrap()).max().unwrap();
        assert!(longest < 15_000, "{v}: {longest}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stage_revert_keeps_files_in_the_way() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("d/f", "f\n");
    r.write("m", "m\n");
    r.commit("data", "d\n", "one");
    let inner = replace_with_dir(&r, "data");
    std::fs::remove_dir_all(r.path.join("d")).unwrap();
    r.write("d", "PRECIOUS");
    r.write("m", "edited");
    let revert = |p: &[&str]| json!({"files": p.iter().map(|p| json!({"root": r.root(), "path": p})).collect::<Vec<_>>()});
    let e = env.rpc("stage.revert", revert(&["data", "d/f", "m"])).await.unwrap_err();
    assert_eq!((e.code.as_str(), files(&e)), ("wouldOverwrite", json!(["d", inner])));
    assert_eq!((r.read(&inner).as_str(), r.read("d").as_str(), r.read("m").as_str()), ("PRECIOUS", "PRECIOUS", "edited"));
    env.ok("stage.revert", revert(&["m"])).await;
    std::fs::remove_dir_all(r.path.join("data")).unwrap();
    env.ok("stage.revert", revert(&["data"])).await;
    assert_eq!((r.read("m").as_str(), r.read("data").as_str()), ("m\n", "d\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn resolving_conflicts_keeps_files_in_the_way() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let commit_both = |t: &str| {
        r.write("g", t);
        r.commit("f", t, t.trim());
    };
    commit_both("base\n");
    r.git(&["checkout", "-q", "-b", "side"]);
    commit_both("side\n");
    r.git(&["checkout", "-q", "main"]);
    commit_both("main\n");
    env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "normal"})).await;
    let args = |extra: Value| {
        let mut v = json!({"files": [{"root": r.root(), "path": "f"}, {"root": r.root(), "path": "g"}]});
        v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        v
    };
    let inner = replace_with_dir(&r, "f");
    let check = |v: Value| {
        assert_eq!((&v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!("wouldOverwrite"), &json!([inner])), "{v}");
        assert_eq!(r.read(&inner), "PRECIOUS");
    };
    let before = r.read("g");
    check(env.ok("conflict.accept", args(json!({"side": "theirs"}))).await);
    assert_eq!(r.read("g"), before);
    std::fs::remove_dir_all(r.path.join("f")).unwrap();
    assert_eq!(env.ok("conflict.accept", args(json!({"side": "theirs"}))).await["errors"], json!([]));
    assert_eq!((r.read("f").as_str(), r.read("g").as_str()), ("side\n", "side\n"));
    replace_with_dir(&r, "f");
    check(env.ok("conflict.restore", args(json!({}))).await);
    std::fs::remove_dir_all(r.path.join("f")).unwrap();
    assert_eq!(env.ok("conflict.restore", args(json!({}))).await["errors"], json!([]));
    assert!(r.read("f").contains("<<<<<<<"));
}

#[tokio::test(flavor = "multi_thread")]
async fn history_get_asks_before_overwriting() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let empty = r.commit("other", "o\n", "zero");
    let old = r.commit("f", "old\n", "one");
    r.commit("f", "new\n", "two");
    let get = |rev: &str, overwrite: bool| json!({"root": r.root(), "rev": rev, "path": "f", "localPath": "f", "overwrite": overwrite});
    // 工作区与提交一致、或文件不在时直接执行。
    env.ok("history.get", get(&old, false)).await;
    std::fs::remove_file(r.path.join("f")).unwrap();
    env.ok("history.get", get(&old, false)).await;
    assert_eq!(r.read("f"), "old\n");
    r.git(&["reset", "-q", "--hard"]);
    r.write("f", "PRECIOUS");
    for rev in [&old, &empty] {
        assert_eq!(env.rpc("history.get", get(rev, false)).await.unwrap_err().code, "wouldOverwrite");
    }
    // 未跟踪、被忽略的文件。
    r.git(&["rm", "-q", "--cached", "f"]);
    r.git(&["commit", "-qm", "gone"]);
    for ignore in ["", "f\n"] {
        r.write(".gitignore", ignore);
        for rev in [&old, &empty] {
            assert_eq!(env.rpc("history.get", get(rev, false)).await.unwrap_err().code, "wouldOverwrite");
        }
        assert_eq!(r.read("f"), "PRECIOUS");
    }
    env.ok("history.get", get(&old, true)).await;
    assert_eq!(r.read("f"), "old\n");
}

/// 第二轮才发现有文件挡着时，第一轮丢弃的改动要放回来。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn force_checkout_restores_when_blocked_later() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("x", "base\n");
    r.commit("y", "base\n", "base");
    r.git(&["checkout", "-q", "-b", "side"]);
    r.write("x", "side\n");
    r.commit("y", "side\n", "side");
    r.git(&["checkout", "-q", "main"]);
    // 第一次签出只报告 y。
    let once = env.root_dir().join("once");
    let fake = r"printf 'error: Your local changes to the following files would be overwritten by checkout:\n\ty\nPlease commit your changes or stash them before you switch branches.\nAborting\n' >&2";
    wrap_git(&env, &format!("case \"$*\" in *'checkout --progress'*) [ -e '{0}' ] || {{ touch '{0}'; {fake}; exit 1; }};; esac", once.display()));
    r.write("y", "LOCAL");
    r.git(&["add", "y"]);
    r.write("y", "LOCAL 2");
    let inner = replace_with_dir(&r, "x");
    let v = env.ok("branch.checkout", json!({"roots": [r.root()], "ref": "side", "mode": "force"})).await;
    assert!(once.exists());
    assert_eq!((&v["untracked"][0]["files"], &v["succeeded"]), (&json!([inner]), &json!([])), "{v}");
    assert_eq!((r.read(&inner).as_str(), r.read("y").as_str(), r.git(&["show", ":y"]).as_str()), ("PRECIOUS", "LOCAL 2", "LOCAL"));
    assert_eq!(r.git(&["branch", "--show-current"]), "main");
}

#[tokio::test(flavor = "multi_thread")]
async fn force_checkout_keeps_untracked_files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    for f in ["x", "y"] {
        r.write(f, "base\n");
    }
    r.commit("keep", "k\n", "base");
    r.git(&["checkout", "-qb", "feature"]);
    r.write("y", "feature\n");
    r.commit("x", "feature\n", "feature");
    r.git(&["checkout", "-q", "main"]);
    r.write("y", "edited\n");
    r.write("keep", "mine\n");
    let inner = replace_with_dir(&r, "x");
    let go = |mode: &str| json!({"roots": [r.path], "ref": "feature", "mode": mode});
    let v = env.ok("branch.checkout", go("force")).await;
    assert_eq!((&v["untracked"], &v["succeeded"]), (&json!([{"root": r.path, "files": [inner]}]), &json!([])), "{v}");
    assert_eq!((r.read(&inner).as_str(), r.read("y").as_str(), r.read("keep").as_str()), ("PRECIOUS", "edited\n", "mine\n"));
    assert_eq!(r.git(&["branch", "--show-current"]), "main");
    std::fs::remove_dir_all(r.path.join("x")).unwrap();
    let v = env.ok("branch.checkout", go("force")).await;
    assert_eq!((&v["succeeded"], r.read("x").as_str(), r.read("keep").as_str()), (&json!([r.path]), "feature\n", "mine\n"), "{v}");
}

#[tokio::test(flavor = "multi_thread")]
async fn hard_reset_keeps_untracked_files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("x", "x\n");
    let old = r.commit("cfg", "old\n", "one");
    r.git(&["rm", "-q", "cfg"]);
    r.write(".gitignore", "cfg\n");
    r.commit("m", "m\n", "two");
    r.write("cfg", "PRECIOUS");
    r.write("m", "edited");
    r.write("staged", "s");
    r.git(&["add", "staged"]);
    let inner = replace_with_dir(&r, "x");
    let args = json!({"items": [{"root": r.root(), "target": old}], "mode": "hard"});
    let v = env.ok("rewrite.reset", args.clone()).await;
    assert_eq!(v["untracked"], json!([{"root": r.root(), "files": ["cfg", inner]}]), "{v}");
    assert_eq!((r.read("cfg").as_str(), r.read(&inner).as_str(), r.read("m").as_str()), ("PRECIOUS", "PRECIOUS", "edited"));
    assert_ne!(r.head(), old);
    std::fs::remove_dir_all(r.path.join("x")).unwrap();
    std::fs::remove_file(r.path.join("cfg")).unwrap();
    let v = env.ok("rewrite.reset", args).await;
    assert_eq!((&v["succeeded"], r.head(), r.exists("staged")), (&json!([r.root()]), old, false), "{v}");
}

// ───────────── 操作期间仓库被别处改动 ─────────────

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn update_does_not_touch_another_branch() {
    let env = TestEnv::new().await;
    let bare = env.bare("o.git");
    let theirs = env.repo("theirs");
    theirs.commit("a", "1", "base");
    theirs.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    theirs.git(&["push", "-qu", "origin", "main", "main:other"]);
    let r = TestRepo { path: env.root_dir().join("mine") };
    theirs.git(&["clone", "-q", bare.to_str().unwrap(), r.path.to_str().unwrap()]);
    r.git(&["checkout", "-q", "-b", "other", "origin/other"]);
    let mine = r.commit("b", "1", "own work");
    r.git(&["config", "remote.origin.uploadpack", "sleep 1; git-upload-pack"]);
    env.eng.settings.patch(json!({"git": {"updateMethod": "rebase"}})).unwrap();
    for (i, (cmd, args)) in [
        ("sync.pull", json!({"root": r.path, "remote": "origin", "branch": "main", "options": ["--rebase"]})),
        ("sync.updateBranch", json!({"root": r.path, "branch": "main"})),
    ]
    .into_iter()
    .enumerate()
    {
        r.git(&["checkout", "-q", "main"]);
        theirs.commit("a", &format!("n{i}"), "incoming");
        theirs.git(&["push", "-q", "origin", "main", "main:other"]);
        let (v, _) = tokio::join!(env.ok(cmd, args.clone()), async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            r.git(&["checkout", "-q", "other"]);
        });
        assert_eq!((&v["skipped"], &v["updated"]), (&json!([{"root": r.path, "reason": "branchChanged"}]), &json!([])), "{cmd}: {v}");
        assert_eq!(r.head(), mine, "{cmd}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_keeps_branch_with_new_commits() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1", "one");
    r.git(&["branch", "old"]);
    let old = r.commit("a", "2", "two");
    for (name, overwrite) in [("topic", false), ("old", true)] {
        r.git(&["checkout", "-q", "main"]);
        let v = env.ok("branch.create", json!({"roots": [r.path], "name": name, "checkout": true, "overwrite": overwrite, "mode": "normal"})).await;
        let work = r.commit(name, "w", "newwork");
        let back = json!({"previous": v["previous"], "deleteBranch": name});
        let v = env.ok("branch.rollbackCheckout", back.clone()).await;
        assert_eq!((&v["errors"][0]["reason"], &v["succeeded"]), (&json!("branchMoved"), &json!([])), "{v}");
        assert_eq!((r.git(&["rev-parse", name]), r.git(&["branch", "--show-current"])), (work, name.into()));
        // 提交撤掉后仍可回滚。
        r.git(&["reset", "-q", "--hard", &old]);
        let v = env.ok("branch.rollbackCheckout", back).await;
        assert_eq!(v["succeeded"], json!([r.path]), "{v}");
    }
    assert_eq!(r.git(&["for-each-ref", "--format=%(refname:short)", "refs/heads"]), "main\nold");
    assert_eq!(r.git(&["rev-parse", "old"]), r.git(&["rev-parse", "main~1"]));
}

/// main 上拣选 side 的两个提交，停在第一个的冲突处；main 有后代分支 ahead。
async fn stopped_pick(env: &TestEnv, r: &TestRepo) -> (String, String) {
    r.commit("f", "base\n", "base");
    r.git(&["checkout", "-q", "-b", "side"]);
    let c1 = r.commit("f", "side\n", "c1");
    let c2 = r.commit("n", "n\n", "c2");
    r.git(&["checkout", "-q", "main"]);
    r.commit("f", "main\n", "main");
    r.git(&["checkout", "-q", "-b", "ahead"]);
    r.commit("z", "z\n", "ahead");
    r.git(&["checkout", "-q", "main"]);
    let v = env.ok("pick.start", json!({"root": r.root(), "commits": [c1, c2]})).await;
    assert_eq!(v["kind"], "conflicts");
    (c1, c2)
}

#[tokio::test(flavor = "multi_thread")]
async fn abandoned_pick_is_not_resumed() {
    // 中止后切到后代分支；中止后原分支快进；提交冲突结果后切到别的分支。
    for (i, steps) in [&["cherry-pick --abort", "checkout -q ahead"][..], &["cherry-pick --abort", "merge -q ahead"], &["add f", "commit -qm mine", "checkout -q -b elsewhere"]].into_iter().enumerate() {
        let env = TestEnv::new().await;
        let r = env.repo("r");
        stopped_pick(&env, &r).await;
        for s in steps {
            r.git(&s.split(' ').collect::<Vec<_>>());
        }
        let head = r.head();
        assert_eq!(env.rpc("pick.continue", json!({"root": r.root()})).await.unwrap_err().code, "noOperation", "{i}");
        assert_eq!((r.head(), r.exists("n")), (head, false), "{i}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn user_committed_revert_is_resumed() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "one");
    r.commit("n", "1\n", "n1");
    let a = r.commit("n", "2\n", "n2");
    let b = r.commit("f", "2\n", "two");
    r.commit("f", "3\n", "three");
    let v = env.ok("revert.start", json!({"root": r.root(), "commits": [a, b]})).await;
    assert_eq!(v["kind"], "conflicts");
    r.write("f", "1\n");
    r.git(&["commit", "-qam", "自定义消息"]);
    r.git(&["commit", "-q", "--amend", "-m", "又改了一次"]);
    let v = env.ok("pick.continue", json!({"root": r.root()})).await;
    assert_eq!((&v["kind"], &v["applied"], r.read("n").as_str()), (&json!("success"), &json!([b, a]), "1\n"), "{v}");
}

/// rewrite.reset 只在仓库仍是调用者看到的样子时执行。
#[tokio::test(flavor = "multi_thread")]
async fn reset_checks_expected_position() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let one = r.commit("a", "1", "one");
    let two = r.commit("a", "2", "two");
    r.git(&["branch", "other"]);
    let go = |extra: Value| {
        let mut i = json!({"root": r.root(), "target": one});
        i.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        json!({"items": [i], "mode": "keep"})
    };
    for bad in [json!({"expectedHead": one}), json!({"expectedBranch": "other"}), json!({"expectedBranch": null}), json!({"expectedHead": two, "expectedBranch": "other"})] {
        let v = env.ok("rewrite.reset", go(bad.clone())).await;
        assert_eq!((&v["errors"][0]["reason"], &v["succeeded"], r.head()), (&json!("headChanged"), &json!([]), two.clone()), "{bad}");
    }
    let v = env.ok("rewrite.reset", go(json!({"expectedHead": two, "expectedBranch": "main"}))).await;
    assert_eq!((&v["succeeded"], r.head()), (&json!([r.root()]), one.clone()));
    r.git(&["checkout", "-q", "--detach", &two]);
    let v = env.ok("rewrite.reset", go(json!({"expectedHead": two, "expectedBranch": null}))).await;
    assert_eq!((&v["succeeded"], r.head()), (&json!([r.root()]), one));
}

#[tokio::test(flavor = "multi_thread")]
async fn rebase_prefers_branch_over_tag() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("a", "1", "base");
    r.git(&["tag", "dup"]);
    r.git(&["tag", "origin/dup"]);
    r.git(&["checkout", "-q", "-b", "dup"]);
    let dup = r.commit("b", "1", "dup");
    r.git(&["update-ref", "refs/remotes/origin/dup", &dup]);
    for options in [json!({"upstream": "dup"}), json!({"upstream": "origin/dup"}), json!({"upstream": base, "onto": "dup"})] {
        r.git(&["checkout", "-q", "-B", "work", &base]);
        r.commit("c", "1", "mine");
        let v = env.ok("rebase.plan", json!({"root": r.root(), "options": options})).await;
        assert_eq!(v["base"], json!(dup), "{options}");
        let entries: Vec<Value> = v["commits"].as_array().unwrap().iter().map(|c| json!({"action": "pick", "hash": c["hash"]})).collect();
        let start = r.head();
        for (cmd, args) in [("rebase.start", json!({"root": r.root(), "options": options})), ("rebase.runInteractive", json!({"root": r.root(), "options": options, "entries": entries}))] {
            r.git(&["reset", "-q", "--hard", &start]);
            let v = env.ok(cmd, args).await;
            assert_eq!((&v["kind"], r.git(&["rev-parse", "HEAD~1"])), (&json!("success"), dup.clone()), "{cmd} {options}: {v}");
        }
    }
    // 以同名分支为起点新建分支，同样取分支。
    env.ok("branch.create", json!({"roots": [r.path], "name": "from", "start": "dup", "checkout": false, "mode": "normal"})).await;
    assert_eq!(r.git(&["rev-parse", "from"]), dup);
}

// ───────────── 本应用的记录 ─────────────

async fn new_list(env: &TestEnv, project: &str) -> String {
    env.ok("changes.createList", json!({"project": project, "name": "L"})).await["id"].as_str().unwrap().to_string()
}
async fn paths_in(env: &TestEnv, project: &str, list: &str) -> Vec<String> {
    let s = env.ok("changes.refresh", json!({"project": project})).await;
    let l = s["changelists"].as_array().unwrap().iter().find(|l| l["id"] == list).unwrap();
    l["changes"].as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn changelist_of_one_project_does_not_fail_the_other() {
    let env = TestEnv::new().await;
    let r = env.repo("par/in");
    r.commit("f", "1\n", "one");
    let k = r.commit("k", "k\n", "add k");
    r.git(&["rm", "-q", "k"]);
    r.git(&["commit", "-qm", "drop k"]);
    let last = r.commit("f", "2\n", "two");
    let inner = env.eng.register_project(&r.path, vec![r.path.clone()]);
    env.eng.register_project(&env.root_dir().join("par"), vec![r.path.clone()]);
    let list = new_list(&env, &inner.id).await;
    let v = env.ok("rewrite.applyChanges", json!({"root": r.root(), "commit": k, "paths": ["k"], "reverse": false, "changelist": list})).await;
    assert_eq!((&v["kind"], v.get("changelistError")), (&json!("success"), None), "{v}");
    let v = env.ok("rewrite.undoCommit", json!({"root": r.root(), "commit": last, "changelist": list})).await;
    assert_eq!((&v["message"], &v["undo"]["before"]), (&json!("two"), &json!(last)));
    assert_eq!(paths_in(&env, &inner.id, &list).await, ["f", "k"]);
    // 列表已被删掉：操作照常完成，另行说明。
    env.ok("rewrite.undo", json!({"token": v["undo"]})).await;
    let v = env.ok("rewrite.undoCommit", json!({"root": r.root(), "commit": last, "changelist": "gone"})).await;
    assert!(v["changelistError"].is_string() && v["message"] == "two", "{v}");
}

#[tokio::test(flavor = "multi_thread")]
async fn damaged_changelists_keep_hunk_assignment() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let text: String = (1..=20).map(|i| format!("line {i}\n")).collect();
    r.commit("f", &text, "base");
    r.write("f", &text.replace("line 2\n", "B\n").replace("line 18\n", "C\n"));
    let p = env.open(&[&r]);
    let list = new_list(&env, &p.id).await;
    let file = json!({"root": r.path, "path": "f"});
    let h = env.ok("changes.hunks", json!({"project": p.id, "file": file})).await["hunks"][0].clone();
    env.ok("changes.moveHunks", json!({"project": p.id, "file": file, "hunks": [{"base": h["base"], "work": h["work"]}], "to": list})).await;
    let read = |d: &str| -> Vec<(String, Vec<u8>)> {
        let rd = std::fs::read_dir(p.data_dir.join(d)).into_iter().flatten();
        rd.map(|e| e.unwrap()).map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read(e.path()).unwrap())).collect()
    };
    let before = read("partial");
    assert_eq!(before.len(), 1);
    std::fs::write(p.data_dir.join("changelists.json"), "{\"lists\": [").unwrap();
    let e = gitcore::Engine::new(gitcore::EngineOptions { data_dir: env.eng.data_dir.clone(), helper_exe: "x".into(), sink: std::sync::Arc::new(|_| {}) }).await.unwrap();
    e.register_project(&r.path, vec![r.path.clone()]);
    gitcore::rpc::rpc(&e, "changes.get", json!({"project": p.id})).await.unwrap();
    assert_eq!(read("partial.bak"), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn damaged_pick_queue_is_reported() {
    for skip in [false, true] {
        let env = TestEnv::new().await;
        let r = env.repo("r");
        let (c1, _) = stopped_pick(&env, &r).await;
        let q = r.path.join(".git/gitloom/pick-queue.json");
        let half = std::fs::read(&q).unwrap()[..30].to_vec();
        std::fs::write(&q, &half).unwrap();
        r.write("f", "merged\n");
        r.git(&["add", "f"]);
        let cmd = if skip { "pick.skip" } else { "pick.continue" };
        let head = r.head();
        let e = env.rpc(cmd, json!({"root": r.root()})).await.unwrap_err();
        assert_eq!((e.code.as_str(), r.head()), ("queueDamaged", head));
        let bak = PathBuf::from(e.details.unwrap()["path"].as_str().unwrap());
        assert_eq!(std::fs::read(bak).unwrap(), half);
        // 知情后仍可完成当前提交。
        let v = env.ok(cmd, json!({"root": r.root()})).await;
        assert_eq!(v[if skip { "skipped" } else { "applied" }], json!([c1]), "{v}");
    }
}

/// 停在冲突处的智能合并，之后在命令行里完成。
async fn finished_outside(env: &TestEnv, r: &TestRepo) {
    r.write("k", "k\n");
    r.commit("f", "base\n", "base");
    r.git(&["checkout", "-q", "-b", "side"]);
    r.write("k", "side\n");
    r.commit("f", "side\n", "side");
    r.git(&["checkout", "-q", "main"]);
    r.commit("f", "main\n", "main");
    r.write("k", "LOCAL\n");
    let v = env.ok("merge.start", json!({"roots": [r.root()], "ref": "side", "mode": "smart"})).await;
    assert_eq!((&v["conflicts"], &v["savedChanges"]), (&json!([r.root()]), &json!([r.root()])), "{v}");
    r.write("f", "merged\n");
    r.git(&["checkout", "-q", "main", "--", "k"]);
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "merged"]);
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().map(|e| e.unwrap()) {
        let t = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() { copy_dir(&e.path(), &t) } else { std::fs::copy(e.path(), t).map(|_| ()).unwrap() }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn copied_repository_restores_into_itself() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let a = env.repo("a");
    finished_outside(&env, &a).await;
    let b = TestRepo { path: env.root_dir().join("b") };
    copy_dir(&a.path, &b.path);
    assert_eq!(env.ok("rewrite.restoreSaved", json!({"root": b.root()})).await, json!([]));
    assert_eq!((b.read("k").as_str(), a.read("k").as_str()), ("LOCAL\n", "k\n"));
    assert_eq!((a.git(&["stash", "list"]).lines().count(), b.git(&["stash", "list"]).as_str()), (1, ""));
    assert_eq!(env.ok("rewrite.restoreSaved", json!({"root": a.root()})).await, json!([]));
    assert_eq!(a.read("k"), "LOCAL\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn copied_repository_does_not_restore_foreign_shelf() {
    let env = TestEnv::new().await;
    let a = env.repo("a");
    env.eng.register_project(&a.path, vec![a.path.clone()]);
    finished_outside(&env, &a).await;
    let b = TestRepo { path: env.root_dir().join("b") };
    copy_dir(&a.path, &b.path);
    let v = env.ok("rewrite.restoreSaved", json!({"root": b.root()})).await;
    assert_eq!((&v[0]["root"], &v[0]["savedAs"], &v[0]["files"]), (&b.root(), &json!("shelf"), &json!([])), "{v}");
    assert_eq!((b.read("k").as_str(), a.read("k").as_str()), ("k\n", "k\n"));
    // 这里永远恢复不了，只说明一次。
    assert_eq!(env.ok("rewrite.savedChanges", json!({"root": b.root()})).await, json!([]));
    assert_eq!(env.ok("rewrite.restoreSaved", json!({"root": a.root()})).await, json!([]));
    assert_eq!(a.read("k"), "LOCAL\n");
}

/// 占用者只禁止删除和改名时就地清空，不留下会被再次执行的记录。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn undeletable_record_is_emptied() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    finished_outside(&env, &r).await;
    let dir = r.path.join(".git/gitloom");
    let mode = |m: u32| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    let v = env.rpc("rewrite.restoreSaved", json!({"root": r.root()})).await;
    mode(0o755);
    assert_eq!((v.unwrap(), r.read("k").as_str()), (json!([]), "LOCAL\n"));
    assert_eq!(env.ok("rewrite.savedChanges", json!({"root": r.root()})).await, json!([]));
}

/// 删不掉也改不了的记录必须说出来，否则下次打开会再放回一遍旧改动。
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread")]
async fn stuck_record_is_reported() {
    let env = TestEnv::new().await;
    stash_policy(&env);
    let r = env.repo("r");
    finished_outside(&env, &r).await;
    let f = r.path.join(".git/gitloom/saved-changes.json");
    let flag = |x: &str| assert!(std::process::Command::new("chflags").arg(x).arg(&f).status().unwrap().success());
    flag("uchg");
    let e = env.rpc("rewrite.restoreSaved", json!({"root": r.root()})).await;
    flag("nouchg");
    let e = e.unwrap_err();
    assert_eq!((e.code.as_str(), r.read("k").as_str()), ("recordNotCleared", "LOCAL\n"));
    assert!(e.message.contains("saved-changes.json"));
}

// ───────────── 领先 / 落后 ─────────────

#[tokio::test(flavor = "multi_thread")]
async fn failed_counts_are_computed_again() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("f", "1", "base");
    r.git(&["update-ref", "refs/remotes/origin/main", &base]);
    r.git(&["remote", "add", "origin", "https://h/x"]);
    r.git(&["config", "branch.main.remote", "origin"]);
    r.git(&["config", "branch.main.merge", "refs/heads/main"]);
    let mid = r.commit("f", "2", "mid");
    r.commit("f", "3", "tip");
    let id = env.ok("project.open", json!({"path": r.path})).await["id"].clone();
    let ahead = |v: &Value| v[0]["localBranches"][0]["tracking"]["ahead"].clone();
    // 中间提交暂时读不出来。
    let obj = r.path.join(".git/objects").join(&mid[..2]).join(&mid[2..]);
    let away = env.root_dir().join("away");
    std::fs::rename(&obj, &away).unwrap();
    assert_eq!(ahead(&env.ok("repo.refresh", json!({"project": id})).await), 0);
    std::fs::rename(&away, &obj).unwrap();
    assert_eq!(ahead(&env.ok("repo.refresh", json!({"project": id})).await), 2);
}
