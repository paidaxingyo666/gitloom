mod common;
use common::{TestEnv, TestRepo};
use gitcore::engine::Project;
use serde_json::{json, Value};
use std::sync::Arc;

struct T {
    env: TestEnv,
    r: TestRepo,
    p: Arc<Project>,
}

/// Windows 的保留名，在 Windows 上本来就无法加入 git。
const AUX: &str = if cfg!(windows) { "aux1.txt" } else { "aux.txt" };

fn odd() -> &'static str {
    if cfg!(windows) { "目录 a/带 空格'[1].txt" } else { "目录 a/带 空格'\"[1]*.txt" }
}
fn lines(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

impl T {
    async fn new() -> Self {
        let env = TestEnv::new().await;
        let r = env.repo("仓库 one");
        let p = env.open(&[&r]);
        Self { env, r, p }
    }
    fn item(&self, path: &str) -> Value {
        json!({"root": self.r.path, "path": path})
    }
    fn items(&self, v: &[&str]) -> Value {
        json!(v.iter().map(|p| self.item(p)).collect::<Vec<_>>())
    }
    async fn run_with(&self, items: Value, msg: &str, opts: Value) -> Value {
        let mut o = json!({"amend": false, "signOff": false, "noVerify": false});
        o.as_object_mut().unwrap().extend(opts.as_object().unwrap().clone());
        self.env.ok("commit.run", json!({"project": self.p.id, "items": items, "message": msg, "options": o})).await
    }
    async fn run(&self, items: Value, msg: &str) -> Value {
        self.run_with(items, msg, json!({})).await
    }
    async fn check(&self, items: Value) -> Vec<Value> {
        let a = json!({"project": self.p.id, "items": items, "options": {"amend": false, "signOff": false, "noVerify": false}});
        self.env.ok("commit.check", a).await.as_array().unwrap().clone()
    }
    async fn work_hash(&self, path: &str) -> Value {
        self.env.ok("changes.hunks", json!({"project": self.p.id, "file": self.item(path)})).await["workHash"].clone()
    }
    async fn partial(&self, path: &str, base: Value, work: Value) -> Value {
        json!([{"root": self.r.path, "path": path, "selection": {"base": base, "work": work, "workHash": self.work_hash(path).await}}])
    }
    fn status(&self) -> String {
        self.r.git(&["-c", "core.quotepath=false", "status", "--porcelain", "-z"]).replace('\0', "\n").trim_end().to_string()
    }
    fn files_of(&self, rev: &str) -> String {
        self.r.git(&["-c", "core.quotepath=false", "show", "--format=", "--name-status", "--no-renames", "-z", rev]).replace('\0', " ").trim_end().to_string()
    }
}

#[cfg(unix)]
fn hook(r: &TestRepo, name: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    r.write(&format!(".git/hooks/{name}"), &format!("#!/bin/sh\n{body}\n"));
    std::fs::set_permissions(r.path.join(format!(".git/hooks/{name}")), std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn commits_only_selected_and_keeps_unrelated_staging() {
    let t = T::new().await;
    // 空仓库首次提交，未版本文件直接选中。
    t.r.write(odd(), "1\n");
    t.r.write("other", "1\n");
    t.r.git(&["add", "other"]);
    let r = t.run(t.items(&[odd()]), "初次提交\n\n正文 # 保留\n# 也保留\n").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!((&r["committed"][0]["subject"], &r["committed"][0]["filesCount"]), (&json!("初次提交"), &json!(1)));
    assert_eq!(r["committed"][0]["hash"], t.r.head());
    assert_eq!(t.r.git(&["log", "-1", "--format=%B"]), "初次提交\n\n正文 # 保留\n# 也保留");
    assert_eq!(t.status(), "A  other");
    t.r.git(&["commit", "-qm", "other"]);

    for f in ["mod", "del", "ren", "st", "gone"] {
        t.r.write(f, &format!("{f}\n{}", lines(5)));
    }
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "files"]);
    t.r.write("mod", "new\n");
    std::fs::remove_file(t.r.path.join("del")).unwrap();
    t.r.git(&["mv", "ren", "ren 中"]);
    // 无关暂存：内容与工作区不同，还有暂存的删除、新增、只登记路径。
    t.r.write("st", "staged\n");
    t.r.git(&["add", "st"]);
    t.r.write("st", "work\n");
    t.r.git(&["rm", "-q", "gone"]);
    t.r.write("newst", "n\n");
    t.r.git(&["add", "newst"]);
    t.r.write("ita", "i\n");
    t.r.git(&["add", "-N", "ita"]);
    // 被忽略但选中的文件也要提交。
    t.r.write(".git/info/exclude", "*.log\n");
    t.r.write("x.log", "1");
    let r = t.run(t.items(&["mod", "del", "ren 中", "x.log"]), "sel").await;
    assert_eq!(r["errors"], json!([]), "{r}");
    assert_eq!(t.files_of("HEAD"), "D del M mod D ren A ren 中 A x.log");
    assert_eq!(t.status(), "D  gone\n A ita\nA  newst\nMM st");
    assert_eq!(t.r.git(&["show", ":st"]), "staged");
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_commit_preserves_everything_else() {
    let t = T::new().await;
    let base = lines(12).replace('\n', "\r\n");
    t.r.write(odd(), &format!("\u{feff}{base}"));
    t.r.git(&["add", "-A"]);
    t.r.git(&["update-index", "--chmod=+x", odd()]);
    t.r.git(&["commit", "-qm", "base"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(t.r.path.join(odd()), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let work = format!("\u{feff}{}", base.replace("line 2\r", "two\r\nextra\r").replace("line 10\r", "ten\r"));
    t.r.write(odd(), &work);
    // 只选第一块中的一行新增：旧行保留在前。
    let items = t.partial(odd(), json!([]), json!([[1, 2]])).await;
    let r = t.run(items, "one line").await;
    assert_eq!(r["errors"], json!([]));
    let head = t.r.git(&["show", &format!("HEAD:{}", odd())]);
    assert!(head.starts_with("\u{feff}line 1\r\nline 2\r\ntwo\r\nline 3\r\n"), "{head:?}");
    assert!(t.r.git(&["ls-tree", "HEAD:目录 a"]).starts_with("100755"));
    assert_eq!(t.r.read(odd()), work);
    assert_eq!(t.r.git(&["diff", "HEAD", "--numstat", "-z"]).split('\t').take(2).collect::<Vec<_>>(), ["2", "2"]);
    // 索引与 HEAD 一致，不留半成品。
    assert_eq!(t.r.git(&["diff", "--cached", "--name-only"]), "");

    let mut stale = t.partial(odd(), json!([]), json!([[1, 2]])).await;
    stale[0]["selection"]["workHash"] = json!("00");
    let e = t.env.rpc("commit.run", json!({"project": t.p.id, "items": stale, "message": "x", "options": {}})).await.unwrap_err();
    assert_eq!(e.code, "staleSelection");
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_commit_goes_through_filters_and_renames() {
    let t = T::new().await;
    t.r.git(&["config", "core.autocrlf", "true"]);
    t.r.write("f", "a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n");
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "base"]);
    t.r.git(&["mv", "f", "g"]);
    t.r.write("g", "A\r\nb\r\nc\r\nd\r\ne\r\nF\r\n");
    let items = t.partial("g", json!([[0, 1]]), json!([[0, 1]])).await;
    let r = t.run(items, "rename + first").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.files_of("HEAD"), "D f A g");
    assert_eq!(t.r.git(&["cat-file", "blob", "HEAD:g"]), "A\nb\nc\nd\ne\nf");
    assert_eq!(t.status(), " M g");
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_lists_survive_commit() {
    let t = T::new().await;
    t.r.commit("f", &lines(20), "base");
    // 相邻两行分属两个列表：标准差异会把它们看成一块。
    t.r.write("f", &lines(20).replace("line 2\nline 3\n", "two\nthree\n").replace("line 15\n", "x\n"));
    let id = &t.p.id;
    let b = t.env.ok("changes.createList", json!({"project": id, "name": "B"})).await["id"].clone();
    t.env.ok("changes.moveHunks", json!({"project": id, "file": t.item("f"), "hunks": [{"base": [2, 3], "work": [2, 3]}], "to": b})).await;
    let items = t.partial("f", json!([[1, 2], [14, 15]]), json!([[1, 2], [14, 15]])).await;
    let r = t.run(items, "active only").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.r.git(&["show", "HEAD:f"]) + "\n", lines(20).replace("line 2\n", "two\n").replace("line 15\n", "x\n"));
    let h = t.env.ok("changes.hunks", json!({"project": id, "file": t.item("f")})).await;
    assert_eq!(h["hunks"], json!([{"base": [2, 3], "work": [2, 3], "changelistId": b}]));
    // 提交完 B 后它变空：默认询问，由前端决定。
    let r = t.run(t.items(&["f"]), "rest").await;
    assert_eq!(r["changelists"], json!({"deleted": [], "emptied": [b]}));
    t.r.write("f", "z\n");
    t.env.ok("changes.refresh", json!({"project": id})).await;
    t.env.ok("changes.move", json!({"project": id, "items": [t.item("f")], "to": b})).await;
    t.env.eng.settings.patch(json!({"changes": {"deleteEmptyInactiveList": "yes"}})).unwrap();
    let r = t.run(t.items(&["f"]), "auto").await;
    assert_eq!(r["changelists"]["deleted"], json!([b]));
}

#[tokio::test(flavor = "multi_thread")]
async fn case_only_rename_and_dir_swap() {
    let t = T::new().await;
    t.r.commit("a.txt", "1\n", "a");
    t.r.git(&["mv", "a.txt", "A.txt"]);
    t.run(t.items(&["A.txt"]), "case").await;
    assert_eq!(t.r.git(&["ls-files"]), "A.txt");
    assert_eq!(t.status(), "");
    // 文件变目录
    std::fs::remove_file(t.r.path.join("A.txt")).unwrap();
    t.r.write("A.txt/in", "x");
    let r = t.run(t.items(&["A.txt", "A.txt/in"]), "swap").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.r.git(&["ls-files"]), "A.txt/in");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn failing_hook_restores_index() {
    let t = T::new().await;
    t.r.commit("a", &lines(9), "a");
    t.r.commit("b", "1\n", "b");
    t.r.write("a", &lines(9).replace("line 1\n", "x\n").replace("line 9\n", "y\n"));
    t.r.write("b", "staged\n");
    t.r.git(&["add", "b"]);
    t.r.write("n", "new\n");
    let index = std::fs::read(t.r.path.join(".git/index")).unwrap();
    let status = t.status();
    hook(&t.r, "pre-commit", "echo 'hook 说不'; echo more >&2; exit 1");
    let items = t.partial("a", json!([[0, 1]]), json!([[0, 1]])).await;
    let mut all = items.as_array().unwrap().clone();
    all.push(t.item("n"));
    let r = t.run(json!(all), "m").await;
    assert_eq!(r["committed"], json!([]));
    assert_eq!(r["errors"][0]["message"], "hook 说不\nmore");
    assert_eq!(std::fs::read(t.r.path.join(".git/index")).unwrap(), index);
    assert_eq!(t.status(), status);
    assert!(!t.r.path.join(".git/index.lock").exists());
    assert_eq!(std::fs::read_dir(t.env.eng.data_dir.join("tmp")).unwrap().count(), 0);
    // --no-verify 跳过；run_hooks 关闭同效。
    let r = t.run_with(json!(all), "m", json!({"noVerify": true})).await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.files_of("HEAD"), "M a A n");
    assert_eq!(t.status(), " M a\nM  b");
    t.env.eng.settings.patch(json!({"git": {"runHooks": false}})).unwrap();
    assert_eq!(t.run(t.items(&["b"]), "m").await["errors"], json!([]));
    let prep = t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(prep["roots"][0]["hasHooks"], true);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn cancel_restores_index() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.r.write("a", "2\n");
    let index = std::fs::read(t.r.path.join(".git/index")).unwrap();
    hook(&t.r, "pre-commit", "touch started; sleep 30");
    let eng = t.env.eng.clone();
    let mark = t.r.path.join("started");
    tokio::spawn(async move {
        while !mark.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        eng.cancel_task("c1");
    });
    let a = json!({"project": t.p.id, "items": t.items(&["a"]), "message": "m", "options": {}, "taskId": "c1"});
    assert_eq!(t.env.rpc("commit.run", a).await.unwrap_err().code, "canceled");
    assert_eq!(std::fs::read(t.r.path.join(".git/index")).unwrap(), index);
}

#[tokio::test(flavor = "multi_thread")]
async fn amend_author_signoff_and_dates() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.r.commit("b", "1\n", "b");
    t.r.write("c", "staged\n");
    t.r.git(&["add", "c"]);
    // 只改消息，别的暂存内容不进提交。
    let r = t.run_with(json!([]), "b 改\n", json!({"amend": true})).await;
    assert_eq!((&r["committed"][0]["filesCount"], &r["errors"]), (&json!(0), &json!([])));
    assert_eq!((t.files_of("HEAD").as_str(), t.status().as_str()), ("A b", "A  c"));
    let o = json!({"amend": true, "signOff": true, "author": "张 三 <z@x.cn>", "date": "2020-01-02 03:04:05 +0000", "gpgSign": false});
    t.run_with(t.items(&["c"]), "bc", o).await;
    assert_eq!(t.files_of("HEAD"), "A b A c");
    assert_eq!(t.r.git(&["log", "-1", "--format=%an|%ae|%at|%s|%b"]), "张 三|z@x.cn|1577934245|bc|Signed-off-by: Tester <tester@example.com>");
    let ch = t.env.ok("commit.amendChanges", json!({"root": t.r.path})).await;
    assert_eq!(ch, json!([{"path": "b", "status": "added", "additions": 1, "deletions": 0}, {"path": "c", "status": "added", "additions": 1, "deletions": 0}]));
    let e = t.env.rpc("commit.run", json!({"project": t.p.id, "items": t.items(&["a"]), "message": "x", "options": {"author": "bad"}})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
    let prep = t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(prep["knownAuthors"][0], json!({"name": "张 三", "email": "z@x.cn"}));
    assert_eq!(prep["roots"][0]["lastCommit"]["message"], "bc\n\nSigned-off-by: Tester <tester@example.com>");
}

#[tokio::test(flavor = "multi_thread")]
async fn amend_specific_commit() {
    let t = T::new().await;
    t.r.commit("a", &lines(9), "root");
    t.r.commit("b", "1\n", "目标");
    t.r.commit("a", &lines(9).replace("line 1\n", "one\n"), "third\n\n正文");
    t.r.git(&["tag", "old"]);
    let target = t.r.git(&["rev-parse", "HEAD~1"]);
    let targets = t.env.ok("commit.amendTargets", json!({"root": t.r.path})).await;
    assert_eq!(targets[1], json!({"hash": target, "subject": "目标"}));
    t.r.write("a", &lines(9).replace("line 1\n", "one\n").replace("line 9\n", "nine\n"));
    t.r.write("s", "s\n");
    t.r.git(&["add", "s"]);
    let r = t.run_with(t.items(&["a"]), "目标 改\n\n说明", json!({"amend": true, "amendCommit": target})).await;
    assert_eq!(r["errors"], json!([]), "{r}");
    assert_eq!(t.r.git(&["log", "--format=%s"]), "third\n目标 改\nroot");
    assert_eq!(t.r.git(&["log", "-1", "--format=%b", "HEAD~1"]), "说明");
    assert_eq!((t.files_of("HEAD~1").as_str(), t.files_of("HEAD").as_str()), ("M a A b", "M a"));
    assert_eq!(t.status(), "A  s");

    // 冲突：改动依赖后面的提交，回到原状。
    let head = t.r.head();
    let target = t.r.git(&["rev-parse", "HEAD~2"]);
    t.r.write("a", &lines(9).replace("line 1\n", "ONE!\n").replace("line 9\n", "nine\n"));
    let status = t.status();
    let r = t.run_with(t.items(&["a"]), "x", json!({"amend": true, "amendCommit": target})).await;
    assert_eq!((&r["errors"][0]["reason"], &r["errors"][0]["files"]), (&json!("amendConflict"), &json!(["a"])), "{r}");
    assert_eq!((t.r.head(), t.status()), (head, status));
    let r = t.run_with(t.items(&["a"]), "x", json!({"amend": true, "amendCommit": t.r.git(&["rev-parse", "old"])})).await;
    assert_eq!(r["errors"][0]["reason"], "amendTargetNotFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn commit_in_merge_cherry_pick_revert_and_rebase() {
    let t = T::new().await;
    t.r.commit("f", "base\n", "base");
    t.r.git(&["checkout", "-qb", "side"]);
    t.r.commit("f", "side\n", "side");
    let side = t.r.head();
    t.r.git(&["checkout", "-q", "main"]);
    t.r.commit("f", "main\n", "main");
    t.r.commit("other", "1\n", "other");
    t.r.try_git(&["merge", "side"]);
    // 冲突未解决
    let r = t.run(t.items(&["f"]), "m").await;
    assert_eq!((&r["errors"][0]["reason"], &r["errors"][0]["files"]), (&json!("unresolvedConflicts"), &json!(["f"])));
    assert_eq!(t.check(t.items(&["f"])).await, [json!({"kind": "unresolvedConflicts", "files": [t.item("f")]}), json!({"kind": "conflictMarkers", "files": [t.item("f")]})]);
    let msg = t.env.ok("commit.prepare", json!({"project": t.p.id})).await["roots"][0]["pendingMessage"].as_str().unwrap().to_string();
    assert!(msg.starts_with("Merge branch 'side'"));
    t.r.write("f", "merged\n");
    t.r.git(&["add", "f"]);
    t.r.write("other", "2\n");
    assert_eq!(t.check(t.items(&["f"])).await, [json!({"kind": "excludedFromMerge", "files": [t.item("other")]})]);
    let r = t.run(t.items(&["f"]), &msg).await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.r.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);
    // 来自 MERGE_MSG 的消息不进历史（上一次失败的 "m" 在）。
    assert_eq!(t.env.ok("commit.messages", json!({"project": t.p.id})).await, json!(["m"]));
    t.r.git(&["checkout", "-q", "--", "other"]);

    // 合并结果与 HEAD 相同：没有可选文件也能完成。
    t.r.git(&["checkout", "-qb", "s2"]);
    t.r.commit("f", "s2\n", "s2");
    t.r.git(&["checkout", "-q", "main"]);
    t.r.commit("f", "m2\n", "m2");
    t.r.try_git(&["merge", "s2"]);
    t.r.write("f", "m2\n");
    t.r.git(&["add", "f"]);
    let r = t.run(json!([]), "ours").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.r.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);

    // cherry-pick 冲突后提交：保留原作者，结束 cherry-pick 状态。
    t.r.git(&["branch", "pick", "s2"]);
    t.r.git(&["-c", "user.name=别人", "commit", "-q", "--allow-empty", "-m", "z"]);
    t.r.try_git(&["cherry-pick", &side]);
    t.r.write("f", "picked\n");
    t.r.git(&["add", "f"]);
    assert_eq!(t.run(t.items(&["f"]), "picked").await["errors"], json!([]));
    assert!(!t.r.path.join(".git/CHERRY_PICK_HEAD").exists());

    // revert 冲突
    t.r.try_git(&["revert", "--no-edit", &side]);
    t.r.write("f", "reverted\n");
    t.r.git(&["add", "f"]);
    assert_eq!(t.run(t.items(&["f"]), "reverted").await["errors"], json!([]));
    assert!(!t.r.path.join(".git/REVERT_HEAD").exists());

    // 非交互变基冲突时给出游离警告；提交后可继续。
    t.r.git(&["checkout", "-qb", "reb", &format!("{side}~1")]);
    t.r.commit("f", "reb\n", "reb");
    t.r.try_git(&["rebase", "--apply", "main"]);
    t.r.write("f", "rebased\n");
    t.r.git(&["add", "f"]);
    assert_eq!(t.check(t.items(&["f"])).await[0], json!({"kind": "detachedHead", "root": t.r.path, "rebasing": true}));
    assert_eq!(t.run(t.items(&["f"]), "in rebase").await["errors"], json!([]));
    t.r.try_git(&["rebase", "--skip"]);
    t.r.git(&["checkout", "-q", "--detach"]);
    t.r.write("f", "det\n");
    assert_eq!(t.check(t.items(&["f"])).await[0]["rebasing"], false);
    assert_eq!(t.run(t.items(&["f"]), "detached").await["errors"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_are_classified() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    let e = t.env.rpc("commit.run", json!({"project": t.p.id, "items": [], "message": "x", "options": {}})).await.unwrap_err();
    assert_eq!(e.code, "noFiles");
    assert_eq!(t.run(t.items(&["a"]), "x").await["errors"][0]["reason"], "nothingToCommit");
    assert_eq!(t.run_with(json!([]), "empty", json!({"allowEmpty": true})).await["errors"], json!([]));
    t.r.write("a", "2\n");
    assert_eq!(t.run(t.items(&["a"]), "  ").await["errors"][0]["reason"], "emptyMessage");
    t.r.write(".git/index.lock", "");
    let r = t.run(t.items(&["a"]), "x").await;
    assert_eq!(r["committed"], json!([]));
    std::fs::remove_file(t.r.path.join(".git/index.lock")).unwrap();
    if cfg!(unix) {
        t.r.git(&["config", "gpg.program", "false"]);
        let r = t.run_with(t.items(&["a"]), "x", json!({"gpgSign": ""})).await;
        assert_eq!(r["errors"][0]["reason"], "gpgFailed", "{r}");
    }
    assert_eq!(t.status(), " M a");
}

#[tokio::test(flavor = "multi_thread")]
async fn multi_root_submodule_first_and_partial_failure() {
    let env = TestEnv::new().await;
    let lib = env.repo("lib");
    lib.commit("f", "1\n", "one");
    let r = env.repo("r");
    r.git(&["submodule", "add", "-q", lib.path.to_str().unwrap(), "sub"]);
    r.git(&["commit", "-qm", "sub"]);
    let sub = TestRepo { path: r.path.join("sub") };
    sub.commit("f", "2\n", "two");
    let p = env.eng.register_project(&r.path, vec![r.path.clone(), sub.path.clone()]);
    sub.write("f", "3\n");
    let items = json!([{"root": r.path, "path": "sub"}, {"root": sub.path, "path": "f"}]);
    let run = |items: Value| env.ok("commit.run", json!({"project": p.id, "items": items, "message": "both", "options": {}}));
    let res = run(items.clone()).await;
    assert_eq!((res["committed"].as_array().unwrap().len(), &res["committed"][0]["root"]), (2, &json!(sub.path)));
    // 父仓库记录的是子模块刚生成的提交。
    assert!(r.git(&["ls-tree", "HEAD", "sub"]).contains(&sub.head()));
    // 一个仓库失败不影响另一个。
    r.write("x", "1");
    let res = run(json!([{"root": r.path, "path": "x"}, {"root": sub.path, "path": "f"}])).await;
    assert_eq!((&res["errors"][0]["root"], &res["committed"][0]["root"]), (&json!(sub.path), &json!(r.path)));
    // 任一仓库的选择过期时，两个仓库都不提交。
    r.write("x", "2");
    sub.write("f", "4\n");
    let heads = (r.head(), sub.head());
    let sel = json!({"base": [], "work": [[0, 1]], "workHash": "00"});
    let items = json!([{"root": sub.path, "path": "f"}, {"root": r.path, "path": "x", "selection": sel}]);
    let e = env.rpc("commit.run", json!({"project": p.id, "items": items, "message": "s", "options": {}})).await.unwrap_err();
    assert_eq!((e.code.as_str(), (r.head(), sub.head())), ("staleSelection", heads));
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_comment_template_and_identity() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.env.eng.settings.patch(json!({"commit": {"recentMessagesLimit": 2}})).unwrap();
    for i in 0..3 {
        t.r.write("a", &format!("{i}x\n"));
        t.run(t.items(&["a"]), &format!("m{i}")).await;
    }
    t.env.ok("commit.saveMessage", json!({"project": t.p.id, "message": "m1"})).await;
    assert_eq!(t.env.ok("commit.messages", json!({"project": t.p.id})).await, json!(["m1", "m2"]));
    let s = t.env.ok("changes.get", json!({"project": t.p.id})).await;
    assert_eq!(s["changelists"][0]["comment"], "m2");
    t.env.eng.settings.patch(json!({"commit": {"clearInitialMessage": true}})).unwrap();

    t.r.write("模板.txt", "主题\n# 注释\n");
    t.r.git(&["config", "commit.template", "模板.txt"]);
    let prep = t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(prep["roots"][0]["template"], "主题\n# 注释\n");
    t.r.write("a", "tpl\n");
    t.run(t.items(&["a"]), "主题\n# 注释\n").await;
    assert_eq!(t.r.git(&["log", "-1", "--format=%B"]), "主题");
    assert_eq!(t.env.ok("changes.get", json!({"project": t.p.id})).await["changelists"][0]["comment"], "");

    t.r.git(&["config", "user.name", ""]);
    let w = t.check(t.items(&["a"])).await;
    assert_eq!(w[0], json!({"kind": "noIdentity", "roots": [t.r.path]}));
    t.env.ok("commit.setIdentity", json!({"roots": [t.r.path], "name": " 李 四 ", "email": "l@x", "global": false})).await;
    let prep = t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(prep["roots"][0]["identity"], json!({"name": "李 四", "email": "l@x"}));
    // 全局写入时清掉会盖过它的本地空值，但不动有内容的本地值。
    t.r.git(&["config", "user.name", ""]);
    t.env.ok("commit.setIdentity", json!({"roots": [t.r.path], "name": "Tester", "email": "tester@example.com", "global": true})).await;
    let prep = t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(prep["roots"][0]["identity"], json!({"name": "Tester", "email": "l@x"}));
    let bad = json!({"roots": [t.r.path], "name": "--unset", "email": "l@x", "global": false});
    assert_eq!(t.env.rpc("commit.setIdentity", bad).await.unwrap_err().code, "invalidArgs");
    t.env.ok("commit.fixCrlf", json!({"global": false, "roots": [t.r.path], "value": "input"})).await;
    assert_eq!(t.r.git(&["config", "core.autocrlf"]), "input");
}

#[tokio::test(flavor = "multi_thread")]
async fn checks_report_facts() {
    let t = T::new().await;
    t.r.commit(".gitattributes", "*.ok text\n", "a");
    t.r.commit("big", "x // TODO old\n", "b");
    t.r.write("w.txt", "a\r\nb\r\n");
    t.r.write("w.ok", "a\r\nb\r\n");
    t.r.write(AUX, "1\n");
    t.r.write("big", &("x // TODO old\n// fixme 新的\n".to_string() + &"y".repeat(1 << 20)));
    t.env.eng.settings.patch(json!({"git": {"largeFileLimitMb": 1}, "commit": {"checkTodo": true}})).unwrap();
    let w = t.check(t.items(&["w.txt", "w.ok", AUX, "big"])).await;
    let mut want = vec![
        json!({"kind": "crlf", "files": [t.item("w.txt")]}),
        json!({"kind": "largeFiles", "files": [{"root": t.r.path, "path": "big", "size": 28 + 3 * 3 + (1 << 20) - 4}], "limitMb": 1}),
    ];
    want[1]["files"][0]["size"] = json!(std::fs::metadata(t.r.path.join("big")).unwrap().len());
    if cfg!(not(windows)) {
        want.push(json!({"kind": "badFileNames", "files": [t.item(AUX)]}));
    }
    want.push(json!({"kind": "todo", "items": [{"root": t.r.path, "path": "big", "line": 2, "text": "fixme 新的"}]}));
    assert_eq!(w, want);

    // 多个 changelist：都完整选中不提示，部分选中才提示。
    t.r.git(&["add", "-A"]);
    t.env.eng.settings.patch(json!({"git": {"largeFileLimitMb": 50, "warnAboutCrlf": false, "warnAboutBadFileNames": false}, "commit": {"checkTodo": false}})).unwrap();
    t.env.ok("changes.refresh", json!({"project": t.p.id})).await;
    let l = t.env.ok("changes.createList", json!({"project": t.p.id, "name": "L"})).await["id"].clone();
    t.env.ok("changes.move", json!({"project": t.p.id, "items": [t.item("big")], "to": l})).await;
    assert!(t.check(t.items(&["w.txt", "w.ok", AUX, "big"])).await.is_empty());
    assert_eq!(t.check(t.items(&["w.txt", "big"])).await[0]["kind"], "multipleChangelists");
}

#[tokio::test(flavor = "multi_thread")]
async fn stage_operations() {
    let t = T::new().await;
    let st = || t.env.ok("stage.status", json!({"project": t.p.id}));
    let names = |v: &Value| v.as_array().unwrap().iter().map(|c| format!("{}:{}", c["path"].as_str().unwrap(), c["status"].as_str().unwrap())).collect::<Vec<_>>();
    // 空仓库：暂存、取消暂存
    t.r.write(odd(), "1\n");
    t.env.ok("stage.add", json!({"files": t.items(&[odd()])})).await;
    assert_eq!(names(&st().await[0]["staged"]), [format!("{}:added", odd())]);
    t.env.ok("stage.unstage", json!({"files": t.items(&[odd()])})).await;
    assert_eq!(st().await[0]["untracked"], json!([odd()]));
    t.env.ok("stage.addIntent", json!({"files": t.items(&[odd()])})).await;
    assert_eq!(names(&st().await[0]["unstaged"]), [format!("{}:added", odd())]);
    let e = t.env.rpc("stage.revert", json!({"files": t.items(&[odd()])})).await.unwrap_err();
    assert_eq!((e.code.as_str(), t.r.read(odd()).as_str()), ("intentToAdd", "1\n"));
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "1"]);

    t.r.commit("ren", &lines(9), "2");
    t.r.write(odd(), "2\n");
    t.env.ok("stage.add", json!({"files": t.items(&[odd()])})).await;
    t.r.write(odd(), "3\n");
    t.r.git(&["mv", "ren", "ren2"]);
    let s = st().await;
    assert_eq!(names(&s[0]["staged"]), ["ren2:renamed".to_string(), format!("{}:modified", odd())]);
    assert_eq!(names(&s[0]["unstaged"]), [format!("{}:modified", odd())]);
    t.env.ok("stage.revert", json!({"files": t.items(&[odd()])})).await;
    assert_eq!(t.r.read(odd()), "2\n");
    t.env.ok("stage.unstage", json!({"files": t.items(&["ren2"])})).await;
    let s = st().await;
    assert_eq!((names(&s[0]["unstaged"]), &s[0]["untracked"]), (vec!["ren:deleted".to_string()], &json!(["ren2"])));

    // 直接写索引：保留可执行位与换行
    t.r.write("x.sh", "a\r\nb\r\n");
    t.r.git(&["add", "x.sh"]);
    t.r.git(&["update-index", "--chmod=+x", "x.sh"]);
    t.env.ok("stage.writeIndex", json!({"file": t.item("x.sh"), "text": "a\nB\n", "encoding": "UTF-8", "bom": false, "eol": "crlf"})).await;
    assert!(t.r.git(&["ls-files", "-s", "x.sh"]).starts_with("100755"));
    assert_eq!(t.r.git(&["cat-file", "blob", ":x.sh"]), "a\r\nB");
    assert_eq!(t.r.read("x.sh"), "a\r\nb\r\n");

    // 只提交暂存内容
    let commit = |all: bool, opts: Value| t.env.ok("stage.commit", json!({"project": t.p.id, "roots": [t.r.path], "message": "st", "options": opts, "commitAll": all}));
    let r = commit(false, json!({})).await;
    assert_eq!((&r["errors"], &r["committed"][0]["filesCount"]), (&json!([]), &json!(2)));
    assert!(t.status().contains(" M x.sh"));
    assert_eq!(commit(false, json!({})).await["errors"][0]["reason"], "nothingToCommit");
    // Commit All 不含未版本文件
    commit(true, json!({})).await;
    assert_eq!(t.status(), "?? ren2");
    assert_eq!(commit(false, json!({"amend": true})).await["errors"], json!([]));
    // 开启暂存区模式后 changelist 冻结为单一列表
    t.env.eng.settings.patch(json!({"git": {"stagingAreaEnabled": true}})).unwrap();
    t.env.ok("changes.refresh", json!({"project": t.p.id})).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn stage_commit_all_failure_unstages_again() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.r.write("a", "2\n");
    hook(&t.r, "commit-msg", "exit 3");
    let r = t.env.ok("stage.commit", json!({"project": t.p.id, "roots": [t.r.path], "message": "st", "options": {}, "commitAll": true})).await;
    assert_eq!(r["errors"].as_array().unwrap().len(), 1);
    assert_eq!(t.status(), " M a");
}

#[tokio::test(flavor = "multi_thread")]
async fn protected_branch_and_worktree_commit() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "a");
    let bare = env.bare("远程.git");
    r.git(&["remote", "add", "my/remote", bare.to_str().unwrap()]);
    r.git(&["push", "-q", "-u", "my/remote", "main"]);
    let wt = TestRepo { path: env.root_dir().join("wt") };
    r.git(&["worktree", "add", "-q", "-b", "w", wt.path.to_str().unwrap()]);
    let p = env.open(&[&r, &wt]);
    let prep = env.ok("commit.prepare", json!({"project": p.id})).await;
    assert_eq!(prep["roots"][0]["lastCommit"]["pushedToProtected"], true);
    assert_eq!(env.ok("commit.amendTargets", json!({"root": r.path})).await, json!([]));
    wt.write("a", "2\n");
    wt.write("s", "1\n");
    wt.git(&["add", "s"]);
    let res = env.ok("commit.run", json!({"project": p.id, "items": [{"root": wt.path, "path": "a"}], "message": "wt", "options": {}})).await;
    assert_eq!(res["errors"], json!([]));
    assert_eq!(wt.git(&["status", "--porcelain"]), "A  s");
    let prep = env.ok("commit.prepare", json!({"project": p.id})).await;
    assert_eq!(prep["roots"][1]["lastCommit"]["pushedToProtected"], false);
    let fresh = env.repo("fresh");
    let p = env.open(&[&fresh]);
    assert_eq!(env.ok("commit.prepare", json!({"project": p.id})).await["roots"][0]["lastCommit"], Value::Null);
    assert_eq!(env.ok("commit.amendChanges", json!({"root": fresh.path})).await, json!([]));
}

/// 钩子运行期间在终端里暂存别的文件：提交成功或失败都不能抹掉它。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn external_staging_during_commit_survives() {
    let t = T::new().await;
    for f in ["a", "b", "c"] {
        t.r.commit(f, "1\n", f);
    }
    const EXTERNAL: &str = "env -u GIT_INDEX_FILE -u GIT_DIR -u GIT_WORK_TREE git add b\n";
    t.r.write("c", "staged c\n");
    t.r.git(&["add", "c"]);
    t.r.write("c", "work c\n");
    t.r.write("a", "2\n");
    t.r.write("b", "外部\n");
    hook(&t.r, "pre-commit", &format!("{EXTERNAL}echo later > b\nexit 1"));
    assert_eq!(t.run(t.items(&["a"]), "m").await["errors"].as_array().unwrap().len(), 1);
    assert_eq!((t.r.git(&["show", ":b"]).as_str(), t.r.git(&["show", ":c"]).as_str()), ("外部", "staged c"));
    assert_eq!(t.status(), " M a\nMM b\nMM c");

    t.r.git(&["reset", "-q", "b"]);
    t.r.write("b", "外部\n");
    hook(&t.r, "pre-commit", &format!("{EXTERNAL}echo later > b"));
    assert_eq!(t.run(t.items(&["a"]), "m").await["errors"], json!([]));
    assert_eq!(t.files_of("HEAD"), "M a");
    assert_eq!(t.status(), "MM b\nMM c");
    assert_eq!(t.r.git(&["show", ":b"]), "外部");

    // 暂存区模式的“全部提交”同理。
    t.r.git(&["reset", "-q", "--hard"]);
    t.r.write("a", "3\n");
    hook(&t.r, "pre-commit", &format!("echo 外部 > b\n{EXTERNAL}exit 1"));
    t.env.ok("stage.commit", json!({"project": t.p.id, "roots": [t.r.path], "message": "st", "options": {}, "commitAll": true})).await;
    assert_eq!(t.status(), " M a\nM  b");
}

/// 其他 git 进程持有索引锁时先等它完成；锁一直在就报告原因，索引不变。
#[tokio::test(flavor = "multi_thread")]
async fn waits_for_index_lock() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.r.commit("b", "1\n", "b");
    let old = std::fs::read(t.r.path.join(".git/index")).unwrap();
    t.r.write("b", "2\n");
    t.r.git(&["add", "b"]);
    // 模拟正在执行的 `git add b`：结果先写在锁文件里，稍后改名生效。
    let (index, lock) = (t.r.path.join(".git/index"), t.r.path.join(".git/index.lock"));
    std::fs::rename(&index, &lock).unwrap();
    std::fs::write(&index, old).unwrap();
    t.r.write("a", "2\n");
    let (i, l) = (index.clone(), lock.clone());
    let other = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        std::fs::rename(l, i).unwrap();
    });
    let r = t.run(t.items(&["a"]), "m").await;
    other.await.unwrap();
    assert_eq!(r["errors"], json!([]));
    assert_eq!((t.files_of("HEAD").as_str(), t.status().as_str()), ("M a", "M  b"));

    t.r.write("a", "3\n");
    std::fs::write(&lock, "").unwrap();
    let before = std::fs::read(&index).unwrap();
    let r = t.run(t.items(&["a"]), "m").await;
    assert_eq!((&r["committed"], &r["errors"][0]["reason"]), (&json!([]), &json!("indexLocked")), "{r}");
    assert!(r["errors"][0]["message"].as_str().unwrap().contains("Another git process"), "{r}");
    assert_eq!(std::fs::read(&index).unwrap(), before);
}

/// 供 `killed_backend_keeps_staging` 在子进程中运行。
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn killed_backend_inner() {
    let Some(root) = std::env::var_os("GITLOOM_TEST_KILLED_ROOT") else { return };
    let env = TestEnv::new().await;
    let r = TestRepo { path: root.into() };
    let p = env.open(&[&r]);
    env.ok("commit.run", json!({"project": p.id, "items": [{"root": r.path, "path": "a"}], "message": "m", "options": {}})).await;
}

/// 钩子运行时应用被强杀，git 仍会完成提交：无关暂存不丢，已提交的文件也不会停在“暂存了还原”的状态。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn killed_backend_keeps_staging() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.r.commit("b", "1\n", "b");
    t.r.write("b", "staged\n");
    t.r.git(&["add", "b"]);
    t.r.write("b", "work\n");
    t.r.write("a", "2\n");
    let head = t.r.head();
    hook(&t.r, "pre-commit", "touch .git/started; while [ ! -e .git/go ]; do sleep 0.05; done");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "killed_backend_inner", "--ignored"])
        .env("GITLOOM_TEST_KILLED_ROOT", &t.r.path)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let wait = |what: &'static str, f: &dyn Fn() -> bool| {
        for _ in 0..600 {
            if f() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("timeout: {what}");
    };
    wait("hook", &|| t.r.exists(".git/started"));
    child.kill().unwrap();
    child.wait().unwrap();
    t.r.write(".git/go", "");
    wait("commit", &|| t.r.head() != head);
    assert_eq!(t.r.git(&["show", ":b"]), "staged");
    t.env.ok("commit.prepare", json!({"project": t.p.id})).await;
    assert_eq!(t.status(), "MM b");
    assert_eq!((t.files_of("HEAD").as_str(), t.r.git(&["show", ":b"]).as_str()), ("M a", "staged"));
    assert_eq!(std::fs::read_dir(t.r.path.join(".git/gitloom")).map(|d| d.count()).unwrap_or(0), 0);
}

/// 钩子 `git add` 的内容进入提交；分离索引（split index）与稀疏检出下，其余条目与标志不变。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn hook_changes_split_index_and_sparse_checkout() {
    let t = T::new().await;
    for f in ["a", "b", "gen", "in/x", "out/y"] {
        t.r.commit(f, "1\n", f);
    }
    t.r.git(&["sparse-checkout", "set", "--no-cone", "/*", "!/out/"]);
    t.r.git(&["config", "core.splitIndex", "true"]);
    t.r.git(&["update-index", "--split-index"]);
    t.r.write("b", "2\n");
    t.r.git(&["add", "b"]);
    t.r.write("ita", "x\n");
    t.r.git(&["add", "-N", "ita"]);
    t.r.write("a", "2\n");
    hook(&t.r, "pre-commit", "echo 2 > gen; git add gen; echo 1 > extra; git add extra");
    hook(&t.r, "post-commit", "echo 1 > post; git add post");
    let r = t.run(t.items(&["a"]), "m").await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(t.files_of("HEAD"), "M a A extra M gen");
    assert_eq!(t.status(), "M  b\n A ita\nA  post");
    assert_eq!(t.r.git(&["ls-files", "-t", "out/y"]), "S out/y");
    assert!(!t.r.exists("out/y"));
    // 提交后的文件不需要每次查询状态时都重新计算内容。
    let debug = t.r.git(&["ls-files", "--debug", "a"]);
    assert!(debug.contains("size: 2"), "{debug}");
    t.r.git(&["fsck", "--strict"]);
}

/// 取得选择之后文件被删：不能变成提交整个文件的删除。
#[tokio::test(flavor = "multi_thread")]
async fn selection_of_deleted_file_is_stale() {
    let t = T::new().await;
    t.r.commit("a", &lines(9), "a");
    t.r.write("a", &lines(9).replace("line 1\n", "x\n").replace("line 9\n", "y\n"));
    let items = t.partial("a", json!([[0, 1]]), json!([[0, 1]])).await;
    std::fs::remove_file(t.r.path.join("a")).unwrap();
    let head = t.r.head();
    let e = t.env.rpc("commit.run", json!({"project": t.p.id, "items": items, "message": "x", "options": {}})).await.unwrap_err();
    assert_eq!((e.code.as_str(), t.r.head()), ("staleSelection", head));
}

/// 合并时子模块目录不会跟着更新，提交要用索引里已确定的指针。
#[tokio::test(flavor = "multi_thread")]
async fn merged_submodule_pointer_is_kept() {
    let env = TestEnv::new().await;
    let lib = env.repo("lib");
    lib.commit("f", "0\n", "base");
    let r = env.repo("r");
    r.git(&["submodule", "add", "-q", lib.path.to_str().unwrap(), "sub"]);
    r.commit("x", "0\n", "sub");
    let sub = TestRepo { path: r.path.join("sub") };
    let base = sub.head();
    let mut tips = vec![];
    for b in ["ours", "theirs"] {
        sub.git(&["checkout", "-q", "-B", b, &base]);
        tips.push(sub.commit("f", &format!("{b}\n"), b));
        r.git(&["checkout", "-q", "-B", b, "main"]);
        r.git(&["add", "sub"]);
        r.git(&["commit", "-qm", b]);
    }
    let p = env.open(&[&r]);
    let run = |items: Value| env.ok("commit.run", json!({"project": p.id, "items": items, "message": "merge", "options": {}}));
    let item = json!([{"root": r.path, "path": "sub"}]);
    // 检出停在我方，或仍停在更旧的版本。
    for checkout in [&tips[0], &base] {
        r.git(&["checkout", "-q", "ours"]);
        r.git(&["checkout", "-q", "-B", "m"]);
        sub.git(&["checkout", "-q", checkout]);
        r.try_git(&["merge", "theirs"]);
        env.ok("conflict.accept", json!({"files": [{"root": r.path, "path": "sub"}], "side": "theirs"})).await;
        let res = run(item.clone()).await;
        assert_eq!(res["errors"], json!([]), "{res}");
        assert!(r.git(&["ls-tree", "HEAD", "sub"]).contains(&tips[1]), "{checkout}");
    }
    // 平时仍以检出的提交为准，即使索引里暂存过别的。
    r.git(&["add", "sub"]);
    sub.git(&["checkout", "-q", &tips[0]]);
    assert_eq!(run(item.clone()).await["errors"], json!([]));
    assert!(r.git(&["ls-tree", "HEAD", "sub"]).contains(&tips[0]));
}

/// 修正更早的提交后，改写出的提交按配置或选项签名；签名失败时整体回退。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn amended_history_is_signed() {
    use std::os::unix::fs::PermissionsExt;
    let t = T::new().await;
    for f in ["a", "b", "c"] {
        t.r.commit(f, "1\n", f);
    }
    let gpg = t.env.root_dir().join("gpg.sh");
    let script = |body: &str| {
        std::fs::write(&gpg, format!("#!/bin/sh\ncat >/dev/null\n{body}\n")).unwrap();
        std::fs::set_permissions(&gpg, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    const SIGN: &str = "echo '[GNUPG:] SIG_CREATED ' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\n%s\\n-----END PGP SIGNATURE-----\\n' \"$*\"";
    script(SIGN);
    t.r.git(&["config", "gpg.program", gpg.to_str().unwrap()]);
    let raw = |rev: &str| t.r.git(&["cat-file", "commit", rev]);
    let amend = |opts: Value| {
        let mut o = json!({"amend": true, "amendCommit": t.r.git(&["rev-parse", "HEAD~1"])});
        o.as_object_mut().unwrap().extend(opts.as_object().unwrap().clone());
        t.run_with(json!([]), "b 改", o)
    };
    assert_eq!(amend(json!({"gpgSign": "KEY9"})).await["errors"], json!([]));
    for rev in ["HEAD", "HEAD~1"] {
        assert!(raw(rev).contains("gpgsig") && raw(rev).contains("KEY9"), "{}", raw(rev));
    }
    assert!(!raw("HEAD~2").contains("gpgsig"));
    assert_eq!(t.r.git(&["log", "--format=%s"]), "c\nb 改\na");
    t.r.git(&["config", "commit.gpgSign", "true"]);
    assert_eq!(amend(json!({"gpgSign": false})).await["errors"], json!([]));
    assert!(!raw("HEAD").contains("gpgsig"));
    assert_eq!(amend(json!({})).await["errors"], json!([]));
    assert!(raw("HEAD").contains("gpgsig") && raw("HEAD~1").contains("gpgsig"));

    // 临时提交签名成功、改写时失败。
    let n = t.env.root_dir().join("count");
    script(&format!("echo x >> '{0}'\n[ $(wc -l < '{0}') -gt 1 ] && exit 1\n{SIGN}", n.display()));
    let head = t.r.head();
    t.r.write("s", "1\n");
    t.r.git(&["add", "s"]);
    let r = amend(json!({})).await;
    assert_eq!(r["errors"][0]["reason"], "gpgFailed", "{r}");
    assert_eq!((t.r.head(), t.status()), (head, "A  s".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn commit_encoding_falls_back_to_utf8() {
    let t = T::new().await;
    t.r.git(&["config", "i18n.commitEncoding", "GBK"]);
    t.r.write("a", "1\n");
    for (msg, encoded) in [("修复问题 😀", false), ("修复问题", true)] {
        t.run_with(t.items(&["a"]), msg, json!({"allowEmpty": true})).await;
        assert_eq!(t.r.git(&["log", "-1", "--encoding=UTF-8", "--format=%s"]), msg);
        assert_eq!(t.r.git(&["log", "-1", "--format=%e"]) == "GBK", encoded);
    }
}

/// 库里本来就是 CRLF 的文件，`git add` 不会转换；按行提交、写暂存区也不能整份转成 LF。
#[tokio::test(flavor = "multi_thread")]
async fn crlf_blobs_are_not_normalized() {
    let t = T::new().await;
    let text = lines(7).replace('\n', "\r\n");
    for f in ["f", "auto", "text", "id"] {
        t.r.write(f, &text);
    }
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "crlf"]);
    t.r.commit(".gitattributes", "auto text=auto\ntext text\nid ident\n", "attrs");
    t.r.git(&["config", "core.autocrlf", "true"]);
    let numstat = || t.r.git(&["show", "--format=", "--numstat", "HEAD"]);
    for (f, want) in [("f", "1\t1\tf"), ("auto", "1\t1\tauto"), ("id", "1\t1\tid")] {
        t.r.write(f, &text.replace("line 2\r", "two\r").replace("line 6\r", "six\r"));
        let items = t.partial(f, json!([[1, 2]]), json!([[1, 2]])).await;
        assert_eq!(t.run(items, "one").await["errors"], json!([]));
        assert_eq!(numstat(), want);
        t.r.git(&["checkout", "-q", "--", "."]);
    }
    // 明确声明为文本的照常转换。
    t.r.write("text", &text.replace("line 2\r", "two\r").replace("line 6\r", "six\r"));
    let items = t.partial("text", json!([[1, 2]]), json!([[1, 2]])).await;
    assert_eq!(t.run(items, "text").await["errors"], json!([]));
    assert!(!t.r.git(&["cat-file", "blob", "HEAD:text"]).contains('\r'));
    t.r.git(&["checkout", "-q", "--", "."]);
    t.env.ok("stage.writeIndex", json!({"file": t.item("f"), "text": lines(7), "encoding": "UTF-8", "bom": false, "eol": "crlf"})).await;
    assert_eq!(t.r.git(&["diff", "--cached", "--numstat"]), "1\t1\tf");
    // 新文件照常转换。
    t.r.write("new", "a\r\nb\r\n");
    let items = t.partial("new", json!([]), json!([[0, 1]])).await;
    assert_eq!(t.run(items, "new").await["errors"], json!([]));
    assert_eq!(t.r.git(&["cat-file", "blob", "HEAD:new"]), "a");
}

/// 没有选中的 GBK 行保持原字节。
#[tokio::test(flavor = "multi_thread")]
async fn partial_commit_and_rollback_keep_gbk() {
    let t = T::new().await;
    let gbk = |s: &str| encoding_rs::GBK.encode(s).0.into_owned();
    let write = |b: Vec<u8>| std::fs::write(t.r.path.join("f.c"), b).unwrap();
    let base = "int a;\nint b;\n// 这是一行中文注释\nint c;\nint d;\n";
    write(gbk(base));
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "base"]);
    write(b"int A;\nint b;\nint c;\nint d;\n".to_vec());
    let del = t.partial("f.c", json!([[2, 3]]), json!([])).await;
    t.env.ok("changes.rollback", json!({"project": t.p.id, "items": del, "deleteAdded": false})).await;
    assert_eq!(std::fs::read(t.r.path.join("f.c")).unwrap(), gbk(&base.replace("int a", "int A")));

    write(b"int A;\nint b;\nint c;\nint d;\n".to_vec());
    let first = t.partial("f.c", json!([[0, 1]]), json!([[0, 1]])).await;
    assert_eq!(t.run(first, "first").await["errors"], json!([]));
    assert_eq!(t.r.git(&["show", "--format=", "--numstat", "HEAD"]), "1\t1\tf.c");
}

/// 载入后被外部重新暂存过：拒绝覆盖。
#[tokio::test(flavor = "multi_thread")]
async fn write_index_checks_expected_hash() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    let load = || t.env.ok("content.load", json!({"ref": {"kind": "index", "root": t.r.path, "path": "a"}}));
    let write = |text: &str, hash: Value| t.env.rpc("stage.writeIndex", json!({"file": t.item("a"), "text": text, "encoding": "UTF-8", "bom": false, "eol": "lf", "expectedHash": hash}));
    let hash = load().await["hash"].clone();
    t.r.write("a", "1\next\n");
    t.r.git(&["add", "a"]);
    assert_eq!(write("1\nmine\n", hash.clone()).await.unwrap_err().code, "fileChanged");
    assert_eq!(write("1\nmine\n", Value::Null).await.unwrap_err().code, "fileChanged");
    assert_eq!(t.r.git(&["show", ":a"]), "1\next");
    let hash = load().await["hash"].clone();
    write("1\nmine\n", hash.clone()).await.unwrap();
    assert_eq!(t.r.git(&["show", ":a"]), "1\nmine");
    t.r.git(&["rm", "-qf", "--cached", "a"]);
    assert_eq!(write("x\n", hash).await.unwrap_err().code, "fileChanged");
    write("x\n", Value::Null).await.unwrap();
    assert_eq!(t.r.git(&["show", ":a"]), "x");
}

/// 没有终端时 pinentry 无法询问，改由应用要口令并重试；取消或口令始终不对时仍报签名失败。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn gpg_passphrase_is_asked_in_app() {
    use std::os::unix::fs::PermissionsExt;
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    let gpg = t.env.root_dir().join("my gpg.sh");
    // 状态行与错误码同真实 gpg：83918950 为终端版 pinentry 打不开终端，67108875 为口令错误。
    let body = r#"#!/bin/sh
case "$*" in
  *loopback*) read -r phrase; [ "$phrase" = "p w" ] || { cat >/dev/null; echo "[GNUPG:] FAILURE sign 67108875" >&2; exit 2; } ;;
  *) cat >/dev/null; echo "[GNUPG:] FAILURE sign 83918950" >&2; echo "gpg: signing failed: Inappropriate ioctl for device" >&2; exit 2 ;;
esac
grep -q '^tree ' || exit 3
echo '[GNUPG:] SIG_CREATED ' >&2
printf -- '-----BEGIN PGP SIGNATURE-----\n\nx\n-----END PGP SIGNATURE-----\n'
"#;
    std::fs::write(&gpg, body).unwrap();
    std::fs::set_permissions(&gpg, std::fs::Permissions::from_mode(0o755)).unwrap();
    t.r.git(&["config", "gpg.program", gpg.to_str().unwrap()]);
    let asked = |env: &TestEnv| env.events_named("interaction").iter().map(|e| e["payload"].clone()).collect::<Vec<_>>();
    t.env.auto_respond(|e| match e["payload"]["key"].as_str().unwrap() {
        "NOPE" => Value::Null,
        "BAD" => json!({"value": "wrong"}),
        _ => json!({"value": if e["payload"]["failed"] == true { "p w" } else { "wrong" }}),
    });
    t.r.write("a", "2\n");
    let r = t.run_with(t.items(&["a"]), "signed", json!({"gpgSign": "KEY9"})).await;
    assert_eq!(r["errors"], json!([]), "{r}");
    assert!(t.r.git(&["cat-file", "commit", "HEAD"]).contains("gpgsig"));
    assert_eq!(asked(&t.env), [json!({"key": "KEY9", "gpg": true, "failed": false}), json!({"key": "KEY9", "gpg": true, "failed": true})]);
    let head = t.r.head();
    for (key, times) in [("NOPE", 1), ("BAD", 3)] {
        let before = asked(&t.env).len();
        t.r.write("a", &format!("{key}\n"));
        let r = t.run_with(t.items(&["a"]), "x", json!({"gpgSign": key})).await;
        assert_eq!((&r["errors"][0]["reason"], asked(&t.env).len() - before), (&json!("gpgFailed"), times), "{r}");
        assert_eq!(t.r.head(), head);
    }
    // 控制台里不出现口令，也不出现指向应用自身的内部配置。
    let console = serde_json::to_string(&t.env.events_named("console")).unwrap();
    assert!(console.contains("commit") && !console.contains("p w") && !console.contains("gpg.program"), "{console}");
}
