mod common;
use common::TestEnv;
#[cfg(unix)]
use common::TestRepo;
use gitcore::helper::Helper;
use gitcore::{base, GitCmd, RpcError};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread")]
async fn editor_bridge_rewrites_todo_and_message() {
    let env = TestEnv::new().await;
    let r = env.repo("带空格 repo");
    r.commit("a", "1", "one");
    r.commit("b", "2", "two");
    r.commit("c", "3", "# three");
    let session = Helper::register_editor(
        &env.eng,
        Arc::new(|p| {
            Box::pin(async move {
                let t = std::fs::read_to_string(&p)?;
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                let new = if name == "git-rebase-todo" { t.replacen("pick", "reword", 1) } else { "two reworded\n".into() };
                std::fs::write(&p, new)?;
                Ok(())
            })
        }),
    );
    GitCmd::new(&env.eng, &r.path, "rebase").args(["-i", "HEAD~2"]).editor_session(session.id()).run_ok().await.unwrap();
    // 以 # 开头的消息不得丢失。
    assert_eq!(r.git(&["log", "--format=%s"]), "# three\ntwo reworded\none");
}

#[tokio::test(flavor = "multi_thread")]
async fn base_reads_state() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    assert_eq!(base::head(&env.eng, &r.path).await.unwrap(), None);
    assert_eq!(base::current_branch(&env.eng, &r.path).await.unwrap().as_deref(), Some("main"));
    let c = r.commit("f", "x\n", "提交 one");
    r.git(&["checkout", "-q", "--detach"]);
    assert_eq!(base::repo_state(&env.eng, &r.path).await.unwrap(), gitcore::types::RepoState::Detached);
    let out = GitCmd::new(&env.eng, &r.path, "log").arg(format!("--format={}", base::LOG_FORMAT)).run_ok().await.unwrap();
    let log = base::parse_log(&r.path, &out.stdout);
    assert_eq!((log.len(), log[0].hash.as_str(), log[0].subject.as_str()), (1, c.as_str(), "提交 one"));
}

/// 用脚本冒充 git：真实进程的取消、管道行为才能稳定复现。
#[cfg(unix)]
fn fake_git(env: &TestEnv, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let p = env.root_dir().join("fake-git");
    // 参数以固定的 -c 选项开头，跳过它们得到子命令。
    std::fs::write(&p, format!("#!/bin/sh\nwhile [ \"$1\" = -c ]; do shift 2; done\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    env.eng.settings.patch(json!({"git": {"executable": p}})).unwrap();
}

async fn until(what: &str, f: impl Fn() -> bool) {
    for _ in 0..600 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out: {what}");
}

/// 后台启动一次可取消的 rpc。
fn start(env: &TestEnv, cmd: &'static str, args: Value) -> tokio::task::JoinHandle<Result<Value, RpcError>> {
    let eng = env.eng.clone();
    tokio::spawn(async move { gitcore::rpc::rpc(&eng, cmd, args).await })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn background_process_left_by_hook_does_not_block() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    // 输出超过管道容量，确认放弃等待时已写出的内容一个字节都不少。
    fake_git(&env, "sleep 60 & echo $! > \"$PWD/pid\"\nhead -c 300000 /dev/zero | tr '\\0' x\necho warn >&2\nexit 3");
    let out = tokio::time::timeout(Duration::from_secs(30), GitCmd::new(&env.eng, &r.path, "x").run()).await.expect("blocked by the background process").unwrap();
    assert_eq!((out.code, out.stdout.len(), out.stderr.as_str()), (3, 300_000, "warn\n"));
    let pid = r.read("pid");
    // 后台进程属于用户的钩子，不能顺手杀掉。
    assert!(std::process::Command::new("/bin/kill").arg(pid.trim()).status().unwrap().success());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn killed_git_leaves_only_foreign_locks() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    // 不理会中断，只能强杀；index.lock 由它打开着，config.lock 是别人留下的。
    fake_git(&env, "trap '' INT\nexec 9>.git/index.lock\necho ok > ready\nsleep 60");
    r.write(".git/config.lock", "");
    let h = start(&env, "stash.clear", json!({"root": r.path, "taskId": "t"}));
    until("git started", || r.exists("ready")).await;
    assert!(env.eng.cancel_task("t"));
    assert!(h.await.unwrap().unwrap_err().is_canceled());
    assert!(!r.exists(".git/index.lock"), "own lock is removed");
    assert!(r.exists(".git/config.lock"), "foreign lock is kept");
}

#[tokio::test(flavor = "multi_thread")]
async fn waiting_for_write_lock_can_be_canceled() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let held = env.eng.write_lock(&r.path).await.unwrap();
    let h = start(&env, "stash.clear", json!({"root": r.path, "taskId": "t"}));
    until("task registered", || env.eng.cancel_task("t")).await;
    let e = tokio::time::timeout(Duration::from_secs(20), h).await.expect("still waiting for the lock").unwrap().unwrap_err();
    assert!(e.is_canceled());
    drop(held);
    // 锁没有被取消的等待者占住。
    env.ok("stash.clear", json!({"root": r.path})).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn unanswered_interactions_can_be_fetched_later() {
    let env = TestEnv::new().await;
    let eng = env.eng.clone();
    let h = tokio::spawn(async move { eng.interact("secret", json!({"text": "?"})).await });
    until("asked", || !env.eng.pending_interactions().is_empty()).await;
    let list = env.ok("app.interactions", json!({})).await;
    assert_eq!(list, json!(env.events_named("interaction")));
    assert_eq!((&list[0]["kind"], &list[0]["payload"]["text"]), (&json!("secret"), &json!("?")));
    env.ok("app.respond", json!({"id": list[0]["id"], "value": {"value": "x"}})).await;
    assert_eq!(h.await.unwrap().unwrap()["value"], "x");
    assert_eq!(env.ok("app.interactions", json!({})).await, json!([]));
}

/// 测试通过的 git 与实际执行的必须是同一个程序。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn configured_git_directory_is_usable() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let bin = env.root_dir().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::os::unix::fs::symlink(gitcore::platform::detect_git(), bin.join("git")).unwrap();
    assert_eq!(env.ok("app.testGit", json!({"path": bin})).await["ok"], true);
    env.ok("app.patchSettings", json!({"patch": {"git": {"executable": bin}}})).await;
    env.ok("project.open", json!({"path": r.path})).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_do_not_expose_passwords() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "x", "one");
    r.git(&["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", r.head())]);
    r.write(".gitmodules", "[submodule \"sub\"]\n\tpath = sub\n\turl = http://bob:S3cret@127.0.0.1:1/x.git\n");
    let e = env.rpc("submodule.update", json!({"root": r.path, "init": true, "recursive": false})).await.unwrap_err();
    let text = serde_json::to_string(&e).unwrap();
    assert!(text.contains("127.0.0.1:1/x.git") && !text.contains("S3cret"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn undecodable_file_cannot_be_saved() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let bytes = b"\xEF\xBB\xBFhead\n\xD6\xD0\xCE\xC4\nlast\n";
    std::fs::write(r.path.join("f.csv"), bytes).unwrap();
    let c = env.ok("content.load", json!({"ref": {"kind": "worktree", "root": r.path, "path": "f.csv"}})).await;
    assert_eq!(c["lossy"], true);
    let text = c["text"].as_str().unwrap().replace("last", "LAST");
    let args = json!({"file": {"root": r.path, "path": "f.csv"}, "text": text, "encoding": c["encoding"], "bom": c["bom"], "eol": c["eol"], "expectedHash": c["hash"]});
    assert_eq!(env.rpc("content.save", args).await.unwrap_err().code, "lossyText");
    assert_eq!(std::fs::read(r.path.join("f.csv")).unwrap(), bytes);
}

/// 应用自己保存的数据：路径，以及内容写坏或读不到时会去改写它的命令。
#[cfg(unix)]
fn stored_data(env: &TestEnv, r: &TestRepo, project: &str) -> Vec<(std::path::PathBuf, &'static str, Value)> {
    let data = env.dir.path().join("data");
    let own = data.join("projects").join(project);
    vec![
        (data.join("settings.json"), "app.patchSettings", json!({"patch": {"git": {"updateMethod": "rebase"}}})),
        (data.join("recent.json"), "app.removeRecent", json!({"path": "/none"})),
        (data.join("trusted.json"), "project.trustConfig", json!({"repositories": [{"root": r.path, "fingerprint": "f"}]})),
        (own.join("commit-history.json"), "commit.saveMessage", json!({"project": project, "message": "new"})),
        (own.join("favorites.json"), "repo.setFavorite", json!({"root": r.path, "kind": "local", "name": "dev", "favorite": true})),
        (own.join("project.json"), "project.init", json!({"path": r.path})),
    ]
}

#[cfg(unix)]
async fn engine_over(env: &TestEnv, r: &TestRepo) -> Arc<gitcore::Engine> {
    let o = gitcore::EngineOptions { data_dir: env.dir.path().join("data"), helper_exe: common::helper_exe(), sink: Arc::new(|_| {}) };
    let eng = gitcore::Engine::new(o).await.unwrap();
    eng.register_project(&r.path, vec![r.path.clone()]);
    eng
}

/// 读取失败不等于没有数据：当成空的再写回去就抹掉了用户的数据。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_data_is_not_overwritten() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "one");
    let p = env.open(&[&r]);
    for (file, cmd, args) in stored_data(&env, &r, &p.id) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let text = match file.file_name().unwrap().to_str().unwrap() {
            "settings.json" => json!({"ui": {"mine": 1}}),
            "recent.json" => json!([{"path": "/mine", "name": "mine", "lastOpened": 1}]),
            "trusted.json" => json!({"mine": ["1"]}),
            "commit-history.json" => json!({"messages": ["mine"]}),
            "favorites.json" => json!({"mine": {}}),
            _ => json!({"roots": ["/mine"]}),
        }
        .to_string();
        std::fs::write(&file, &text).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        let eng = engine_over(&env, &r).await;
        let e = gitcore::rpc::rpc(&eng, cmd, args.clone()).await;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "{cmd}");
        assert_eq!(e.unwrap_err().code, "dataUnreadable", "{cmd}");
        // 恢复可读后无需重启。
        gitcore::rpc::rpc(&eng, cmd, args).await.unwrap();
        assert!(std::fs::read_to_string(&file).unwrap().contains("mine"), "{cmd}");
        std::fs::remove_file(&file).unwrap();
    }
}

/// 设置读不到时要告诉用户，而不是以默认值静默启动。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_settings_are_reported() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let file = env.dir.path().join("data/settings.json");
    std::fs::write(&file, r#"{"ui":{"mine":1}}"#).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
    let eng = engine_over(&env, &r).await;
    let e = gitcore::rpc::rpc(&eng, "app.settings", json!({})).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.message.contains("settings.json")), ("dataUnreadable", true));
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(gitcore::rpc::rpc(&eng, "app.settings", json!({})).await.unwrap()["ui"]["mine"], 1);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn broken_data_is_backed_up_before_reset() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "one");
    let p = env.open(&[&r]);
    for (file, cmd, args) in stored_data(&env, &r, &p.id) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "{\"mine\": broken").unwrap();
        let eng = engine_over(&env, &r).await;
        gitcore::rpc::rpc(&eng, cmd, args).await.unwrap();
        assert_eq!(std::fs::read_to_string(file.with_extension("json.bak")).unwrap(), "{\"mine\": broken", "{cmd}");
        let _ = std::fs::remove_file(&file);
    }
}
