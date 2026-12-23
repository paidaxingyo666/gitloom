//! 搁置与补丁在异常情形下不丢内容：路径被占、撤回、取消、暂存区被锁、外来路径。
mod common;
use common::{TestEnv, TestRepo};
use gitcore::modules::preserve;
use gitcore::util::sha1_hex;
use serde_json::{json, Value};
use std::path::Path;

fn status(r: &TestRepo) -> String {
    r.git(&["-c", "core.quotepath=false", "status", "--porcelain", "-uall"])
}
fn item(r: &TestRepo, p: &str) -> Value {
    json!({"root": r.path, "path": p})
}
fn rm(r: &TestRepo, p: &str) {
    let p = r.path.join(p);
    if p.is_dir() { std::fs::remove_dir_all(p).unwrap() } else { std::fs::remove_file(p).unwrap() }
}
async fn shelves(env: &TestEnv, pid: &str) -> Vec<Value> {
    env.ok("shelf.list", json!({"project": pid})).await.as_array().unwrap().clone()
}
async fn apply(env: &TestEnv, pid: &str, text: &str) -> Value {
    let v = env.ok("patch.parse", json!({"project": pid, "text": text})).await;
    let files: Vec<Value> = v.as_array().unwrap().iter().map(|f| json!({"index": f["index"], "target": f["target"], "strip": f["strip"]})).collect();
    env.ok("patch.apply", json!({"project": pid, "text": text, "files": files})).await
}
/// 工作区从 `before` 变到现在的补丁；随后还原。
fn patch_of(r: &TestRepo) -> String {
    r.git(&["add", "-A"]);
    let t = r.git(&["diff", "--cached", "-M", "--binary", "HEAD"]) + "\n";
    r.git(&["reset", "-q", "--hard"]);
    t
}

/// 重命名后在旧路径新建文件、目录与文件互换：自动搁置须原样带上未跟踪的文件。
#[tokio::test(flavor = "multi_thread")]
async fn preserve_keeps_files_in_the_place_of_tracked_ones() {
    type Setup = fn(&TestRepo);
    let cases: [(&str, Setup); 9] = [
        ("旧路径上的新文件", |r| {
            r.git(&["mv", "a.txt", "b.txt"]);
            r.write("a.txt", "forward\n");
        }),
        ("旧路径上被忽略的文件", |r| {
            r.git(&["mv", "a.txt", "b.txt"]);
            r.write("a.txt", "forward\n");
            r.write(".git/info/exclude", "a.txt\n");
        }),
        ("目录换成文件", |r| {
            rm(r, "dir");
            r.write("dir", "plain\n");
        }),
        ("目录换成文件，均已暂存", |r| {
            rm(r, "dir");
            r.write("dir", "plain\n");
            r.git(&["add", "-A"]);
        }),
        ("文件换成目录", |r| {
            rm(r, "a.txt");
            r.write("a.txt/x/1", "one\n");
            r.write("a.txt/2.log", "ignored\n");
            r.write(".git/info/exclude", "*.log\n");
        }),
        ("文件换成目录，部分暂存", |r| {
            rm(r, "a.txt");
            r.write("a.txt/x/1", "one\n");
            r.git(&["add", "-A"]);
            r.write("a.txt/2", "two\n");
        }),
        ("文件移进同名目录", |r| {
            r.git(&["mv", "a.txt", "t"]);
            std::fs::create_dir(r.path.join("a.txt")).unwrap();
            r.git(&["mv", "t", "a.txt/a.txt"]);
        }),
        ("目录里的文件移到目录的位置", |r| {
            r.git(&["mv", "dir/f", "t"]);
            rm(r, "dir");
            r.git(&["mv", "t", "dir"]);
        }),
        ("新增后换成目录", |r| {
            r.write("new", "n\n");
            r.git(&["add", "new"]);
            rm(r, "new");
            r.write("new/x", "x\n");
        }),
    ];
    for (name, setup) in cases {
        let env = TestEnv::new().await;
        let r = env.repo("r");
        r.write("a.txt", "1\n2\n3\n4\n5\n");
        r.write("dir/f", "f\nf\nf\n");
        r.write("dir/g", "g\n");
        r.commit("other", "o\n", "init");
        r.git(&["checkout", "-qb", "next"]);
        r.commit("other", "o2\n", "next");
        r.git(&["checkout", "-q", "main"]);
        let p = env.open(&[&r]);
        setup(&r);
        r.write("other2", "u\n");
        let files = |r: &TestRepo| -> Vec<(String, String)> {
            let l = r.git(&["-c", "core.quotepath=false", "ls-files", "-co"]);
            let mut v: Vec<(String, String)> = l.lines().chain(["a.txt", "a.txt/2.log"]).filter(|p| r.path.join(p).is_file()).map(|p| (p.to_string(), r.read(p))).collect();
            v.sort();
            v.dedup();
            v
        };
        let before = (status(&r), files(&r));
        let saved = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap();
        assert_eq!((status(&r), r.read("a.txt")), ("?? other2".into(), "1\n2\n3\n4\n5\n".into()), "{name}");
        r.git(&["checkout", "-q", "next"]);
        r.git(&["checkout", "-q", "main"]);
        assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![], "{name}");
        assert_eq!((status(&r), files(&r)), before, "{name}");
        assert_eq!(shelves(&env, &p.id).await.len(), 0, "{name}");
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn preserve_keeps_symlink_in_the_place_of_a_directory() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("dir/f", "f\n");
    r.commit("real/f", "real\n", "init");
    env.open(&[&r]);
    rm(&r, "dir");
    std::os::unix::fs::symlink("real", r.path.join("dir")).unwrap();
    let before = status(&r);
    let saved = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap();
    assert_eq!((status(&r), r.read("dir/f"), r.read("real/f")), ("".into(), "f\n".into(), "real\n".into()));
    assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![]);
    assert_eq!((status(&r), std::fs::read_link(r.path.join("dir")).unwrap()), (before, "real".into()));
}

/// 目标分支也改了相关路径：放不回去的列出并留在搁置里。
#[tokio::test(flavor = "multi_thread")]
async fn occupying_file_that_cannot_return_stays_in_the_shelf() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n", "init");
    r.git(&["checkout", "-qb", "next"]);
    r.commit("a.txt", "2\n", "next");
    r.git(&["checkout", "-q", "main"]);
    let p = env.open(&[&r]);
    rm(&r, "a.txt");
    r.write("a.txt/x", "mine\n");
    let saved = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap();
    r.git(&["checkout", "-q", "next"]);
    let c = preserve::restore(&env.eng, saved).await.unwrap();
    assert_eq!((c.len(), c[0].index_only), (1, false));
    let mut files = c[0].files.clone();
    files.sort();
    assert_eq!((files, r.read("a.txt")), (vec!["a.txt".to_string(), "a.txt/x".into()], "2\n".into()));
    assert_eq!(shelves(&env, &p.id).await[0]["changes"].as_array().unwrap().len(), 2);
}

/// 保存不了的内容（嵌套仓库）或不会被保存的方式（git stash、手动搁置）：拒绝执行，工作区不动。
#[tokio::test(flavor = "multi_thread")]
async fn refuses_when_occupying_files_would_be_lost() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("dir/f", "f\n");
    r.commit("a.txt", "1\n", "init");
    let p = env.open(&[&r]);
    let clean = || r.git(&["reset", "-q", "--hard"]);

    rm(&r, "a.txt");
    r.write("a.txt/x", "mine\n");
    r.git(&["init", "-q", "a.txt/nested"]);
    let e = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap_err();
    assert_eq!((e.code.as_str(), r.read("a.txt/x").as_str(), shelves(&env, &p.id).await.len()), ("pathOccupied", "mine\n", 0));
    rm(&r, "a.txt/nested");

    let shelve = |items: Vec<Value>, keep: bool| json!({"project": p.id, "items": items, "description": "s", "keepLocal": keep});
    assert_eq!(env.rpc("shelf.create", shelve(vec![item(&r, "a.txt")], false)).await.unwrap_err().code, "pathOccupied");
    env.ok("shelf.create", shelve(vec![item(&r, "a.txt")], true)).await;
    assert_eq!(r.read("a.txt/x"), "mine\n");
    // 一起选中就没有问题。
    let id = env.ok("shelf.create", shelve(vec![item(&r, "a.txt"), item(&r, "a.txt/x")], false)).await["id"].clone();
    assert_eq!((status(&r), r.read("a.txt")), ("".into(), "1\n".into()));
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": true})).await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(2), &json!([])));
    assert_eq!((r.read("a.txt/x"), status(&r)), ("mine\n".into(), "D  a.txt\nA  a.txt/x".into()));
    clean();

    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": "stash"}})).unwrap();
    rm(&r, "dir");
    r.write("dir", "plain\n");
    assert_eq!(preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap_err().code, "pathOccupied");
    assert_eq!(env.rpc("stash.push", json!({"root": r.path})).await.unwrap_err().code, "pathOccupied");
    assert_eq!((r.read("dir"), r.git(&["stash", "list"])), ("plain\n".into(), "".into()));
    env.ok("stash.push", json!({"root": r.path, "includeUntracked": true})).await;
    r.git(&["stash", "pop", "-q"]);
    assert_eq!(r.read("dir"), "plain\n");
}

/// 目标分支改过同一文件时，与工作区不同的暂存内容另存为一份搁置并报告。
#[tokio::test(flavor = "multi_thread")]
async fn staged_content_that_cannot_return_is_kept_and_reported() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("b.txt", "b\n");
    r.commit("a.txt", "A\n", "init");
    r.git(&["checkout", "-qb", "next"]);
    r.write("b.txt", "b2\n");
    r.commit("a.txt", "C\n", "next");
    r.git(&["checkout", "-q", "main"]);
    let p = env.open(&[&r]);
    r.write("a.txt", "STAGED\n");
    r.git(&["add", "a.txt"]);
    r.write("a.txt", "A\n");
    let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "next", "mode": "smart"})).await;
    let c = &v["restoreConflicts"][0];
    assert_eq!((v["restoreConflicts"].as_array().unwrap().len(), &c["files"], &c["indexOnly"], &c["savedAs"], c.get("shelfId")), (1, &json!(["a.txt"]), &json!(true), &json!("shelf"), None), "{v}");
    assert_eq!((r.read("a.txt"), status(&r)), ("C\n".into(), "".into()));
    let l = shelves(&env, &p.id).await;
    assert_eq!((l.len(), l[0]["changes"].as_array().unwrap().len()), (1, 1));
    let id = l[0]["id"].as_str().unwrap();
    let load = |side: &'static str| gitcore::modules::shelf::load_content(&env.eng, &p.id, id, &r.path, "a.txt", side);
    assert_eq!((load("base").await.unwrap().unwrap(), load("patched").await.unwrap().unwrap()), (b"A\n".to_vec(), b"STAGED\n".to_vec()));
}

#[tokio::test(flavor = "multi_thread")]
async fn staged_content_equal_to_worktree_is_not_reported() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n2\n3\n4\n5\n", "init");
    r.git(&["checkout", "-qb", "next"]);
    r.commit("a.txt", "1!\n2\n3\n4\n5\n", "next");
    r.git(&["checkout", "-q", "main"]);
    let p = env.open(&[&r]);
    r.write("a.txt", "1\n2\n3\n4\n5!\n");
    r.git(&["add", "a.txt"]);
    let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "next", "mode": "smart"})).await;
    assert_eq!((&v["restoreConflicts"], r.read("a.txt"), shelves(&env, &p.id).await.len()), (&json!([]), "1!\n2\n3\n4\n5!\n".into(), 0));
}

/// 启用暂存区：取消搁置不能用旧的暂存内容覆盖之后新暂存的内容。
#[tokio::test(flavor = "multi_thread")]
async fn unshelve_does_not_replace_newer_staged_content() {
    let env = TestEnv::new().await;
    env.eng.settings.patch(json!({"git": {"stagingAreaEnabled": true}})).unwrap();
    let r = env.repo("r");
    r.commit("a.txt", "A\n", "init");
    let p = env.open(&[&r]);
    r.write("a.txt", "BB\n");
    r.git(&["add", "a.txt"]);
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "a.txt")], "description": "s"})).await["id"].clone();
    r.write("a.txt", "DD\n");
    r.git(&["add", "a.txt"]);
    r.write("a.txt", "A\n");
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false})).await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!(1), &json!("index"), &json!(["a.txt"])), "{v}");
    assert_eq!((r.git(&["show", ":a.txt"]), r.read("a.txt")), ("DD".into(), "BB\n".into()));
    // 新增的文件同理。
    r.git(&["reset", "-q", "--hard"]);
    r.write("n", "N\n");
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "n")], "description": "s"})).await["id"].clone();
    r.write("n", "STAGED\n");
    r.git(&["add", "n"]);
    r.write("n", "N\n");
    assert_eq!(env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false})).await["applied"], 1);
    assert_eq!((r.git(&["show", ":n"]), r.read("n")), ("STAGED".into(), "N\n".into()));
}

/// 新旧搁置位置其实是同一目录（大小写不同或经符号链接）。
#[tokio::test(flavor = "multi_thread")]
async fn moving_shelves_to_the_same_directory_keeps_them() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "a\n", "init");
    let p = env.open(&[&r]);
    r.write("a.txt", "one\n");
    env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "a.txt")], "description": "s"})).await;
    let set = |dir: std::path::PathBuf| env.rpc("shelf.setLocation", json!({"project": p.id, "dir": dir, "moveExisting": true}));
    let dir = env.root_dir().join("ShelfData");
    set(dir.clone()).await.unwrap();
    let mut same = vec![env.root_dir().join("shelfdata")];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&dir, env.root_dir().join("link")).unwrap();
        same.push(env.root_dir().join("link"));
    }
    same.push(dir.clone());
    for d in same {
        // 区分大小写的文件系统上第一个是另一个目录，会正常移动。
        set(d.clone()).await.unwrap();
        assert_eq!(shelves(&env, &p.id).await.len(), 1, "{d:?}");
    }
    // 目标里已有同名但内容不同的搁置：两份都保留。
    let other = env.root_dir().join("other");
    env.ok("shelf.setLocation", json!({"project": p.id, "dir": other, "moveExisting": false})).await;
    let at = env.ok("shelf.location", json!({"project": p.id})).await["current"].as_str().unwrap().to_string();
    let from = dir.join(Path::new(&at).file_name().unwrap());
    let id = std::fs::read_dir(&from).unwrap().next().unwrap().unwrap().file_name();
    std::fs::create_dir_all(Path::new(&at).join(&id)).unwrap();
    for f in std::fs::read_dir(from.join(&id)).unwrap().flatten() {
        std::fs::copy(f.path(), Path::new(&at).join(&id).join(f.file_name())).unwrap();
    }
    env.ok("shelf.rename", json!({"project": p.id, "id": id.to_str().unwrap(), "description": "changed"})).await;
    set(dir).await.unwrap();
    let mut names: Vec<String> = shelves(&env, &p.id).await.iter().map(|l| l["description"].as_str().unwrap().to_string()).collect();
    names.sort();
    assert_eq!(names, ["changed", "s"]);
}

// ---------- 撤回 ----------

/// a.txt 可以应用，b.txt 会冲突。返回应用结果。
async fn partly_applied(env: &TestEnv, r: &TestRepo) -> (String, Value) {
    r.write("sub/a.txt", "a\n");
    r.commit("b.txt", "b\n", "init");
    r.write("sub/a.txt", "a2\n");
    r.write("b.txt", "b2\n");
    r.write("sub/n.txt", "new\n");
    let text = patch_of(r);
    r.write("b.txt", "mine\n");
    let p = env.open(&[r]);
    let v = apply(env, &p.id, &text).await;
    assert_eq!((&v["applied"], &v["conflicts"][0]["path"]), (&json!(2), &json!("b.txt")), "{v}");
    (p.id.clone(), v["snapshot"].clone())
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_leaves_later_edits() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let (pid, snapshot) = partly_applied(&env, &r).await;
    r.write("sub/a.txt", "a2\nLATER\n");
    r.write("b.txt", "mine\nlater\n");
    let v = env.ok("patch.rollback", json!({"project": pid, "snapshot": snapshot})).await;
    // b.txt 没有被补丁改过，与撤回无关。
    assert_eq!(v["skipped"], json!([{"root": r.path, "path": "sub/a.txt"}]));
    assert_eq!((r.read("sub/a.txt"), r.read("b.txt"), r.exists("sub/n.txt")), ("a2\nLATER\n".into(), "mine\nlater\n".into(), false));
}

/// 合并界面写入的内容属于本次应用，要一起撤回；写入后又改过的除外。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_includes_merged_files() {
    for later in [false, true] {
        let env = TestEnv::new().await;
        let r = env.repo("r");
        let (pid, snapshot) = partly_applied(&env, &r).await;
        let written = json!([{"root": r.path, "path": "b.txt", "hash": sha1_hex(b"merged\n")}]);
        r.write("b.txt", if later { "merged\nlater\n" } else { "merged\n" });
        let v = env.ok("patch.rollback", json!({"project": pid, "snapshot": snapshot, "written": written})).await;
        assert_eq!(v["skipped"].as_array().unwrap().len(), usize::from(later));
        assert_eq!((r.read("b.txt").as_str(), r.read("sub/a.txt")), (if later { "merged\nlater\n" } else { "mine\n" }, "a\n".into()));
    }
}

/// 应用后又暂存的内容不能被撤回时的暂存区恢复抹掉。
#[tokio::test(flavor = "multi_thread")]
async fn rollback_leaves_later_staging() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let (pid, snapshot) = partly_applied(&env, &r).await;
    r.write("sub/n.txt", "staged later\n");
    r.git(&["add", "sub/n.txt"]);
    r.write("sub/n.txt", "new\n");
    let v = env.ok("patch.rollback", json!({"project": pid, "snapshot": snapshot})).await;
    assert_eq!(v["skipped"], json!([{"root": r.path, "path": "sub/n.txt"}]));
    assert_eq!((r.git(&["show", ":sub/n.txt"]), r.read("sub/a.txt")), ("staged later".into(), "a\n".into()));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn failed_rollback_can_be_retried() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let (pid, snapshot) = partly_applied(&env, &r).await;
    let mode = |m: u32| std::fs::set_permissions(r.path.join("sub"), std::fs::Permissions::from_mode(m)).unwrap();
    let args = json!({"project": pid, "snapshot": snapshot});
    mode(0o555);
    let first = env.rpc("patch.rollback", args.clone()).await;
    mode(0o755);
    let files = first.unwrap_err().details.unwrap()["files"].clone();
    assert!(files.as_array().unwrap().iter().any(|f| f["path"] == "sub/n.txt"), "{files}");
    // 暂存区被占用时同样可以重试。
    std::fs::write(r.path.join(".git/index.lock"), "").unwrap();
    assert!(env.rpc("patch.rollback", args.clone()).await.is_err());
    std::fs::remove_file(r.path.join(".git/index.lock")).unwrap();
    env.ok("patch.rollback", args.clone()).await;
    assert_eq!((r.read("sub/a.txt"), status(&r)), ("a\n".into(), " M b.txt".into()));
    assert_eq!(env.rpc("patch.rollback", args).await.unwrap_err().code, "notFound");
}

/// 应用途中取消：已写入的全部撤回。
#[tokio::test(flavor = "multi_thread")]
async fn canceled_apply_is_undone() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    // 重命名每个都要启动 git，留出足够的时间在中途取消。
    r.write("0", "1\n");
    (0..60).for_each(|i| r.write(&format!("d/{i}.txt"), &format!("{i}\n{i}\n{i}\n")));
    r.commit("x", "x\n", "init");
    r.write("0", "2\n");
    r.git(&["mv", "d", "e"]);
    let text = patch_of(&r);
    let p = env.open(&[&r]);
    let files: Vec<Value> = {
        let v = env.ok("patch.parse", json!({"project": p.id, "text": text})).await;
        v.as_array().unwrap().iter().map(|f| json!({"index": f["index"], "target": f["target"], "strip": f["strip"]})).collect()
    };
    assert_eq!((files.len(), &files[0]["target"]["path"]), (61, &json!("0")));
    let (eng, f) = (env.eng.clone(), r.path.join("0"));
    // 第一个文件一写入就取消。
    let watch = std::thread::spawn(move || {
        while std::fs::read(&f).unwrap_or_default() != b"2\n" {
            std::thread::yield_now();
        }
        assert!(eng.cancel_task("t"));
    });
    let e = env.rpc("patch.apply", json!({"project": p.id, "text": text, "files": files, "taskId": "t"})).await;
    watch.join().unwrap();
    assert_eq!((e.unwrap_err().code.as_str(), status(&r).as_str()), ("canceled", ""));
}

/// 暂存区被其他 git 进程占用。
#[tokio::test(flavor = "multi_thread")]
async fn locked_index_is_reported_when_applying() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write(".gitignore", "*.log\n");
    r.commit("a.txt", "1\n2\n3\n4\n5\n", "init");
    r.git(&["mv", "a.txt", "z.txt"]);
    r.write("run.sh", "#!/bin/sh\n");
    r.git(&["add", "run.sh"]);
    r.git(&["update-index", "--chmod=+x", "run.sh"]);
    let text = r.git(&["diff", "--cached", "-M", "HEAD"]) + "\n";
    r.git(&["reset", "-q", "--hard"]);
    let p = env.open(&[&r]);
    std::fs::write(r.path.join(".git/index.lock"), "").unwrap();
    let v = apply(&env, &p.id, &text).await;
    std::fs::remove_file(r.path.join(".git/index.lock")).unwrap();
    let find = |f: &str| v["errors"].as_array().unwrap().iter().find(|e| e["files"][0] == f).map(|e| e["reason"].as_str().unwrap().to_string());
    assert_eq!((v["applied"].as_u64(), find("run.sh").as_deref()), (Some(1), Some("index")), "{v}");
    assert!(find("a.txt").is_some_and(|r| r != "index"), "{v}");
    assert!(r.exists("a.txt") && !r.exists("z.txt") && r.exists("run.sh"));
    env.ok("patch.rollback", json!({"project": p.id, "snapshot": v["snapshot"]})).await;
    assert_eq!(status(&r), "");
    // 未跟踪的文件仍可直接改名；被忽略的新文件不算出错。
    r.write("u.txt", "1\n2\n3\n");
    let text = "diff --git a/u.txt b/w.txt\nsimilarity index 100%\nrename from u.txt\nrename to w.txt\ndiff --git a/x.log b/x.log\nnew file mode 100644\n--- /dev/null\n+++ b/x.log\n@@ -0,0 +1 @@\n+x\n";
    let v = apply(&env, &p.id, text).await;
    assert_eq!((&v["applied"], &v["errors"], status(&r)), (&json!(2), &json!([]), "?? w.txt".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn new_crlf_file_without_final_newline() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("x", "x\n", "init");
    r.write("n", "a\r\nb");
    r.write("lf", "a\nb");
    r.write("one", "a");
    let text = patch_of(&r);
    let p = env.open(&[&r]);
    assert_eq!(apply(&env, &p.id, &text).await["applied"], 3);
    assert_eq!((r.read("n"), r.read("lf"), r.read("one")), ("a\r\nb".into(), "a\nb".into(), "a".into()));
}

/// HFS+ 忽略的不可见字符不能绕过 `.git` 检查。
#[tokio::test(flavor = "multi_thread")]
async fn invisible_characters_do_not_hide_dotgit() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("x", "x\n", "init");
    let p = env.open(&[&r]);
    let path = ".g\u{200c}it/hooks/pre-commit";
    let text = format!("diff --git a/{path} b/{path}\nnew file mode 100755\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1 @@\n+x\n");
    let v = env.ok("patch.apply", json!({"project": p.id, "text": text, "files": [{"index": 0, "target": {"root": r.path, "path": path}, "strip": 0}]})).await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"]), (&json!(0), &json!("unsafePath")));
    let f = env.root_dir().join("evil.patch");
    std::fs::write(&f, &text).unwrap();
    let v = env.ok("shelf.import", json!({"project": p.id, "paths": [f]})).await;
    assert_eq!((v["ids"].as_array().unwrap().len(), v["errors"].as_array().unwrap().len()), (0, 1));
    assert!(!r.path.join(".g\u{200c}it").exists());
}

/// 深目录下的数百个文件：命令行不能按个数分批。
#[tokio::test(flavor = "multi_thread")]
async fn many_long_paths() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("x", "x\n", "init");
    let dir = ["module-with-a-rather-long-name"; 6].join("/");
    let names: Vec<String> = (0..250).map(|i| format!("{dir}/File{i}.java")).collect();
    names.iter().for_each(|n| r.write(n, "1\n"));
    let text = patch_of(&r);
    let p = env.open(&[&r]);
    assert_eq!(apply(&env, &p.id, &text).await["applied"], 250);
    env.ok("shelf.create", json!({"project": p.id, "items": names.iter().map(|n| item(&r, n)).collect::<Vec<_>>(), "description": "s"})).await;
    assert_eq!(status(&r), "");
    let longest = env.ok("app.console", json!({})).await.as_array().unwrap().iter().map(|c| c.to_string().len()).max().unwrap();
    assert!(longest < 30_000, "{longest}");
}

/// 部分搁置：没有选中的行保持原字节，包括另一种编码的行和无法解码的行。
#[tokio::test(flavor = "multi_thread")]
async fn partial_shelf_keeps_other_bytes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let gbk = encoding_rs::GBK.encode("int a;\n// 这是一行中文注释\nint b;\nint c;\n").0.into_owned();
    let odd = b"\xEF\xBB\xBFa\n\xD6\xD0\xCE\xC4\nb\nc\n".to_vec();
    std::fs::write(r.path.join("g.c"), &gbk).unwrap();
    std::fs::write(r.path.join("odd"), &odd).unwrap();
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "base"]);
    let p = env.open(&[&r]);
    let works = [("g.c", "int A;\n// 这是一行中文注释\nint b;\nint c;\n".as_bytes().to_vec(), 0), ("odd", b"\xEF\xBB\xBFA\n\xD6\xD0\xCE\xC4\nb\nC\n".to_vec(), 0)];
    let items: Vec<Value> = works
        .iter()
        .map(|(f, b, line)| {
            std::fs::write(r.path.join(f), b).unwrap();
            json!({"root": r.path, "path": f, "selection": {"base": [[line, line + 1]], "work": [[line, line + 1]], "workHash": sha1_hex(b)}})
        })
        .collect();
    let id = env.ok("shelf.create", json!({"project": p.id, "items": items, "description": "s"})).await["id"].as_str().unwrap().to_string();
    let shelved = |f: &str| std::fs::read(env.dir.path().join("data/projects").join(&p.id).join("shelf").join(&id).join(f)).unwrap();
    // 搁置内容 = 基准 + 选中的行。
    assert_eq!(shelved("0.patched"), encoding_rs::GBK.encode("int A;\n// 这是一行中文注释\nint b;\nint c;\n").0.into_owned());
    assert_eq!(shelved("1.patched"), b"\xEF\xBB\xBFA\n\xD6\xD0\xCE\xC4\nb\nc\n");
    assert_eq!(std::fs::read(r.path.join("odd")).unwrap(), b"\xEF\xBB\xBFa\n\xD6\xD0\xCE\xC4\nb\nC\n");
}

/// 换行或编码不一致时要解码后合并：任一侧无法还原就报错，工作区一个字节都不动。
#[tokio::test(flavor = "multi_thread")]
async fn unshelve_does_not_rewrite_undecodable_bytes() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let odd = |t: &str| [b"\xEF\xBB\xBF\xD6\xD0\xCE\xC4\n".as_slice(), t.as_bytes()].concat();
    let write = |b: &[u8]| std::fs::write(r.path.join("f"), b).unwrap();
    write(&odd("1\n2\n3\n4\n5\n"));
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "base"]);
    let p = env.open(&[&r]);
    write(&odd("1!\n2\n3\n4\n5\n"));
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "f")], "description": "s"})).await["id"].clone();
    let local = [b"\xEF\xBB\xBF\xD6\xD0\xCE\xC4\r\n".as_slice(), b"1\r\n2\r\n3\r\n4\r\n5!\r\n"].concat();
    write(&local);
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": true})).await;
    assert_eq!(std::fs::read(r.path.join("f")).unwrap(), local);
    assert_eq!((&v["applied"], &v["conflicts"], &v["errors"][0]["reason"]), (&json!(0), &json!([]), &json!("encoding")), "{v}");
}

/// 混合换行的文件：合并与应用导入的补丁都只改动涉及的行。
#[tokio::test(flavor = "multi_thread")]
async fn unshelve_keeps_mixed_line_endings() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let p = env.open(&[&r]);
    r.commit("f", "other\n", "base");
    let patch = env.root_dir().join("x.patch");
    std::fs::write(&patch, "--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n 1\n-2\n+2!\n 3\n 4\n").unwrap();
    let id = env.ok("shelf.import", json!({"project": p.id, "paths": [patch]})).await["ids"][0].clone();
    r.write("f", "1\r\n2\n3\r\n4\n");
    let v = env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": true})).await;
    assert_eq!((v["applied"].clone(), r.read("f")), (json!(1), "1\r\n2!\n3\r\n4\n".to_string()), "{v}");

    // 本地是 GBK 混合换行，搁置里是 UTF-8。
    let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
    r.commit("g", "一二三四五六七八\n2\n3\n4\n5\n", "g");
    r.write("g", "一二三四五六七八\n2\n3\n4\n中文改动\n");
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "g")], "description": "s"})).await["id"].clone();
    std::fs::write(r.path.join("g"), gbk("一二三四五六七八\r\n2\n3!\r\n4\n5\n")).unwrap();
    env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": true})).await;
    let now = std::fs::read(r.path.join("g")).unwrap();
    assert!(std::str::from_utf8(&now).is_err() && !encoding_rs::GBK.decode(&now).2, "{now:?}");
}

/// 保存记录读不到时不能开始操作，否则改动已被收走却没有记下是为谁保存的。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_saved_changes_stop_the_operation() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "one");
    r.commit("g", "1\n", "two");
    let c = r.commit("f", "2\n", "three");
    r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    r.write("f", "local\n");
    env.open(&[&r]);
    let file = r.path.join(".git/gitloom/saved-changes.json");
    let old = r#"[{"operation":"merge","time":1,"saved":[]}]"#;
    r.write(".git/gitloom/saved-changes.json", old);
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
    let e = env.rpc("pick.start", json!({"root": r.path, "commits": [c], "saveChanges": true})).await;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), old);
    assert_eq!(e.unwrap_err().code, "dataUnreadable");
    assert_eq!((r.read("f"), status(&r)), ("local\n".to_string(), " M f".to_string()));
}

/// 回滚失败时文件原样留在磁盘上，不能再去检出只差大小写的旧名；别的仓库失败也不影响已回滚的仓库恢复旧名。
#[tokio::test(flavor = "multi_thread")]
async fn failed_rollback_does_not_restore_case_only_rename() {
    let env = TestEnv::new().await;
    let (a, b) = (env.repo("a"), env.repo("b"));
    let p = env.open(&[&a, &b]);
    for r in [&a, &b] {
        r.commit("d/readme.md", "1\n2\n3\n", "base");
        r.git(&["mv", "d/readme.md", "d/tmp"]);
        r.git(&["mv", "d/tmp", "d/README.md"]);
        r.write("d/README.md", "1\n2\n3!\n");
    }
    let names = |r: &TestRepo| std::fs::read_dir(r.path.join("d")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();
    let lock = b.path.join(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    let items: Vec<Value> = [&a, &b].iter().map(|r| json!({"root": r.path, "path": "d/README.md", "oldPath": "d/readme.md"})).collect();
    let v = env.rpc("shelf.create", json!({"project": p.id, "items": items, "description": "s"})).await;
    std::fs::remove_file(&lock).unwrap();
    let errors = v.unwrap_err().details.unwrap()["errors"].clone();
    assert_eq!((names(&b), b.read("d/README.md")), (vec!["README.md".to_string()], "1\n2\n3!\n".to_string()));
    assert!(errors.as_array().unwrap().iter().all(|e| e["root"] == json!(b.path)), "{errors}");
    assert_eq!((names(&a), a.read("d/readme.md")), (vec!["readme.md".to_string()], "1\n2\n3\n".to_string()));
}

/// 搁置位置的配置或某个搁置读不到时，不能悄悄换用默认位置，也不能漏掉它就切换过去。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_shelf_location_and_entries() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "base");
    let p = env.open(&[&r]);
    let own = env.root_dir().join("own");
    env.ok("shelf.setLocation", json!({"project": p.id, "dir": own, "moveExisting": false})).await;
    r.write("f", "2\n");
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [item(&r, "f")], "description": "s"})).await["id"].as_str().unwrap().to_string();
    let mode = |f: &std::path::Path, m| std::fs::set_permissions(f, std::fs::Permissions::from_mode(m)).unwrap();

    let config = env.dir.path().join("data/projects").join(&p.id).join("shelf-location");
    mode(&config, 0o000);
    let e = env.rpc("shelf.list", json!({"project": p.id})).await;
    mode(&config, 0o600);
    assert_eq!(e.unwrap_err().code, "dataUnreadable");

    let at = std::path::PathBuf::from(env.ok("shelf.location", json!({"project": p.id})).await["current"].as_str().unwrap());
    let meta = std::fs::read_dir(at.join(&id)).unwrap().map(|e| e.unwrap().path()).find(|f| f.extension().is_some_and(|x| x == "json")).unwrap();
    std::fs::write(at.join(".DS_Store"), "x").unwrap();
    mode(&meta, 0o000);
    let e = env.rpc("shelf.setLocation", json!({"project": p.id, "dir": null, "moveExisting": true})).await;
    mode(&meta, 0o600);
    assert_eq!(e.unwrap_err().code, "io");
    env.ok("shelf.setLocation", json!({"project": p.id, "dir": null, "moveExisting": true})).await;
    assert_eq!(env.ok("shelf.list", json!({"project": p.id})).await[0]["id"], json!(id));
}

/// 智能签出、变基因自动保存失败而停下时，要带上挡路的文件，界面才能说明原因。
#[tokio::test(flavor = "multi_thread")]
async fn save_failures_name_the_files_in_the_way() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n", "init");
    r.git(&["checkout", "-qb", "next"]);
    r.commit("a.txt", "2\n", "next");
    r.git(&["checkout", "-q", "main"]);
    r.commit("b.txt", "b\n", "main");
    env.open(&[&r]);
    rm(&r, "a.txt");
    r.write("a.txt/x", "mine\n");
    r.git(&["init", "-q", "a.txt/nested"]);
    let v = env.ok("branch.checkout", json!({"roots": [r.path], "ref": "next", "mode": "smart"})).await;
    let e = &v["errors"][0];
    assert_eq!(e["reason"], "saveFailed", "{v}");
    assert!(e["files"].as_array().is_some_and(|f| !f.is_empty()), "{v}");
    let e = env.rpc("rebase.start", json!({"root": r.path, "options": {"upstream": "next"}, "saveChanges": true})).await.unwrap_err();
    assert_eq!(e.code, "saveFailed");
    assert!(e.details.is_some_and(|d| d["files"].as_array().is_some_and(|f| !f.is_empty())));
    assert_eq!(r.read("a.txt/x"), "mine\n");
}

// ---------- 暂存内容与搁置库 ----------

/// 旧路径上另外暂存的内容不能随重命名一起移除。
#[tokio::test(flavor = "multi_thread")]
async fn unshelving_a_rename_keeps_content_staged_at_the_old_path() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("old.txt", "1\n2\n3\n", "init");
    let p = env.open(&[&r]);
    r.git(&["mv", "old.txt", "new.txt"]);
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [{"root": r.path, "path": "new.txt", "oldPath": "old.txt"}], "description": "s"})).await["id"].clone();
    let unshelve = || env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false}));
    r.write("old.txt", "B staged\n");
    r.git(&["add", "old.txt"]);
    r.write("old.txt", "1\n2\n3\n");
    let v = unshelve().await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!(1), &json!("index"), &json!(["new.txt"])), "{v}");
    assert_eq!((r.git(&["show", ":old.txt"]), r.read("new.txt"), r.exists("old.txt")), ("B staged".into(), "1\n2\n3\n".into(), false));
    // 暂存内容与工作区相同时已随工作区合并进新文件，照常移除。
    r.git(&["rm", "-q", "--cached", "new.txt"]);
    rm(&r, "new.txt");
    r.git(&["reset", "-q", "--hard"]);
    r.write("old.txt", "1\n2\n3!\n");
    r.git(&["add", "old.txt"]);
    let v = unshelve().await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(1), &json!([])), "{v}");
    assert_eq!((r.git(&["ls-files"]), r.read("new.txt")), ("new.txt".into(), "1\n2\n3!\n".into()));
}

/// 自动保存清理工作区时暂存区被锁住，恢复时暂存内容也写不回去：搁置是它唯一的副本，不能删除。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn failed_save_keeps_the_shelf_when_staged_content_is_not_restored() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("m", "1\n", "init");
    let p = env.open(&[&r]);
    r.write("m", "2\n");
    r.write("n", "STAGED\n");
    r.git(&["add", "n"]);
    r.write("n", "WORK\n");
    // n 一从暂存区移除就锁住暂存区，模拟别的 git 进程恰好在此时占用。
    let hook = r.path.join(".git/hooks/post-index-change");
    r.write(".git/hooks/post-index-change", "#!/bin/sh\ngit ls-files --error-unmatch n >/dev/null 2>&1 || touch .git/index.lock\n");
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let e = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap_err();
    std::fs::remove_file(&hook).unwrap();
    std::fs::remove_file(r.path.join(".git/index.lock")).unwrap();
    assert_eq!((r.read("n"), r.read("m"), status(&r)), ("WORK\n".into(), "2\n".into(), " M m\n?? n".into()));
    let l = shelves(&env, &p.id).await;
    assert_eq!(l.len(), 1, "{e:?}");
    assert!(e.message.contains(l[0]["description"].as_str().unwrap()), "{}", e.message);
    // 默认设置下取消搁置即可找回。
    env.ok("shelf.unshelve", json!({"project": p.id, "id": l[0]["id"], "removeApplied": true})).await;
    assert_eq!((r.git(&["show", ":n"]), r.read("n"), r.read("m")), ("STAGED".into(), "WORK\n".into(), "2\n".into()));
}

/// 未启用暂存区时搁置会连暂存区一起回滚，与工作区不同的暂存内容也要保存；还不回去就另存一份。
#[tokio::test(flavor = "multi_thread")]
async fn shelving_keeps_staged_content_without_the_staging_area() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("g", "g\n");
    r.commit("f", "A\n", "init");
    let p = env.open(&[&r]);
    let edit = || {
        for f in ["f", "n"] {
            r.write(f, "B\n");
            r.git(&["add", f]);
            r.write(f, "C\n");
        }
        r.write("g", "g2\n");
        r.git(&["add", "g"]);
    };
    let shelve = |items: Value| env.ok("shelf.create", json!({"project": p.id, "items": items, "description": "s"}));
    let unshelve = |id: Value| env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": true}));
    let all = json!([item(&r, "f"), item(&r, "n"), item(&r, "g")]);
    edit();
    let id = shelve(all.clone()).await["id"].clone();
    assert_eq!(status(&r), "");
    let v = unshelve(id).await;
    assert_eq!((&v["applied"], &v["errors"]), (&json!(3), &json!([])), "{v}");
    assert_eq!((r.git(&["show", ":f"]), r.git(&["show", ":n"]), r.read("f"), r.read("n")), ("B".into(), "B".into(), "C\n".into(), "C\n".into()));
    // 没有独立暂存内容的文件仍按默认方式，只恢复工作区。
    assert_eq!(status(&r), "MM f\n M g\nAM n");

    // 选中新文件的全部行等于搁置整个文件，暂存内容同样要带上。
    let c = sha1_hex(b"C\n");
    let id = shelve(json!([{"root": r.path, "path": "n", "selection": {"base": [], "work": [[0, 1]], "workHash": c}}])).await["id"].clone();
    assert_eq!(status(&r), "MM f\n M g");
    unshelve(id).await;
    assert_eq!((r.git(&["show", ":n"]), r.read("n")), ("B".into(), "C\n".into()));

    // 二进制文件忽略行选择，按整个文件搁置。
    r.write("f", "C\0\n");
    let id = shelve(json!([{"root": r.path, "path": "f", "selection": {"base": [[0, 1]], "work": [[0, 1]], "workHash": sha1_hex(b"C\0\n")}}])).await["id"].clone();
    assert_eq!(status(&r), " M g\nAM n");
    unshelve(id).await;
    assert_eq!((r.git(&["show", ":f"]), r.read("f")), ("B".into(), "C\0\n".into()));

    // HEAD 变了，旧的暂存内容还不回去：报告并另存，只存一次。
    r.git(&["reset", "-q", "--hard"]);
    edit();
    let id = shelve(json!([item(&r, "f")])).await["id"].clone();
    r.git(&["reset", "-q", "--hard"]);
    r.commit("f", "C\n", "other");
    let before = shelves(&env, &p.id).await.len();
    let again = || env.ok("shelf.unshelve", json!({"project": p.id, "id": id, "removeApplied": false}));
    let v = again().await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!(1), &json!("index"), &json!(["f"])), "{v}");
    again().await;
    let l = shelves(&env, &p.id).await;
    assert_eq!(l.len(), before + 1);
    let kept = l.iter().find(|x| x["description"] == "s (index)").unwrap();
    let b = gitcore::modules::shelf::load_content(&env.eng, &p.id, kept["id"].as_str().unwrap(), &r.path, "f", "patched").await.unwrap().unwrap();
    assert_eq!(b, b"B\n");
}

/// 相邻两行分属两个变更列表，只搁置其中一个。
#[tokio::test(flavor = "multi_thread")]
async fn shelving_one_of_two_adjacent_parts_keeps_line_order() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "a\nb\nz\n", "init");
    let p = env.open(&[&r]);
    r.write("f", "A\nB\nz\n");
    let y = env.ok("changes.createList", json!({"project": p.id, "name": "Y", "comment": "", "active": false})).await["id"].clone();
    env.ok("changes.moveHunks", json!({"project": p.id, "file": item(&r, "f"), "hunks": [{"base": [0, 1], "work": [0, 1]}], "to": y})).await;
    let sel = json!({"base": [[0, 1]], "work": [[0, 1]], "workHash": sha1_hex(b"A\nB\nz\n")});
    let id = env.ok("shelf.create", json!({"project": p.id, "items": [{"root": r.path, "path": "f", "selection": sel}], "description": "s"})).await["id"].clone();
    let b = gitcore::modules::shelf::load_content(&env.eng, &p.id, id.as_str().unwrap(), &r.path, "f", "patched").await.unwrap().unwrap();
    assert_eq!((String::from_utf8(b).unwrap(), r.read("f")), ("A\nb\nz\n".into(), "a\nB\nz\n".into()));
}

/// 搁置库里出现别的目录时，不能当成中途崩溃的残留删掉；也不允许把新位置设在旧库里面。
#[tokio::test(flavor = "multi_thread")]
async fn purge_only_removes_unfinished_shelves() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "init");
    let p = env.open(&[&r]);
    let own = env.root_dir().join("own");
    let set = |d: &Path| env.rpc("shelf.setLocation", json!({"project": p.id, "dir": d, "moveExisting": false}));
    set(&own).await.unwrap();
    let at = std::path::PathBuf::from(env.ok("shelf.location", json!({"project": p.id})).await["current"].as_str().unwrap());
    for d in [at.clone(), at.join("a/b")] {
        assert_eq!(set(&d).await.unwrap_err().code, "invalidArgs", "{d:?}");
    }
    assert_eq!(std::fs::read_dir(&at).unwrap().count(), 0);

    let nested = at.join(at.file_name().unwrap());
    let dead = [at.join("1700000000000-0a1b2c3d"), at.join("1700000000000-0a1b2c3d-00ff")];
    let keep = [nested.join("1700000000000-0a1b2c3d"), at.join("photos"), at.join("1700000000000-photos12")];
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(25 * 3600);
    for d in dead.iter().chain(&keep).chain([&nested]) {
        std::fs::create_dir_all(d).unwrap();
        std::fs::write(d.join("0.base"), "x").unwrap();
    }
    for d in dead.iter().chain(&keep).chain([&nested]) {
        let mut o = std::fs::OpenOptions::new();
        o.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_WRITE_ATTRIBUTES 与 FILE_FLAG_BACKUP_SEMANTICS：Windows 上改目录时间所需。
            o.access_mode(0x100).custom_flags(0x0200_0000);
        }
        o.open(d).unwrap().set_modified(old).unwrap();
    }
    shelves(&env, &p.id).await;
    assert!(dead.iter().all(|d| !d.exists()));
    assert!(keep.iter().all(|d| d.join("0.base").exists()));
}
