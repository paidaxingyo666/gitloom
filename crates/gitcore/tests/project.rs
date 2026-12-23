//! app.* / project.* / repo.* 的集成测试。
mod common;
use common::{native, TestEnv, TestRepo};
use gitcore::modules::project::{autofetch, watch::WatchOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

const ODD: &str = "带 空格 'q' 仓库";

async fn until(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < Duration::from_secs(15), "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}
fn find<'a>(v: &'a Value, name: &str) -> &'a Value {
    v.as_array().unwrap().iter().find(|x| x["name"] == name).unwrap_or_else(|| panic!("no {name} in {v}"))
}
fn names(v: &Value) -> Vec<&str> {
    v.as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap()).collect()
}
async fn open(env: &TestEnv, p: &Path) -> Value {
    env.ok("project.open", json!({"path": p})).await
}
async fn info(env: &TestEnv, r: &TestRepo) -> Value {
    env.ok("repo.info", json!({"root": r.root()})).await
}
fn sorted_roots(v: &Value) -> Vec<PathBuf> {
    let mut r: Vec<PathBuf> = serde_json::from_value(v["roots"].clone()).unwrap();
    r.sort();
    r
}
/// 自某一时刻起收到的 repo.changed 中，满足条件的类别集合。
fn kinds_since(env: &TestEnv, from: usize, root: &Path) -> Vec<String> {
    env.events_named("repo.changed")[from..]
        .iter()
        .filter(|e| e["root"] == json!(root))
        .flat_map(|e| serde_json::from_value::<Vec<String>>(e["kinds"].clone()).unwrap())
        .collect()
}
fn seen(env: &TestEnv) -> usize {
    env.events_named("repo.changed").len()
}
/// 等监听安静下来，返回此时的事件数，后续断言只看新事件。
async fn quiet(env: &TestEnv) -> usize {
    let mut n = seen(env);
    loop {
        tokio::time::sleep(Duration::from_millis(900)).await;
        let m = seen(env);
        if m == n {
            return n;
        }
        n = m;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn app_info_settings_console() {
    let env = TestEnv::new().await;
    let i = env.ok("app.info", json!({})).await;
    assert_eq!((i["git"]["ok"].clone(), i["git"]["tooOld"].clone()), (json!(true), json!(false)));
    assert!(i["git"]["version"].as_str().unwrap().contains('.'));
    let bad = env.ok("app.testGit", json!({"path": "/no/such git"})).await;
    assert!(bad["ok"] == false && !bad["error"].as_str().unwrap().is_empty());
    assert_eq!(env.ok("app.testGit", json!({"path": ""})).await["ok"], true);

    let s = env.ok("app.patchSettings", json!({"patch": {"git": {"updateMethod": "rebase"}, "ui": {"a": 1, "n": {"x": null, "y": 2}}}})).await;
    assert_eq!((s["git"]["updateMethod"].clone(), s["ui"].clone()), (json!("rebase"), json!({"a": 1, "n": {"y": 2}})));
    env.ok("app.patchSettings", json!({"patch": {"ui": {"a": null}}})).await;
    assert_eq!(env.ok("app.settings", json!({})).await["ui"], json!({"n": {"y": 2}}));
    assert_eq!(env.events_named("settings.changed").len(), 2);
    let e = env.rpc("app.patchSettings", json!({"patch": {"git": {"largeFileLimitMb": "x"}}})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
    assert_eq!(env.ok("app.settings", json!({})).await["git"]["largeFileLimitMb"], 50);

    env.ok("project.init", json!({"path": env.root_dir().join("c")})).await;
    let lines = env.ok("app.console", json!({})).await;
    assert!(lines.as_array().unwrap().iter().any(|l| l["kind"] == "command" && l["text"] == "git init"));
    env.ok("app.clearConsole", json!({})).await;
    assert_eq!(env.ok("app.console", json!({})).await, json!([]));

    assert_eq!(env.ok("app.cancelTask", json!({"taskId": "none"})).await, false);
    assert_eq!(env.ok("app.respond", json!({"id": "none", "value": null})).await, false);
    assert_eq!(env.rpc("app.nope", json!({})).await.unwrap_err().code, "unknownCommand");
}

#[tokio::test(flavor = "multi_thread")]
async fn respond_reaches_waiting_interaction() {
    let env = TestEnv::new().await;
    let eng = env.eng.clone();
    let h = tokio::spawn(async move { eng.interact("secret", json!({"text": "?"})).await });
    until("interaction", || !env.events_named("interaction").is_empty()).await;
    let id = env.events_named("interaction")[0]["id"].clone();
    assert_eq!(env.ok("app.respond", json!({"id": id, "value": {"value": "ok"}})).await, true);
    assert_eq!(h.await.unwrap().unwrap(), json!({"value": "ok"}));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn external_editor_receives_exact_arguments() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let dir = env.root_dir();
    let (script, out) = (dir.join("my editor.sh"), dir.join("out"));
    std::fs::write(&script, format!("#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > '{}'\n", out.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let file = dir.join("a 'b' \"c\" $(touch pwned).txt");
    std::fs::write(&file, "x").unwrap();
    env.ok("app.patchSettings", json!({"patch": {"appearance": {"externalEditor": format!("\"{}\" --line {{line}} {{file}}", script.display())}}})).await;
    env.ok("app.openInEditor", json!({"path": file, "line": 12})).await;
    until("editor", || std::fs::read_to_string(&out).map(|t| t.lines().count() == 3).unwrap_or(false)).await;
    assert_eq!(std::fs::read_to_string(&out).unwrap(), format!("--line\n12\n{}\n", file.display()));
    assert!(!dir.join("pwned").exists());

    let missing = env.rpc("app.openInEditor", json!({"path": dir.join("gone")})).await.unwrap_err();
    assert_eq!(missing.code, "notFound");
    env.ok("app.patchSettings", json!({"patch": {"appearance": {"externalEditor": "/no/such/editor"}}})).await;
    assert_eq!(env.rpc("app.openInEditor", json!({"path": file})).await.unwrap_err().code, "launchFailed");
    assert_eq!(env.rpc("app.revealInFileManager", json!({"path": dir.join("gone")})).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("app.openTerminal", json!({"path": "relative"})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn discovers_roots_in_all_directions() {
    let env = TestEnv::new().await;
    let base = env.root_dir().join("ws");
    let (a, b) = (env.repo("ws/a/api"), env.repo("ws/b/api"));
    env.repo("ws/node_modules/dep");
    env.repo("ws/1/2/3/4");
    env.repo("ws/1/2/3/4b/5");
    // 损坏的 .git 不算仓库。
    std::fs::create_dir_all(base.join("broken/.git")).unwrap();
    let p = open(&env, &base).await;
    assert_eq!(sorted_roots(&p), [native(base.clone(), "1/2/3/4"), a.path.clone(), b.path.clone()]);
    let list = env.ok("repo.list", json!({"project": p["id"]})).await;
    let mut n = names(&list);
    n.sort();
    assert_eq!(n, ["4", "a/api", "b/api"]);

    // 从子目录打开：向上找到父仓库；被父仓库忽略时不算；父仓库忽略的嵌套仓库也不扫描。
    a.commit(".gitignore", "ignored/\n", "i");
    std::fs::create_dir_all(native(a.path.clone(), "src/x y")).unwrap();
    let p = open(&env, &native(a.path.clone(), "src/x y")).await;
    assert_eq!(p["roots"], json!([a.path]));
    assert_eq!(p["name"], "x y");
    std::fs::create_dir_all(native(a.path.clone(), "ignored/deep")).unwrap();
    let e = env.rpc("project.open", json!({"path": native(a.path.clone(), "ignored/deep")})).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.unwrap()), ("noRepository", json!({"path": native(a.path.clone(), "ignored/deep")})));
    env.repo("ws/a/api/ignored/r");
    env.repo("ws/a/api/nested");
    assert_eq!(sorted_roots(&open(&env, &a.path).await), [a.path.clone(), a.path.join("nested")]);

    assert_eq!(env.rpc("project.open", json!({"path": base.join("nope")})).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("project.open", json!({"path": "rel"})).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn submodules_are_separate_roots() {
    let env = TestEnv::new().await;
    let lib = env.repo("lib 库");
    let inner = env.repo("inner");
    inner.commit("i", "1", "i");
    lib.commit("l", "1", "l");
    lib.git(&["submodule", "--quiet", "add", inner.path.to_str().unwrap(), "in"]);
    lib.git(&["commit", "-qm", "sub"]);
    let main = env.repo("main");
    main.commit("m", "1", "m");
    let deep = "a/b/c/d/e/f 模块";
    main.git(&["submodule", "--quiet", "add", lib.path.to_str().unwrap(), deep]);
    main.git(&["submodule", "--quiet", "update", "--init", "--recursive"]);
    main.git(&["commit", "-qm", "sub"]);
    let p = open(&env, &main.path).await;
    let sub = main.path.join(deep);
    assert_eq!(sorted_roots(&p), [main.path.clone(), sub.clone(), sub.join("in")]);
    let i = info(&env, &main).await;
    assert_eq!(i["submodules"], json!([{"path": deep, "hash": lib.head()}]));
    assert_eq!(i["isSubmodule"], false);
    let s = info(&env, &TestRepo { path: sub.clone() }).await;
    assert_eq!((s["isSubmodule"].clone(), s["submodules"][0]["path"].clone()), (json!(true), json!("in")));
    assert_eq!((s["worktrees"][0]["path"].clone(), s["worktrees"][0]["isCurrent"].clone()), (json!(sub), json!(true)));

    // 子模块切换提交会让父仓库出现改动。
    let from = quiet(&env).await;
    TestRepo { path: sub }.git(&["checkout", "-q", "--detach", "HEAD~1"]);
    until("parent dirty", || kinds_since(&env, from, &main.path).contains(&"worktree".into())).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn init_and_reinit() {
    let env = TestEnv::new().await;
    let p = env.root_dir().join(ODD);
    let i = env.ok("project.init", json!({"path": p, "initialBranch": "开发/x"})).await;
    assert_eq!((i["path"].clone(), i["roots"].clone(), i["name"].clone()), (json!(p), json!([p]), json!(ODD)));
    let r = TestRepo { path: p.clone() };
    let v = info(&env, &r).await;
    assert_eq!((v["branch"].clone(), v["fresh"].clone(), v["head"].clone(), v["state"].clone()), (json!("开发/x"), json!(true), Value::Null, json!("normal")));
    assert_eq!((v["localBranches"].clone(), v["recentBranches"].clone(), v["conflictCount"].clone()), (json!([]), json!([]), json!(0)));
    assert_eq!(v["worktrees"][0]["branch"], "开发/x");
    r.commit("f", "1", "c");
    env.ok("project.init", json!({"path": p, "initialBranch": "other"})).await;
    assert_eq!(r.git(&["symbolic-ref", "--short", "HEAD"]), "开发/x");
    for bad in ["a..b", "-x", "@{-1}"] {
        let q = env.root_dir().join("bad");
        assert_eq!(env.rpc("project.init", json!({"path": q, "initialBranch": bad})).await.unwrap_err().code, "invalidArgs", "{bad}");
        assert!(!q.join(".git").exists());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn recent_projects() {
    let env = TestEnv::new().await;
    let (a, b) = (env.repo("a"), env.repo(ODD));
    a.commit("f", "1", "c");
    std::fs::create_dir_all(a.path.join("sub")).unwrap();
    open(&env, &a.path.join("sub")).await;
    open(&env, &b.path).await;
    b.commit("f", "1", "c");
    b.git(&["checkout", "-q", "--detach"]);
    let l = env.ok("app.recent", json!({})).await;
    assert_eq!(names(&l), [ODD, "sub"]);
    assert_eq!((l[0].get("branch"), l[1]["branch"].clone(), l[1]["exists"].clone()), (None, json!("main"), json!(true)));
    open(&env, &a.path.join("sub")).await;
    // Windows 上后台 git 仍在目录里时删不掉，稍后再试。
    until("remove project", || std::fs::remove_dir_all(&b.path).is_ok()).await;
    let l = env.ok("app.recent", json!({})).await;
    assert_eq!((names(&l), l[1]["exists"].clone()), (vec!["sub", ODD], json!(false)));
    env.ok("app.removeRecent", json!({"path": b.path})).await;
    assert_eq!(names(&env.ok("app.recent", json!({})).await), ["sub"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn clone_success_and_failures() {
    let env = TestEnv::new().await;
    let src = env.repo(ODD);
    src.commit("a", "1", "one");
    src.commit("a", "2", "two");
    let parent = native(env.root_dir(), "dest 目录/new");
    let url = format!("file://{}", src.path.display());
    let c = env.ok("project.clone", json!({"url": url, "parentDir": parent, "directoryName": "x 克隆", "depth": 1, "taskId": "t"})).await;
    let r = TestRepo { path: parent.join("x 克隆") };
    assert_eq!(c["path"], r.root());
    open(&env, &r.path).await;
    let i = info(&env, &r).await;
    assert_eq!((i["shallow"].clone(), i["head"].clone()), (json!(true), json!(src.head())));
    assert_eq!(names(&i["remoteBranches"]), ["origin/main"]);

    let call = |url: String, name: &'static str| env.rpc("project.clone", json!({"url": url, "parentDir": parent, "directoryName": name}));
    assert_eq!(call(url.clone(), "x 克隆").await.unwrap_err().code, "directoryNotEmpty");
    assert_eq!(call("--upload-pack=x".into(), "y").await.unwrap_err().code, "invalidArgs");
    assert_eq!(call(url.clone(), "../y").await.unwrap_err().code, "invalidArgs");
    let e = call("file:///no/such/repo".into(), "y").await.unwrap_err();
    assert!(e.code == "git" && !e.message.contains("Cloning into"), "{}", e.message);
    assert!(!parent.join("y").exists());
    // 已存在的空目录可以使用。
    std::fs::create_dir_all(parent.join("empty")).unwrap();
    call(url, "empty").await.unwrap();
    std::fs::write(parent.join("file"), "").unwrap();
    let e = env.rpc("project.clone", json!({"url": "file:///x", "parentDir": parent.join("file"), "directoryName": "z"})).await.unwrap_err();
    assert_eq!(e.code, "cannotCreateDirectory");
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelled_clone_leaves_nothing() {
    let env = TestEnv::new().await;
    // 只接受连接、永不应答的服务器，让 clone 一直挂起。
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("git://{}/x", l.local_addr().unwrap());
    let accept = tokio::spawn(async move { l.accept().await.unwrap() });
    let (eng, dir) = (env.eng.clone(), env.root_dir());
    let d = dir.clone();
    let h = tokio::spawn(async move { gitcore::rpc::rpc(&eng, "project.clone", json!({"url": url, "parentDir": d, "directoryName": "half", "taskId": "c1"})).await });
    let _conn = tokio::time::timeout(Duration::from_secs(10), accept).await.expect("no connection").unwrap();
    assert_eq!(env.ok("app.cancelTask", json!({"taskId": "c1"})).await, true);
    assert_eq!(h.await.unwrap().unwrap_err().code, "canceled");
    assert!(!dir.join("half").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn close_is_reference_counted() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let id = open(&env, &r.path).await["id"].clone();
    assert_eq!(open(&env, &r.path).await["id"], id);
    env.ok("project.close", json!({"project": id})).await;
    env.ok("repo.list", json!({"project": id})).await;
    env.ok("project.close", json!({"project": id})).await;
    assert_eq!(env.rpc("repo.list", json!({"project": id})).await.unwrap_err().code, "notFound");
    // 重复关闭无害，关闭后不再监听。
    env.ok("project.close", json!({"project": id})).await;
    let n = seen(&env);
    r.commit("f", "1", "c");
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(seen(&env), n);
}

#[tokio::test(flavor = "multi_thread")]
async fn manual_roots() {
    let env = TestEnv::new().await;
    let ws = env.root_dir().join("ws");
    let (a, b) = (env.repo("ws/a"), env.repo("ws/b"));
    let id = open(&env, &ws).await["id"].clone();
    let p = env.ok("project.setRoots", json!({"project": id, "roots": [a.path]})).await;
    assert_eq!((p["roots"].clone(), p["manualRoots"].clone(), p["unregisteredRoots"].clone()), (json!([a.path]), json!(true), json!([b.path])));
    assert_eq!(env.events_named("project.changed").len(), 1);
    std::fs::create_dir_all(ws.join("plain")).unwrap();
    let e = env.rpc("project.setRoots", json!({"project": id, "roots": [ws.join("plain")]})).await.unwrap_err();
    assert_eq!(e.code, "noRepository");
    // 重新打开仍然有效；全部失效时退回自动发现。
    env.ok("project.close", json!({"project": id})).await;
    assert_eq!(open(&env, &ws).await["roots"], json!([a.path]));
    std::fs::remove_dir_all(&a.path).unwrap();
    let p = env.ok("project.rescan", json!({"project": id})).await;
    assert_eq!((p["roots"].clone(), p["invalidRoots"].clone()), (json!([b.path]), json!([a.path])));
    let p = env.ok("project.setRoots", json!({"project": id, "roots": []})).await;
    assert_eq!((p["roots"].clone(), p.get("manualRoots"), p.get("invalidRoots")), (json!([b.path]), None, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn repositories_appear_and_disappear() {
    let env = TestEnv::new().await;
    let ws = env.root_dir().join("ws");
    let a = env.repo("ws/a");
    let id = open(&env, &ws).await["id"].clone();
    let b = env.repo("ws/new 新");
    let roots = || env.events_named("project.changed").last().map(sorted_roots).unwrap_or_default();
    until("new repo", || roots() == [a.path.clone(), b.path.clone()]).await;
    let nested = env.repo("ws/a/nested");
    until("nested repo", || roots().contains(&nested.path)).await;
    // 新根也在监听之列。
    let from = quiet(&env).await;
    nested.commit("f", "1", "c");
    until("nested change", || kinds_since(&env, from, &nested.path).contains(&"head".into())).await;
    // 整个目录移入时，事件里只有目录本身。
    let moved = env.repo("elsewhere/m");
    std::fs::rename(&moved.path, a.path.join("m")).unwrap();
    until("moved repo", || roots().contains(&a.path.join("m"))).await;
    std::fs::remove_dir_all(&b.path).unwrap();
    until("removed repo", || !roots().contains(&b.path)).await;
    assert_eq!(env.ok("repo.list", json!({"project": id})).await.as_array().unwrap().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn info_lists_refs() {
    let env = TestEnv::new().await;
    let bare = env.bare("远程 r.git");
    let r = env.repo("r");
    let c1 = r.commit("f", "1", "one");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    r.git(&["remote", "add", "up/stream.x", "https://h/x"]);
    r.git(&["remote", "set-url", "--push", "up/stream.x", "git@h:x"]);
    r.git(&["push", "-q", "-u", "origin", "main"]);
    r.git(&["update-ref", "refs/remotes/up/stream.x/feature/y", &c1]);
    r.git(&["remote", "set-head", "origin", "main"]);
    r.git(&["tag", "light"]);
    r.git(&["tag", "-a", "v1", "-m", "m"]);
    r.git(&["tag", "-a", "nested", "-m", "m", "v1"]);
    r.git(&["branch", "gone", "--track", "origin/main"]);
    r.git(&["config", "branch.gone.merge", "refs/heads/deleted"]);
    r.git(&["branch", "local-up", "--track", "main"]);
    r.git(&["branch", "特性/一"]);
    let c2 = r.commit("f", "2", "two");
    r.git(&["checkout", "-q", "local-up"]);
    r.commit("g", "x", "side");
    r.write("g", "dirty");
    r.git(&["stash", "-q"]);

    // 未打开项目时也能读取，只是没有收藏归属。
    let i = info(&env, &r).await;
    assert_eq!(i["branch"], "local-up");
    let main = find(&i["localBranches"], "main");
    assert_eq!(main["hash"], c2.as_str());
    assert_eq!(main["tracking"], json!({"upstream": "origin/main", "remote": "origin", "remoteBranch": "main", "ahead": 1, "behind": 0, "gone": false}));
    assert!(main["favorite"] == true && main["time"].as_i64().unwrap() > 1_000_000_000);
    let up = &find(&i["localBranches"], "local-up")["tracking"];
    assert_eq!(*up, json!({"upstream": "main", "remote": ".", "remoteBranch": "main", "ahead": 1, "behind": 1, "gone": false}));
    assert_eq!(find(&i["localBranches"], "gone")["tracking"]["gone"], true);
    assert!(find(&i["localBranches"], "特性/一").get("tracking").is_none());
    assert_eq!(names(&i["remoteBranches"]), ["origin/main", "up/stream.x/feature/y"]);
    let y = &i["remoteBranches"][1];
    assert_eq!((y["remote"].clone(), y["shortName"].clone(), y["favorite"].clone()), (json!("up/stream.x"), json!("feature/y"), json!(false)));
    for (n, annotated) in [("light", false), ("v1", true), ("nested", true)] {
        let t = find(&i["tags"], n);
        assert_eq!((t["hash"].clone(), t["annotated"].clone()), (json!(c1), json!(annotated)), "{n}");
    }
    assert_eq!(i["remotes"][1], json!({"name": "up/stream.x", "url": "https://h/x", "pushUrl": "git@h:x"}));
    assert!(i["remotes"][0].get("pushUrl").is_none());
    assert_eq!((i["stashCount"].clone(), i["shallow"].clone(), i["recentBranches"].clone()), (json!(1), json!(false), json!(["local-up", "main"])));
}

#[tokio::test(flavor = "multi_thread")]
async fn broken_ref_does_not_hide_the_rest() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1", "one");
    r.write(".git/refs/heads/bad", "1234567890123456789012345678901234567890\n");
    let i = info(&env, &r).await;
    assert!(names(&i["localBranches"]).contains(&"main"));
}

#[tokio::test(flavor = "multi_thread")]
async fn recent_branches_follow_reflog() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1", "one");
    for b in ["a", "b", "c", "d", "e", "f"] {
        r.git(&["checkout", "-q", "-b", b]);
    }
    r.git(&["checkout", "-q", "b"]);
    r.git(&["branch", "-D", "d"]);
    // main 从未作为检出目标，也不是最近一次离开的分支，因此不出现。
    assert_eq!(info(&env, &r).await["recentBranches"], json!(["b", "f", "e", "c", "a"]));
    r.git(&["checkout", "-q", "main"]);
    assert_eq!(info(&env, &r).await["recentBranches"], json!(["main", "b", "f", "e", "c", "a"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn states_and_progress() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let base = r.commit("f", "0\n", "base");
    r.git(&["checkout", "-q", "-b", "side"]);
    let side1 = r.commit("f", "side\n", "s1");
    r.commit("s", "2", "s2");
    r.git(&["checkout", "-q", "main"]);
    let main = r.commit("f", "main\n", "m1");
    let clash = |args: &[&str]| assert!(!r.try_git(args).0);

    clash(&["merge", "side"]);
    let i = info(&env, &r).await;
    assert_eq!((i["state"].clone(), i["conflictCount"].clone(), i["operationHead"].clone()), (json!("merging"), json!(1), json!(r.git(&["rev-parse", "side"]))));
    r.git(&["merge", "--abort"]);
    clash(&["cherry-pick", "side~1"]);
    let i = info(&env, &r).await;
    assert_eq!((i["state"].clone(), i["operationHead"].clone()), (json!("cherryPicking"), json!(side1)));
    r.git(&["cherry-pick", "--abort"]);

    r.git(&["checkout", "-q", "side"]);
    for backend in ["--merge", "--apply"] {
        clash(&["rebase", backend, "main"]);
        let i = info(&env, &r).await;
        assert_eq!((i["state"].clone(), i["branch"].clone()), (json!("rebasing"), Value::Null));
        let expect = json!({"branch": "side", "onto": main, "current": 1, "total": 2, "stoppedForEdit": false, "currentCommit": side1});
        assert_eq!(i["rebase"], expect, "{backend}");
        r.git(&["rebase", "--abort"]);
    }
    r.git(&["-c", "sequence.editor=perl -pi -e 's/^pick/edit/ if $.==1'", "rebase", "-q", "-i", &base]);
    let i = info(&env, &r).await;
    assert_eq!((i["rebase"]["stoppedForEdit"].clone(), i["rebase"]["currentCommit"].clone()), (json!(true), json!(side1)));
    r.git(&["rebase", "--abort"]);
    r.git(&["checkout", "-q", "--detach"]);
    let i = info(&env, &r).await;
    assert_eq!((i["state"].clone(), i["branch"].clone(), i["head"].clone()), (json!("detached"), Value::Null, json!(r.head())));
}

#[tokio::test(flavor = "multi_thread")]
async fn linked_worktrees() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1", "one");
    let wt = TestRepo { path: env.root_dir().join("wt 树") };
    r.git(&["worktree", "add", "-q", "-b", "feature", wt.path.to_str().unwrap()]);
    let gone = env.root_dir().join("gone");
    r.git(&["worktree", "add", "-q", "--detach", gone.to_str().unwrap()]);
    std::fs::remove_dir_all(&gone).unwrap();
    r.git(&["worktree", "lock", wt.path.to_str().unwrap()]);
    let i = info(&env, &r).await;
    let w = i["worktrees"].as_array().unwrap();
    assert_eq!(w[0], json!({"path": r.path, "hash": r.head(), "branch": "main", "isMain": true, "isCurrent": true, "locked": false, "prunable": false}));
    let f = w.iter().find(|x| x["branch"] == "feature").unwrap();
    assert_eq!((f["path"].clone(), f["locked"].clone(), f["isCurrent"].clone(), f["prunable"].clone()), (wt.root(), json!(true), json!(false), json!(false)));
    assert!(w.iter().any(|x| x["path"] == json!(gone) && x["prunable"] == true && x.get("branch").is_none()));
    assert_eq!(find(&i["localBranches"], "feature")["worktree"], wt.root());
    assert!(find(&i["localBranches"], "main").get("worktree").is_none());

    // 从工作树一侧看，并监听共享引用。
    open(&env, &wt.path).await;
    let i = info(&env, &wt).await;
    assert_eq!((i["branch"].clone(), i["isSubmodule"].clone()), (json!("feature"), json!(false)));
    assert_eq!(find(&i["localBranches"], "main")["worktree"], r.root());
    let from = quiet(&env).await;
    r.git(&["branch", "fresh"]);
    until("shared refs", || kinds_since(&env, from, &wt.path).contains(&"refs".into())).await;
    assert!(names(&info(&env, &wt).await["localBranches"]).contains(&"fresh"));
    let from = quiet(&env).await;
    wt.commit("x", "1", "in worktree");
    until("own head", || kinds_since(&env, from, &wt.path).contains(&"head".into())).await;
    assert_eq!(info(&env, &wt).await["head"], json!(wt.head()));
}

#[tokio::test(flavor = "multi_thread")]
async fn favorites_persist() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let c = r.commit("f", "1", "one");
    r.git(&["branch", "dev"]);
    r.git(&["tag", "v1"]);
    r.git(&["update-ref", "refs/remotes/origin/main", &c]);
    let set = |kind: &'static str, name: &'static str, on: bool| env.rpc("repo.setFavorite", json!({"root": r.path, "kind": kind, "name": name, "favorite": on}));
    assert_eq!(set("local", "dev", true).await.unwrap_err().code, "notFound");
    let id = open(&env, &r.path).await["id"].clone();
    set("local", "dev", true).await.unwrap();
    set("local", "main", false).await.unwrap();
    set("remote", "origin/main", false).await.unwrap();
    set("tag", "v1", true).await.unwrap();
    assert_eq!(set("nope", "v1", true).await.unwrap_err().code, "invalidArgs");
    env.ok("project.close", json!({"project": id})).await;
    open(&env, &r.path).await;
    let i = info(&env, &r).await;
    let fav = |k: &str, n: &str| find(&i[k], n)["favorite"].as_bool().unwrap();
    assert_eq!((fav("localBranches", "dev"), fav("localBranches", "main"), fav("remoteBranches", "origin/main"), fav("tags", "v1")), (true, false, false, true));
}

#[tokio::test(flavor = "multi_thread")]
async fn resolve_and_config() {
    let env = TestEnv::new().await;
    let r = env.repo(ODD);
    let res = |rev: &'static str| env.ok("repo.resolve", json!({"root": r.path, "rev": rev}));
    assert_eq!(res("HEAD").await, Value::Null);
    let c1 = r.commit("f", "1", "one");
    r.commit("f", "2", "two");
    r.git(&["tag", "-a", "v 1".replace(' ', "_").as_str(), "-m", "x", "HEAD~1"]);
    for rev in ["HEAD~1", "v_1", "main^"] {
        assert_eq!(res(rev).await, json!(c1), "{rev}");
    }
    for rev in ["nope", "--all", "", "HEAD:f", "a b"] {
        assert_eq!(res(rev).await, Value::Null, "{rev}");
    }
    let get = |key: &'static str| env.ok("repo.getConfig", json!({"root": r.path, "key": key}));
    let set = |key: &'static str, value: Value, global: bool| env.rpc("repo.setConfig", json!({"root": r.path, "key": key, "value": value, "global": global}));
    assert_eq!(get("user.name").await, "Tester");
    set("user.name", json!("-本地 \"名\""), false).await.unwrap();
    assert_eq!(get("user.name").await, "-本地 \"名\"");
    set("user.name", Value::Null, false).await.unwrap();
    set("user.name", Value::Null, false).await.unwrap();
    assert_eq!(get("user.name").await, "Tester");
    set("gitloomtest.global", json!("a\nb"), true).await.unwrap();
    assert_eq!(get("gitloomtest.global").await, "a\nb");
    set("gitloomtest.global", Value::Null, true).await.unwrap();
    assert_eq!(get("gitloomtest.global").await, Value::Null);
    // GitCmd 自己传入的 -c 不得冒充用户配置。
    assert_eq!(get("color.ui").await, Value::Null);
    set("color.ui", json!("always"), false).await.unwrap();
    assert_eq!(get("color.ui").await, "always");
    for bad in ["--list", "nodot"] {
        assert_eq!(env.rpc("repo.getConfig", json!({"root": r.path, "key": bad})).await.unwrap_err().code, "invalidArgs");
    }
    assert_eq!(set("bad_key.x_y", json!("v"), false).await.unwrap_err().code, "git");
    let e = env.rpc("repo.info", json!({"root": env.root_dir().join("none")})).await.unwrap_err();
    assert_eq!(e.code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn watcher_classifies_external_changes() {
    let env = TestEnv::new().await;
    let r = env.repo(ODD);
    r.commit("f", "1", "one");
    r.commit(".gitignore", "node_modules/\n*.log\n", "ignore");
    r.write("node_modules/tracked.js", "1");
    r.git(&["add", "-f", "node_modules/tracked.js"]);
    r.git(&["commit", "-qm", "tracked although ignored"]);
    let id = open(&env, &r.path).await["id"].clone();
    let mut rx = env.eng.repo_changes.subscribe();
    let root = r.path.clone();
    let has = |from: usize, k: &str| kinds_since(&env, from, &root).contains(&k.to_string());

    let from = quiet(&env).await;
    while rx.try_recv().is_ok() {}
    r.write("dir 目录/新 'x'.txt", "1");
    until("worktree", || has(from, "worktree")).await;
    assert!(!has(from, "head") && !has(from, "index"));
    let mut paths = vec![];
    while let Ok(c) = rx.try_recv() {
        paths.extend(c.paths.expect("only worktree paths"));
    }
    assert!(paths.contains(&"dir 目录/新 'x'.txt".to_string()), "{paths:?}");

    let from = quiet(&env).await;
    r.git(&["add", "-A"]);
    until("index", || has(from, "index")).await;
    let from = quiet(&env).await;
    r.git(&["commit", "-qm", "c"]);
    until("head", || has(from, "head") && has(from, "refs")).await;
    // 收到通知后读取的必须是新值（缓存已失效）。
    assert_eq!(info(&env, &r).await["head"], json!(r.head()));
    let from = quiet(&env).await;
    r.git(&["branch", "外部"]);
    until("refs", || has(from, "refs")).await;
    assert!(!has(from, "head"));
    assert!(names(&info(&env, &r).await["localBranches"]).contains(&"外部"));
    let from = quiet(&env).await;
    r.write("f", "stash me");
    r.git(&["stash", "-q"]);
    until("stash", || has(from, "stash")).await;
    let from = quiet(&env).await;
    r.git(&["config", "remote.new.url", "https://h/x"]);
    until("config", || has(from, "config")).await;
    assert_eq!(names(&info(&env, &r).await["remotes"]), ["new"]);
    let from = quiet(&env).await;
    r.write(".git/MERGE_HEAD", &r.head());
    until("state", || has(from, "state")).await;
    assert_eq!(info(&env, &r).await["state"], "merging");
    std::fs::remove_file(r.path.join(".git/MERGE_HEAD")).unwrap();

    // 忽略目录与 objects 不触发刷新，但其中已跟踪的文件要触发。
    let from = quiet(&env).await;
    for i in 0..200 {
        r.write(&format!("other/node_modules/p{i}/x.js"), "1");
        r.write(&format!("a{i}.log"), "1");
    }
    r.git(&["hash-object", "-w", "f"]);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let extra = kinds_since(&env, from, &r.path);
    // other/ 目录本身是新建的非忽略目录，允许上报；第二轮起应完全安静。
    assert!(extra.iter().all(|k| k == "worktree"), "{extra:?}");
    let from = quiet(&env).await;
    for i in 0..200 {
        r.write(&format!("other/node_modules/p{i}/x.js"), "22");
    }
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(seen(&env), from);
    r.write("node_modules/tracked.js", "2");
    until("tracked in ignored dir", || has(from, "worktree")).await;

    // 写锁期间推迟。
    let from = quiet(&env).await;
    let g = env.eng.write_lock(&r.path).await;
    r.write("f", "locked");
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(seen(&env), from);
    drop(g);
    until("after unlock", || has(from, "worktree")).await;

    let from = quiet(&env).await;
    let l = env.ok("repo.refresh", json!({"project": id})).await;
    assert_eq!(l.as_array().unwrap().len(), 1);
    assert_eq!(kinds_since(&env, from, &r.path).len(), 7);
}

#[tokio::test(flavor = "multi_thread")]
async fn cache_is_invalidated_by_internal_notifications() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1", "one");
    open(&env, &r.path).await;
    info(&env, &r).await;
    r.git(&["branch", "now"]);
    // 写操作通知后立刻读取，不依赖监听的延迟。
    env.eng.notify_repo_changed(&r.path, &[gitcore::types::RepoChangeKind::Refs], None);
    assert!(names(&info(&env, &r).await["localBranches"]).contains(&"now"));
}

#[tokio::test(flavor = "multi_thread")]
async fn polling_fallback() {
    let env = TestEnv::new().await;
    let o = env.eng.state.get::<WatchOptions>();
    o.force_poll.store(true, Ordering::Relaxed);
    o.poll_ms.store(100, Ordering::Relaxed);
    let r = env.repo("r");
    r.commit("f", "1", "one");
    open(&env, &r.path).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    let from = seen(&env);
    r.write("f", "22");
    until("worktree", || kinds_since(&env, from, &r.path).contains(&"worktree".into())).await;
    // 状态文本不变但内容又变。
    let from = seen(&env);
    r.write("f", "333");
    until("again", || kinds_since(&env, from, &r.path).contains(&"worktree".into())).await;
    let from = seen(&env);
    r.git(&["branch", "b"]);
    until("refs", || kinds_since(&env, from, &r.path).contains(&"refs".into())).await;
    assert!(!kinds_since(&env, from, &r.path).contains(&"head".into()));
    assert!(names(&info(&env, &r).await["localBranches"]).contains(&"b"));
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_fetch_is_silent() {
    let env = TestEnv::new().await;
    let bare = env.bare("o.git");
    let r = env.repo("r");
    r.commit("f", "1", "one");
    r.git(&["remote", "add", "origin", bare.to_str().unwrap()]);
    r.git(&["push", "-q", "-u", "origin", "main"]);
    let other = TestRepo { path: env.root_dir().join("other") };
    r.git(&["clone", "-q", bare.to_str().unwrap(), other.path.to_str().unwrap()]);
    other.commit("g", "1", "remote work");
    other.git(&["push", "-q"]);
    // 需要凭据的远程：静默失败，不弹框，也不影响其他远程。
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    r.git(&["remote", "add", "auth", &format!("http://{}/x", l.local_addr().unwrap())]);
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        while let Ok((mut s, _)) = l.accept().await {
            let mut b = [0u8; 4096];
            let _ = s.read(&mut b).await;
            let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        }
    });
    open(&env, &r.path).await;
    assert!(autofetch::run_due(&env.eng).await.is_empty(), "disabled by default");
    env.ok("app.patchSettings", json!({"patch": {"git": {"autoFetch": true}}})).await;
    assert_eq!(autofetch::run_due(&env.eng).await, [r.path.clone()]);
    assert!(env.events_named("interaction").is_empty());
    assert_eq!(find(&info(&env, &r).await["localBranches"], "main")["tracking"]["behind"], 1);
    assert!(autofetch::run_due(&env.eng).await.is_empty(), "not due yet");
}

/// 许多分支各自落后不同数量：结果必须全部正确，且重复读取走缓存。
#[tokio::test(flavor = "multi_thread")]
async fn many_tracking_branches() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let mut stream = String::new();
    for i in 1..=60 {
        stream += &format!("commit refs/remotes/origin/main\nmark :{i}\ncommitter T <t@e> {} +0000\ndata 1\nx\n", 1_700_000_000 + i);
    }
    for i in 1..=60 {
        stream += &format!("reset refs/heads/b{i}\nfrom :{i}\n\n");
    }
    r.write("in", &stream);
    let ok = std::process::Command::new("git").current_dir(&r.path).args(["fast-import", "--quiet"]).stdin(std::fs::File::open(r.path.join("in")).unwrap()).status().unwrap();
    assert!(ok.success());
    r.git(&["remote", "add", "origin", "https://h/x"]);
    let mut cfg = r.read(".git/config");
    for i in 1..=60 {
        cfg += &format!("[branch \"b{i}\"]\n\tremote = origin\n\tmerge = refs/heads/main\n");
    }
    r.write(".git/config", &cfg);
    let t = Instant::now();
    let mut i = info(&env, &r).await;
    while i["localBranches"].as_array().unwrap().iter().any(|b| b["tracking"]["pending"] == true) {
        assert!(t.elapsed() < Duration::from_secs(20));
        tokio::time::sleep(Duration::from_millis(100)).await;
        i = info(&env, &r).await;
    }
    for n in 1..=60 {
        let b = &find(&i["localBranches"], &format!("b{n}"))["tracking"];
        assert_eq!((b["behind"].as_u64(), b["ahead"].as_u64()), (Some(60 - n), Some(0)), "b{n}");
    }
}

/// 仓库自带的配置能让 git 执行命令：确认之前不得运行 git，确认后不再打扰。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn risky_config_needs_confirmation() {
    let env = &TestEnv::new().await;
    let r = env.repo("不可信 r");
    r.commit("f", "1", "one");
    let mark = env.root_dir().join("mark");
    let hit = format!("touch '{}'; false", mark.display());
    r.write(".git/extra", &format!("[Core]\n\tfsMonitor = \"{hit}\"\n"));
    r.git(&["config", "include.path", "extra"]);
    r.git(&["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
    let try_open = |p: PathBuf| async move { env.rpc("project.open", json!({"path": p})).await };

    // 在仓库内的子目录打开同样要问，且期间没有执行过命令。
    std::fs::create_dir_all(r.path.join("sub")).unwrap();
    for p in [r.path.clone(), r.path.join("sub")] {
        let e = try_open(p).await.unwrap_err();
        assert_eq!(e.code, "untrustedConfig");
        let d = e.details.unwrap();
        assert_eq!(d["repositories"][0]["root"], json!(r.path));
        let items: Vec<&str> = d["repositories"][0]["items"].as_array().unwrap().iter().map(|i| i["key"].as_str().unwrap()).collect();
        assert_eq!(items, ["include.path", "core.fsmonitor"]);
        assert_eq!(d["repositories"][0]["items"][1]["value"], json!(hit));
    }
    assert_eq!(env.rpc("project.init", json!({"path": r.path})).await.unwrap_err().code, "untrustedConfig");
    assert!(!mark.exists());

    let trust = |e: gitcore::RpcError| {
        let list = e.details.unwrap()["repositories"].clone();
        async move { env.ok("project.trustConfig", json!({"repositories": list})).await }
    };
    trust(try_open(r.path.clone()).await.unwrap_err()).await;
    let id = open(env, &r.path).await["id"].clone();
    env.ok("project.close", json!({"project": id})).await;
    // 无关配置变化不再询问；新增风险项要重新确认，已打开时则不打断。
    r.git(&["config", "user.name", "x"]);
    let id = open(env, &r.path).await["id"].clone();
    r.git(&["config", "core.hooksPath", ".husky"]);
    assert_eq!(env.ok("project.rescan", json!({"project": id})).await["roots"], json!([r.path]));
    env.ok("project.close", json!({"project": id})).await;
    assert_eq!(try_open(r.path.clone()).await.unwrap_err().code, "untrustedConfig");
}

/// 项目内后来出现的仓库、以及只在暂存区登记的内嵌仓库，同样要先确认。
#[tokio::test(flavor = "multi_thread")]
async fn nested_risky_repositories() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1", "one");
    let id = open(&env, &r.path).await["id"].clone();
    let n = env.repo("r/n");
    n.git(&["config", "core.sshCommand", "x"]);
    let p = env.ok("project.rescan", json!({"project": id})).await;
    assert_eq!((p["roots"].clone(), p["untrustedRoots"][0]["root"].clone()), (json!([r.path]), json!(n.path)));
    let e = env.rpc("project.setRoots", json!({"project": id, "roots": [r.path, n.path]})).await.unwrap_err();
    assert_eq!(e.code, "untrustedConfig");
    env.ok("project.trustConfig", json!({"repositories": p["untrustedRoots"]})).await;
    assert_eq!(sorted_roots(&env.ok("project.rescan", json!({"project": id})).await), [r.path.clone(), n.path.clone()]);

    // 比扫描深度更深、也不在 .gitmodules 中，但 git status 会进入。
    let o = env.repo("o");
    let deep = env.repo("o/1/2/3/4/5");
    deep.commit("f", "1", "one");
    deep.git(&["config", "core.fsmonitor", "x"]);
    o.git(&["add", "1/2/3/4/5"]);
    let e = env.rpc("project.open", json!({"path": o.path})).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.unwrap()["repositories"][0]["root"].clone()), ("untrustedConfig", json!(deep.path)));
}

/// 仓库里的符号链接不能把项目外的仓库带进来。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn submodule_links_do_not_escape() {
    let env = TestEnv::new().await;
    env.repo("private").commit("f", "1", "one");
    let r = env.repo("evil");
    std::os::unix::fs::symlink("../private", r.path.join("vendor")).unwrap();
    std::os::unix::fs::symlink("..", r.path.join("up")).unwrap();
    r.commit(".gitmodules", "[submodule \"a\"]\n\tpath = vendor\n\turl = ./a\n[submodule \"b\"]\n\tpath = up/private\n\turl = ./b\n", "m");
    assert_eq!(sorted_roots(&open(&env, &r.path).await), [r.path.clone()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn bare_repositories_are_reported() {
    let env = TestEnv::new().await;
    let bare = env.bare("x.git");
    let r = env.repo("marked");
    r.git(&["config", "core.bare", "true"]);
    for p in [bare, r.path] {
        let e = env.rpc("project.open", json!({"path": p})).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.details.unwrap()), ("bareRepository", json!({"path": p})));
    }
}

/// 由下一个测试在带环境变量的子进程里运行：该变量会影响进程内所有 git。
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn dubious_ownership_inner() {
    if std::env::var_os("GIT_TEST_ASSUME_DIFFERENT_OWNER").is_none() {
        return;
    }
    let env = TestEnv::new().await;
    let r = env.repo("它's 仓库");
    let p = open(&env, &r.path).await;
    assert_eq!((p["roots"].clone(), p["dubiousRoots"].clone()), (json!([]), json!([r.path])));
    let trust = |root: PathBuf| env.rpc("project.trustDirectory", json!({"project": p["id"], "root": root}));
    assert_eq!(trust(env.root_dir()).await.unwrap_err().code, "invalidArgs");
    let q = trust(r.path.clone()).await.unwrap();
    assert_eq!((q["roots"].clone(), q["dubiousRoots"].clone()), (json!([r.path]), json!([])));
    assert_eq!(env.events_named("project.changed").len(), 1);
    assert_eq!(info(&env, &r).await["fresh"], true);
}

#[test]
fn dubious_ownership() {
    let o = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "dubious_ownership_inner", "--nocapture"])
        .env("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1")
        .output()
        .unwrap();
    assert!(o.status.success(), "{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
}

/// 外部刚切换分支、文件监听还没通知时，读到的也必须是新分支：变基回滚据此判断能否重置。
#[tokio::test(flavor = "multi_thread")]
async fn branch_switch_is_seen_before_the_watcher_reports_it() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1", "one");
    env.ok("project.open", json!({"path": r.path})).await;
    for i in 0..20 {
        env.ok("repo.info", json!({"root": r.path})).await;
        let name = format!("b{i}");
        r.git(&["checkout", "-q", "-b", &name]);
        assert_eq!(env.ok("repo.info", json!({"root": r.path})).await["branch"], json!(name));
    }
}
