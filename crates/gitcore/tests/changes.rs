mod common;
use common::{TestEnv, TestRepo};
use gitcore::engine::Project;
use gitcore::modules::changes;
use gitcore::modules::changes::trash::TrashOverride;
use gitcore::types::{FileId, RepoChangeKind};
use serde_json::{json, Value};
use std::sync::Arc;

const ODD: &str = "目录 a/带 空格'\"[1].txt";

/// 当作通配符时会匹配 keep.txt 的文件名；Windows 文件名不能含星号。
const GLOB: &str = if cfg!(windows) { "[k]eep.txt" } else { "*.txt" };

fn odd() -> &'static str {
    // Windows 不允许文件名里有双引号。
    if cfg!(windows) { "目录 a/带 空格'[1].txt" } else { ODD }
}

struct T {
    env: TestEnv,
    r: TestRepo,
    p: Arc<Project>,
}

impl T {
    async fn new() -> Self {
        let env = TestEnv::new().await;
        let r = env.repo("仓库 one");
        let p = env.open(&[&r]);
        Self { env, r, p }
    }
    async fn get(&self) -> Value {
        self.env.ok("changes.refresh", json!({"project": self.p.id})).await
    }
    fn id(&self, path: &str) -> Value {
        json!({"root": self.r.path, "path": path})
    }
    async fn code(&self, cmd: &str, args: Value) -> String {
        self.env.rpc(cmd, args).await.unwrap_err().code
    }
    async fn create(&self, name: &str) -> String {
        self.env.ok("changes.createList", json!({"project": self.p.id, "name": name})).await["id"].as_str().unwrap().to_string()
    }
    async fn hunks(&self, path: &str) -> Vec<Value> {
        self.env.ok("changes.hunks", json!({"project": self.p.id, "file": self.id(path)})).await["hunks"].as_array().unwrap().clone()
    }
}

/// 某列表中的 `path:status`。
fn names(s: &Value, list: &str) -> Vec<String> {
    let l = s["changelists"].as_array().unwrap().iter().find(|l| l["id"] == list || l["name"] == list).unwrap();
    l["changes"].as_array().unwrap().iter().map(|c| format!("{}:{}", c["path"].as_str().unwrap(), c["status"].as_str().unwrap())).collect()
}
fn paths(v: &Value) -> Vec<&str> {
    v.as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap()).collect()
}
fn lines(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_of_real_statuses() {
    let t = T::new().await;
    // 空仓库
    t.r.write(odd(), "x");
    let s = t.get().await;
    assert_eq!(paths(&s["unversioned"]), [odd()]);
    assert_eq!(s["changelists"][0]["name"], "Changes");
    assert_eq!(s["changelists"][0]["active"], true);
    t.r.git(&["add", "-A"]);
    assert_eq!(names(&t.get().await, "Changes"), [format!("{}:added", odd())]);

    for f in ["mod", "del", "ren", "mm", "sd", "rd"] {
        t.r.write(f, &format!("{f}\n{}", lines(5)));
    }
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "base"]);
    t.r.write("mod", "changed\n");
    std::fs::remove_file(t.r.path.join("del")).unwrap();
    t.r.git(&["mv", "ren", "renamed 中"]);
    // 索引改过、工作区又改回 HEAD：不算改动。
    t.r.write("mm", "other\n");
    t.r.git(&["add", "mm"]);
    t.r.write("mm", &format!("mm\n{}", lines(5)));
    // 新增后又从磁盘删除：不显示。
    t.r.write("ad", "1");
    t.r.git(&["add", "ad"]);
    std::fs::remove_file(t.r.path.join("ad")).unwrap();
    // 只从索引移除：显示为删除，同时是未版本文件。
    t.r.git(&["rm", "-q", "--cached", "sd"]);
    // 重命名后又删掉：显示为原路径被删除。
    t.r.git(&["mv", "rd", "rd2"]);
    std::fs::remove_file(t.r.path.join("rd2")).unwrap();
    let s = t.get().await;
    assert_eq!(names(&s, "Changes"), ["del:deleted", "mod:modified", "rd:deleted", "renamed 中:renamed", "sd:deleted"]);
    let ren = &s["changelists"][0]["changes"][3];
    assert_eq!(ren["oldPath"], "ren");
    assert_eq!(paths(&s["unversioned"]), ["sd"]);
    assert_eq!(s["unversionedTotal"], 1);

    let stats = t.env.ok("changes.lineStats", json!({"project": t.p.id})).await;
    assert_eq!(stats[format!("{}/mod", t.r.path.display())], json!({"additions": 1, "deletions": 6}));

    // 忽略文件只在打开设置时列出。
    t.r.write(".gitignore", "ig/\n");
    t.r.write("ig/x", "1");
    assert!(t.get().await["ignored"].as_array().unwrap().is_empty());
    t.env.eng.settings.patch(json!({"changes": {"showIgnored": true}})).unwrap();
    let s = t.env.ok("changes.get", json!({"project": t.p.id})).await;
    assert_eq!(paths(&s["ignored"]), ["ig/"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn conflicts_and_detached() {
    let t = T::new().await;
    t.r.commit("f", "base\n", "1");
    t.r.commit("g", "base\n", "2");
    t.r.git(&["checkout", "-qb", "side"]);
    t.r.write("f", "side\n");
    t.r.git(&["rm", "-q", "g"]);
    t.r.git(&["commit", "-qam", "side"]);
    t.r.git(&["checkout", "-q", "main"]);
    t.r.write("f", "main\n");
    t.r.commit("g", "main\n", "main");
    t.r.try_git(&["merge", "side"]);
    let s = t.get().await;
    assert_eq!(paths(&s["conflicts"]), ["f", "g"]);
    assert_eq!((&s["conflicts"][1]["ours"], &s["conflicts"][1]["theirs"]), (&json!("modified"), &json!("deleted")));
    assert!(names(&s, "Changes").is_empty());
    t.r.git(&["merge", "--abort"]);
    // 变基时 ours 仍是用户自己的一侧。
    t.r.git(&["checkout", "-q", "side"]);
    t.r.try_git(&["rebase", "main"]);
    let s = t.get().await;
    let g = s["conflicts"].as_array().unwrap().iter().find(|c| c["path"] == "g").unwrap();
    assert_eq!((&g["ours"], &g["theirs"]), (&json!("deleted"), &json!("modified")));
}

#[tokio::test(flavor = "multi_thread")]
async fn changelist_lifecycle() {
    let t = T::new().await;
    for f in ["a", "b", odd()] {
        t.r.commit(f, "1\n", f);
    }
    for f in ["a", "b", odd()] {
        t.r.write(f, "2\n");
    }
    let id = &t.p.id;
    let feat = t.create("feature").await;
    assert_eq!(t.code("changes.createList", json!({"project": id, "name": " "})).await, "emptyName");
    assert_eq!(t.code("changes.createList", json!({"project": id, "name": "feature"})).await, "duplicateName");
    t.env.ok("changes.move", json!({"project": id, "items": [t.id("a"), t.id(odd())], "to": feat})).await;
    let s = t.get().await;
    assert_eq!(names(&s, &feat), ["a:modified".to_string(), format!("{}:modified", odd())]);
    assert_eq!(names(&s, "Changes"), ["b:modified"]);
    assert!(!t.env.events_named("changes.updated").is_empty());
    assert_eq!(t.code("changes.move", json!({"project": id, "items": [t.id("a")], "to": "nope"})).await, "notFound");

    t.env.ok("changes.editList", json!({"project": id, "id": feat, "name": "功能", "comment": "说明"})).await;
    // 重命名沿用旧路径的归属。
    t.r.git(&["mv", "a", "a2"]);
    t.r.write("new", "x");
    t.r.git(&["add", "new"]);
    let s = t.get().await;
    assert!(names(&s, "功能").contains(&"a2:renamed".to_string()) || names(&s, "功能").contains(&"a2:added".to_string()), "{s}");
    assert!(names(&s, "Changes").contains(&"new:added".to_string()));

    // 改动消失后归属被清除，再次出现时进入活动列表。
    t.r.git(&["checkout", "HEAD", "--", odd()]);
    t.get().await;
    t.r.write(odd(), "3\n");
    assert!(names(&t.get().await, "Changes").contains(&format!("{}:modified", odd())));

    // 重启后恢复。
    let env2 = gitcore::Engine::new(gitcore::EngineOptions {
        data_dir: t.env.eng.data_dir.clone(),
        helper_exe: "x".into(),
        sink: Arc::new(|_| {}),
    })
    .await
    .unwrap();
    env2.register_project(&t.r.path, vec![t.r.path.clone()]);
    let s2 = gitcore::rpc::rpc(&env2, "changes.get", json!({"project": id})).await.unwrap();
    assert_eq!(s2["changelists"][1]["comment"], "说明");
    assert_eq!(names(&s2, "功能").len(), 1);

    let active = t.get().await["changelists"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(t.code("changes.deleteList", json!({"project": id, "id": active})).await, "activeList");
    t.env.ok("changes.setActiveList", json!({"project": id, "id": feat})).await;
    t.env.ok("changes.deleteList", json!({"project": id, "id": active})).await;
    let s = t.get().await;
    assert_eq!(s["changelists"].as_array().unwrap().len(), 1);
    assert_eq!(names(&s, &feat).len(), 4);

    // 关闭 changelist 时只有一个列表；重新打开后数据还在。
    t.env.eng.settings.patch(json!({"changes": {"changelistsEnabled": false}})).unwrap();
    assert_eq!(t.get().await["changelists"][0]["name"], "Changes");
    t.env.eng.settings.patch(json!({"changes": {"changelistsEnabled": true}})).unwrap();
    assert_eq!(t.get().await["changelists"][0]["name"], "功能");
}

#[tokio::test(flavor = "multi_thread")]
async fn empty_inactive_list_is_removed_when_configured() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.env.eng.settings.patch(json!({"changes": {"deleteEmptyInactiveList": "yes"}})).unwrap();
    let x = t.create("x").await;
    let y = t.create("y").await;
    t.env.ok("changes.setActiveList", json!({"project": t.p.id, "id": x})).await;
    t.env.ok("changes.setActiveList", json!({"project": t.p.id, "id": y})).await;
    let s = t.get().await;
    let n: Vec<&str> = s["changelists"].as_array().unwrap().iter().map(|l| l["name"].as_str().unwrap()).collect();
    assert_eq!(n, ["Changes", "y"]);
    // 回滚使 z 变空后同样删除。
    let z = t.create("z").await;
    t.r.write("a", "2\n");
    t.get().await;
    t.env.ok("changes.move", json!({"project": t.p.id, "items": [t.id("a")], "to": z})).await;
    t.env.ok("changes.rollback", json!({"project": t.p.id, "items": [t.id("a")], "deleteAdded": false})).await;
    assert_eq!(t.get().await["changelists"].as_array().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn hunks_follow_edits_across_lists() {
    let t = T::new().await;
    let f = odd();
    let base = lines(20);
    t.r.commit(f, &base, "base");
    let v1 = base.replace("line 3\n", "line 3 mine\n").replace("line 15\n", "line 15 other\n");
    t.r.write(f, &v1);
    t.get().await;
    let b = t.create("B").await;
    let h = t.hunks(f).await;
    assert_eq!(h.len(), 2);
    assert_eq!(h[1]["base"], json!([14, 15]));
    t.env.ok("changes.moveHunks", json!({"project": t.p.id, "file": t.id(f), "hunks": [{"base": h[1]["base"], "work": h[1]["work"]}], "to": b})).await;
    let s = t.get().await;
    assert_eq!((names(&s, "Changes").len(), names(&s, "B").len()), (1, 1));
    assert_eq!(s["changelists"][1]["changes"][0]["partial"], true);

    // 文件开头插入两行、B 的块内继续编辑：行号平移，新块进活动列表。
    let v2 = format!("top1\ntop2\n{}", v1.replace("line 15 other\n", "line 15 other\nmore\n"));
    t.r.write(f, &v2);
    let h = t.hunks(f).await;
    let lists: Vec<&Value> = h.iter().map(|x| &x["changelistId"]).collect();
    let main = &s["changelists"][0]["id"];
    assert_eq!(lists, [main, main, &json!(b)]);
    assert_eq!(h[2]["work"], json!([16, 18]));

    // 重启后仍按块恢复，关闭期间的编辑也能映射。
    t.r.write(f, &format!("top0\n{v2}"));
    let eng2 = gitcore::Engine::new(gitcore::EngineOptions { data_dir: t.env.eng.data_dir.clone(), helper_exe: "x".into(), sink: Arc::new(|_| {}) }).await.unwrap();
    eng2.register_project(&t.r.path, vec![t.r.path.clone()]);
    let h2 = gitcore::rpc::rpc(&eng2, "changes.hunks", json!({"project": t.p.id, "file": t.id(f)})).await.unwrap();
    assert_eq!(h2["hunks"][2]["changelistId"], json!(b));
    assert_eq!(h2["hunks"][2]["work"], json!([17, 19]));

    let stale = json!({"project": t.p.id, "file": t.id(f), "hunks": [{"base": [90, 91], "work": [90, 91]}], "to": b});
    assert_eq!(t.code("changes.moveHunks", stale).await, "staleSelection");
    // 只移动属于 B 的块。
    t.env.ok("changes.move", json!({"project": t.p.id, "items": [t.id(f)], "to": main, "from": b})).await;
    assert!(names(&t.get().await, "B").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn new_hunk_in_inactive_file_goes_to_active_list() {
    let t = T::new().await;
    t.r.commit("f", &lines(20), "base");
    t.r.write("f", &lines(20).replace("line 2\n", "B\n"));
    t.get().await;
    let b = t.create("B").await;
    t.env.ok("changes.move", json!({"project": t.p.id, "items": [t.id("f")], "to": b})).await;
    t.r.write("f", &lines(20).replace("line 2\n", "B\n").replace("line 18\n", "new\n"));
    let s = t.get().await;
    assert_eq!((names(&s, "B").len(), names(&s, "Changes").len()), (1, 1));
    // 二进制与新增文件不支持按块移动。
    std::fs::write(t.r.path.join("bin"), [0u8, 1, 2]).unwrap();
    t.r.git(&["add", "bin"]);
    t.get().await;
    let a = json!({"project": t.p.id, "file": t.id("bin"), "hunks": [{"base": [0, 1], "work": [0, 1]}], "to": b});
    assert_eq!(t.code("changes.moveHunks", a).await, "notPartial");
    // 带行选择的二进制文件不得退化为整文件回滚或提交。
    let hash = t.env.ok("changes.hunks", json!({"project": t.p.id, "file": t.id("bin")})).await["workHash"].clone();
    let it = json!([{"root": t.r.path, "path": "bin", "selection": {"base": [], "work": [[0, 1]], "workHash": hash}}]);
    assert_eq!(t.code("changes.rollback", json!({"project": t.p.id, "items": it, "deleteAdded": true})).await, "notPartial");
    let r = t.env.ok("commit.run", json!({"project": t.p.id, "items": it, "message": "m", "options": {}})).await;
    assert_eq!(r["errors"][0]["reason"], "notPartial");
    assert!(t.r.exists("bin"));
}

#[tokio::test(flavor = "multi_thread")]
async fn background_refresh_notifies_and_assign_works_under_lock() {
    let t = T::new().await;
    t.r.commit("a", "1\n", "a");
    t.get().await;
    let l = t.create("L").await;
    let n = t.env.events_named("changes.updated").len();
    t.r.write("a", "2\n");
    t.env.eng.notify_repo_changed(&t.r.path, &[RepoChangeKind::Worktree], None);
    // 事件尚未处理时查询也必须得到新结果。
    assert_eq!(names(&t.env.ok("changes.get", json!({"project": t.p.id})).await, "Changes"), ["a:modified"]);
    t.r.write("b", "2\n");
    t.env.eng.notify_repo_changed(&t.r.path, &[RepoChangeKind::Worktree], None);
    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
    assert!(t.env.events_named("changes.updated").len() >= n + 2);

    let g = t.env.eng.write_lock(&t.r.path).await;
    let ids: Vec<FileId> = ["a", "later"].iter().map(|p| FileId { root: t.r.path.clone(), path: p.to_string() }).collect();
    changes::assign_to_list(&t.env.eng, &t.p, &ids, &l).await.unwrap();
    drop(g);
    t.r.write("later", "x");
    t.r.git(&["add", "later"]);
    assert_eq!(names(&t.get().await, "L"), ["a:modified", "later:added"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_all_kinds() {
    let t = T::new().await;
    for f in ["mod", "del", "ren", "conf", odd()] {
        t.r.write(f, &format!("{f}\n{}", lines(4)));
    }
    // 含通配字符的文件名不能误伤其他文件。
    t.r.write(GLOB, "glob\n");
    t.r.write("keep.txt", "keep\n");
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "base"]);
    for f in ["mod", odd(), GLOB, "keep.txt"] {
        t.r.write(f, "changed\n");
    }
    t.r.git(&["add", "mod"]);
    std::fs::remove_file(t.r.path.join("del")).unwrap();
    t.r.git(&["mv", "ren", "ren2"]);
    t.r.write("add1", "1");
    t.r.write("add2", "2");
    t.r.git(&["add", "add1", "add2"]);
    t.r.write("unv", "3");
    let items = |v: &[&str]| v.iter().map(|p| t.id(p)).collect::<Vec<_>>();
    let r = t.env.ok("changes.rollback", json!({"project": t.p.id, "items": items(&["mod", "del", "ren2", odd(), GLOB, "add1"]), "deleteAdded": false})).await;
    assert_eq!(r["errors"], json!([]));
    assert_eq!(names(&t.get().await, "Changes"), ["add2:added", "keep.txt:modified"]);
    assert!(t.r.exists("add1") && t.r.exists("ren") && !t.r.exists("ren2"));
    assert_eq!(t.r.read("mod"), format!("mod\n{}", lines(4)));
    // deleteAdded 只删已加入的新文件，不碰未版本文件。
    t.env.ok("changes.rollback", json!({"project": t.p.id, "items": items(&["add2", "unv"]), "deleteAdded": true})).await;
    assert!(!t.r.exists("add2") && t.r.exists("unv"));
}

#[tokio::test(flavor = "multi_thread")]
async fn hunks_of_clean_and_untracked_files() {
    let t = T::new().await;
    t.r.commit("clean", "a\nb\n", "base");
    t.r.write("new", "a\nb\n");
    assert_eq!(t.hunks("clean").await, Vec::<Value>::new());
    assert_eq!(t.hunks("new").await[0]["work"], json!([0, 2]));
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_lines_keeps_eol_and_rejects_stale() {
    let t = T::new().await;
    t.r.commit("f", "a\r\nb\r\nc\r\nd\r\ne\r\n", "base");
    t.r.write("f", "A\r\nb\r\nc\r\nd\r\nE\r\n");
    let h = t.env.ok("changes.hunks", json!({"project": t.p.id, "file": t.id("f")})).await;
    let sel = |hash: &Value| json!({"root": t.r.path, "path": "f", "selection": {"base": [[0, 1]], "work": [[0, 1]], "workHash": hash}});
    let bad = json!({"project": t.p.id, "items": [sel(&json!("x"))], "deleteAdded": false});
    assert_eq!(t.code("changes.rollback", bad).await, "staleSelection");
    t.env.ok("changes.rollback", json!({"project": t.p.id, "items": [sel(&h["workHash"])], "deleteAdded": false})).await;
    assert_eq!(t.r.read("f"), "a\r\nb\r\nc\r\nd\r\nE\r\n");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn rollback_lines_keeps_exec_bit() {
    use std::os::unix::fs::PermissionsExt;
    let t = T::new().await;
    t.r.write("s.sh", "a\nb\nc\n");
    let p = t.r.path.join("s.sh");
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "x"]);
    t.r.write("s.sh", "A\nb\nC\n");
    let h = t.env.ok("changes.hunks", json!({"project": t.p.id, "file": t.id("s.sh")})).await;
    let item = json!({"root": t.r.path, "path": "s.sh", "selection": {"base": [[0, 1]], "work": [[0, 1]], "workHash": h["workHash"]}});
    t.env.ok("changes.rollback", json!({"project": t.p.id, "items": [item], "deleteAdded": false})).await;
    assert_eq!(t.r.read("s.sh"), "a\nb\nC\n");
    assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o755);
}

#[tokio::test(flavor = "multi_thread")]
async fn add_delete_ignore() {
    let t = T::new().await;
    let trash = t.env.root_dir().join("trash");
    *t.env.eng.state.get::<TrashOverride>().0.write() = Some(trash.clone());
    t.r.commit(".gitignore", "*.log\r\n", "i");
    for f in ["d/a", "d/x.log", odd(), "z"] {
        t.r.write(f, "1");
    }
    let l = t.create("L").await;
    t.env.ok("changes.addToVcs", json!({"project": t.p.id, "files": [t.id("d"), t.id(odd())], "to": l})).await;
    assert_eq!(names(&t.get().await, "L"), ["d/a:added".to_string(), format!("{}:added", odd())]);
    // 被忽略的文件默认跳过，force 时加入。
    t.env.ok("changes.addToVcs", json!({"project": t.p.id, "files": [t.id("d/x.log")]})).await;
    assert!(names(&t.get().await, "Changes").is_empty());
    t.env.ok("changes.addToVcs", json!({"project": t.p.id, "files": [t.id("d/x.log")], "force": true})).await;
    assert_eq!(names(&t.get().await, "Changes"), ["d/x.log:added"]);

    t.env.ok("changes.deleteFiles", json!({"files": [t.id("z")]})).await;
    assert!(!t.r.exists("z") && std::fs::read_dir(&trash).unwrap().count() == 1);
    assert_eq!(t.code("changes.deleteFiles", json!({"files": [t.id("")]})).await, "invalidArgs");
    assert_eq!(t.code("changes.deleteFiles", json!({"files": [t.id(".git/config")]})).await, "invalidArgs");
    assert_eq!(t.code("changes.deleteFiles", json!({"files": [t.id("../x")]})).await, "invalidArgs");

    // 忽略：特殊字符转义，沿用 CRLF。
    t.r.write("sub/a [1]*.tmp".replace('*', if cfg!(windows) { "" } else { "*" }).as_str(), "1");
    let f = if cfg!(windows) { "sub/a [1].tmp" } else { "sub/a [1]*.tmp" };
    t.r.write("sub/a 1.tmp", "1");
    let files = json!([t.id(f)]);
    let ts = t.env.ok("changes.ignoreTargets", json!({"files": files})).await;
    assert_eq!(ts.as_array().unwrap().iter().map(|x| x["label"].as_str().unwrap()).collect::<Vec<_>>(), [".gitignore", ".git/info/exclude"]);
    t.env.ok("changes.ignore", json!({"files": files, "target": ts[0]["path"]})).await;
    assert!(t.r.read(".gitignore").ends_with(".tmp\r\n"));
    let s = t.get().await;
    assert_eq!(paths(&s["unversioned"]), ["sub/a 1.tmp"]);
    t.r.write("sub/.gitignore", "");
    t.r.write("dir/f", "1");
    let ts = t.env.ok("changes.ignoreTargets", json!({"files": [t.id("sub/a 1.tmp")]})).await;
    assert_eq!(ts[0]["label"], "sub/.gitignore");
    let ex = json!([t.id("dir/")]);
    let ts = t.env.ok("changes.ignoreTargets", json!({"files": ex})).await;
    t.env.ok("changes.ignore", json!({"files": ex, "target": ts[1]["path"]})).await;
    assert!(!paths(&t.get().await["unversioned"]).contains(&"dir/f"));
    assert_eq!(t.code("changes.ignore", json!({"files": ex, "target": t.r.path.join("a.txt")})).await, "invalidArgs");
}

/// 真实废纸篓，手动运行：cargo test -p gitcore --test changes -- --ignored
#[ignore]
#[tokio::test(flavor = "multi_thread")]
async fn real_trash() {
    let t = T::new().await;
    let f = format!("gitloom 废纸篓 '测试' {}.txt", gitcore::util::random_id());
    t.r.write(&f, "x");
    t.env.ok("changes.deleteFiles", json!({"files": [t.id(&f)]})).await;
    assert!(!t.r.exists(&f));
}

#[tokio::test(flavor = "multi_thread")]
async fn nested_repos_and_worktrees() {
    let env = TestEnv::new().await;
    let outer = env.repo("outer");
    outer.commit("a", "1\n", "a");
    let inner = TestRepo { path: outer.path.join("lib") };
    std::fs::create_dir_all(&inner.path).unwrap();
    inner.git(&["init", "-q"]);
    inner.commit("i", "1\n", "i");
    let wt = TestRepo { path: env.root_dir().join("wt 树") };
    outer.git(&["worktree", "add", "-q", "-b", "w", wt.path.to_str().unwrap()]);
    let p = env.eng.register_project(&outer.path, vec![outer.path.clone(), inner.path.clone(), wt.path.clone()]);
    inner.write("i", "2\n");
    wt.write("a", "wt\n");
    let s = env.ok("changes.get", json!({"project": p.id})).await;
    assert_eq!(s["unversioned"], json!([]));
    let c = s["changelists"][0]["changes"].as_array().unwrap();
    assert_eq!((c.len(), &c[0]["root"], &c[1]["root"]), (2, &json!(inner.path), &json!(wt.path)));
    let ts = env.ok("changes.ignoreTargets", json!({"files": [{"root": wt.path, "path": "zz"}]})).await;
    assert_eq!(ts[1]["path"], json!(common::native(outer.path.clone(), ".git/info/exclude")));
}

#[tokio::test(flavor = "multi_thread")]
async fn submodule_changes() {
    let env = TestEnv::new().await;
    let lib = env.repo("lib");
    let c1 = lib.commit("f", "1\n", "one");
    let r = env.repo("r");
    r.git(&["submodule", "add", "-q", lib.path.to_str().unwrap(), "sub"]);
    r.git(&["commit", "-qm", "sub"]);
    let sub = TestRepo { path: r.path.join("sub") };
    let p = env.open(&[&r]);
    let get = || env.ok("changes.refresh", json!({"project": p.id}));
    // 仅内部有改动时父仓库没有可提交的东西。
    sub.write("f", "2\n");
    assert!(names(&get().await, "Changes").is_empty());
    let c2 = sub.commit("f", "2\n", "two");
    let s = get().await;
    assert_eq!(names(&s, "Changes"), ["sub:modified"]);
    assert_eq!(s["changelists"][0]["changes"][0]["submodule"], true);
    for (r_, want) in [
        (json!({"kind": "revision", "root": r.path, "rev": "HEAD", "path": "sub"}), &c1),
        (json!({"kind": "index", "root": r.path, "path": "sub"}), &c1),
        (json!({"kind": "worktree", "root": r.path, "path": "sub"}), &c2),
    ] {
        let c = env.ok("content.load", json!({"ref": r_})).await;
        assert_eq!((&c["submoduleCommit"], &c["text"]), (&json!(want), &json!(format!("{want}\n"))));
    }
    // 索引里的指针已更新而检出仍是 HEAD 记录的提交（合并或解决冲突之后），提交会带上它，不能不显示。
    r.git(&["add", "sub"]);
    sub.git(&["checkout", "-q", &c1]);
    assert_eq!(names(&get().await, "Changes"), ["sub:modified"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn content_load_all_kinds() {
    let t = T::new().await;
    let load = |r: Value| t.env.ok("content.load", json!({"ref": r}));
    let rev = |rev: &str, p: &str| json!({"kind": "revision", "root": t.r.path, "rev": rev, "path": p});
    assert_eq!(load(rev("HEAD", "x")).await["exists"], false);
    t.r.commit(odd(), "一\r\n二\r\n", "one");
    t.r.write(odd(), "staged\n");
    t.r.git(&["add", "-A"]);
    t.r.write(odd(), "work\n");
    assert_eq!(load(rev("HEAD", odd())).await["text"], "一\n二\n");
    assert_eq!(load(rev("HEAD", odd())).await["eol"], "crlf");
    assert_eq!(load(json!({"kind": "index", "root": t.r.path, "path": odd()})).await["text"], "staged\n");
    let w = load(json!({"kind": "worktree", "root": t.r.path, "path": odd()})).await;
    assert_eq!((&w["text"], &w["hash"]), (&json!("work\n"), &json!(gitcore::util::sha1_hex(b"work\n"))));
    assert_eq!(load(json!({"kind": "empty"})).await["exists"], false);
    assert_eq!(load(json!({"kind": "text", "text": "a\r\nb"})).await["text"], "a\nb");
    assert_eq!(t.code("content.load", json!({"ref": rev("nope", "x")})).await, "notFound");
    assert_eq!(t.code("content.load", json!({"ref": rev("--output=x", "x")})).await, "invalidArgs");
    assert_eq!(t.code("content.load", json!({"ref": {"kind": "worktree", "root": t.r.path, "path": "../a"}})).await, "invalidArgs");

    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    std::fs::write(t.r.path.join("i.png"), png).unwrap();
    std::fs::write(t.r.path.join("raw"), [1u8, 0, 2]).unwrap();
    let i = load(json!({"kind": "worktree", "root": t.r.path, "path": "i.png"})).await;
    assert!(i["binary"] == true && i["imageDataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
    assert!(load(json!({"kind": "worktree", "root": t.r.path, "path": "raw"})).await.get("imageDataUrl").is_none());

    // LFS 指针如实显示；autocrlf 下版本内容与工作区换行一致。
    let ptr = "version https://git-lfs.github.com/spec/v1\noid sha256:aa\nsize 1\n";
    t.r.write(".gitattributes", "*.bin filter=lfs-missing -text\n*.t eol=crlf\n");
    t.r.commit("x.bin", ptr, "lfs");
    assert_eq!(load(rev("HEAD", "x.bin")).await["text"], ptr);
    t.r.commit("e.t", "a\r\nb\r\n", "eol");
    assert_eq!(t.r.git(&["cat-file", "-s", "HEAD:e.t"]), "4");
    assert_eq!(load(rev("HEAD", "e.t")).await["eol"], "crlf");

    // 冲突三方
    t.r.commit("c", "base\n", "c0");
    t.r.git(&["checkout", "-qb", "o"]);
    t.r.commit("c", "theirs\n", "c1");
    t.r.git(&["checkout", "-q", "main"]);
    t.r.commit("c", "ours\n", "c2");
    t.r.try_git(&["merge", "o"]);
    for (stage, want) in [(1, "base\n"), (2, "ours\n"), (3, "theirs\n")] {
        assert_eq!(load(json!({"kind": "index", "root": t.r.path, "path": "c", "stage": stage})).await["text"], want);
    }
    assert_eq!(load(json!({"kind": "index", "root": t.r.path, "path": "c"})).await["exists"], false);

    let big = std::fs::File::create(t.r.path.join("big")).unwrap();
    big.set_len(21 * 1024 * 1024).unwrap();
    let b = load(json!({"kind": "worktree", "root": t.r.path, "path": "big"})).await;
    assert_eq!((&b["tooLarge"], &b["text"], &b["size"]), (&json!(true), &json!(""), &json!(21 * 1024 * 1024)));
}

#[tokio::test(flavor = "multi_thread")]
async fn shelved_content_load() {
    let t = T::new().await;
    t.r.commit(odd(), "base\n", "one");
    t.r.write(odd(), "shelved\n");
    let id = t.env.ok("shelf.create", json!({"project": t.p.id, "items": [t.id(odd())], "description": "s"})).await["id"].clone();
    assert_eq!(t.r.read(odd()), "base\n");
    let shelf = |side: &str, id: &Value| json!({"ref": {"kind": "shelf", "project": t.p.id, "shelfId": id, "root": t.r.path, "path": odd(), "side": side}});
    for (side, want) in [("base", "base\n"), ("patched", "shelved\n")] {
        let c = t.env.ok("content.load", shelf(side, &id)).await;
        assert_eq!((&c["exists"], &c["text"]), (&json!(true), &json!(want)));
    }
    assert_eq!(t.code("content.load", shelf("base", &json!("none"))).await, "notFound");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn symlinks() {
    let t = T::new().await;
    std::os::unix::fs::symlink("目标 file", t.r.path.join("l")).unwrap();
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "l"]);
    for r in [json!({"kind": "worktree", "root": t.r.path, "path": "l"}), json!({"kind": "revision", "root": t.r.path, "rev": "HEAD", "path": "l"})] {
        let c = t.env.ok("content.load", json!({"ref": r})).await;
        assert_eq!((&c["text"], &c["isSymlink"]), (&json!("目标 file"), &json!(true)));
    }
    let save = json!({"file": t.id("l"), "text": "x", "encoding": "UTF-8", "bom": false, "eol": "lf", "expectedHash": null});
    assert_eq!(t.code("content.save", save).await, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn content_save() {
    let t = T::new().await;
    let save = |text: &str, enc: &str, bom: bool, eol: &str, hash: Value| json!({"file": t.id(odd()), "text": text, "encoding": enc, "bom": bom, "eol": eol, "expectedHash": hash});
    let h = t.env.ok("content.save", save("新\n", "GBK", false, "crlf", Value::Null)).await;
    let gbk = std::fs::read(t.r.path.join(odd())).unwrap();
    assert_eq!(gbk, b"\xD0\xC2\r\n");
    assert_eq!(h["hash"], gitcore::util::sha1_hex(&gbk));
    assert_eq!(t.code("content.save", save("x", "UTF-8", false, "lf", Value::Null)).await, "fileChanged");
    assert_eq!(t.code("content.save", save("x", "UTF-8", false, "lf", json!("bad"))).await, "fileChanged");
    assert_eq!(t.code("content.save", save("中", "windows-1252", false, "lf", h["hash"].clone())).await, "unencodable");
    t.env.ok("content.save", save("a\nb", "UTF-8", true, "lf", h["hash"].clone())).await;
    assert_eq!(std::fs::read(t.r.path.join(odd())).unwrap(), b"\xEF\xBB\xBFa\nb");
    // 不留下临时文件。
    assert_eq!(std::fs::read_dir(t.r.path.join(odd()).parent().unwrap()).unwrap().count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn content_copy() {
    let t = T::new().await;
    let (old, new) = (b"\x00\x01old".to_vec(), b"\x00\x02new".to_vec());
    std::fs::write(t.r.path.join("图 片.bin"), &old).unwrap();
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "bin"]);
    std::fs::write(t.r.path.join("图 片.bin"), &new).unwrap();
    let copy = |hash: Value| json!({"from": {"kind": "revision", "root": t.r.path, "rev": "HEAD", "path": "图 片.bin"}, "file": t.id("图 片.bin"), "expectedHash": hash});
    assert_eq!(t.code("content.copy", copy(json!("bad"))).await, "fileChanged");
    assert_eq!(std::fs::read(t.r.path.join("图 片.bin")).unwrap(), new);
    let r = t.env.ok("content.copy", copy(json!(gitcore::util::sha1_hex(&new)))).await;
    assert_eq!(std::fs::read(t.r.path.join("图 片.bin")).unwrap(), old);
    assert_eq!(r["hash"], gitcore::util::sha1_hex(&old));
}

#[tokio::test(flavor = "multi_thread")]
async fn many_unversioned_are_truncated() {
    let t = T::new().await;
    for d in 0..11 {
        std::fs::create_dir(t.r.path.join(format!("d{d}"))).unwrap();
        for i in 0..1000 {
            std::fs::write(t.r.path.join(format!("d{d}/{i}")), "").unwrap();
        }
    }
    let s = t.get().await;
    assert_eq!((s["unversioned"].as_array().unwrap().len(), &s["unversionedTotal"]), (10_000, &json!(11_000)));
    // 路径很多时分批执行，不超出命令行长度。
    let ids: Vec<Value> = s["unversioned"].as_array().unwrap().iter().take(3000).cloned().collect();
    t.env.ok("stage.add", json!({"files": ids})).await;
    assert_eq!(names(&t.get().await, "Changes").len(), 3000);
}

#[tokio::test(flavor = "multi_thread")]
async fn large_text_gives_preview() {
    let t = T::new().await;
    let line = "一行文字 0123456789\n";
    let text = line.repeat(21 * 1024 * 1024 / line.len());
    t.r.write("big.txt", &text);
    t.r.git(&["add", "-A"]);
    t.r.git(&["commit", "-qm", "big"]);
    for r in [json!({"kind": "worktree", "root": t.r.path, "path": "big.txt"}), json!({"kind": "revision", "root": t.r.path, "rev": "HEAD", "path": "big.txt"})] {
        let c = t.env.ok("content.load", json!({"ref": r})).await;
        let p = c["text"].as_str().unwrap();
        assert!(c["tooLarge"] == true && c["size"] == text.len() && c["hash"] == gitcore::util::sha1_hex(text.as_bytes()));
        assert!(!p.is_empty() && p.len() < 3 * 1024 * 1024 && p.ends_with(line) && text.starts_with(p));
    }
}

impl T {
    async fn rollback(&self, items: &[&str], delete_added: bool) -> Value {
        let items: Vec<Value> = items.iter().map(|p| self.id(p)).collect();
        self.env.ok("changes.rollback", json!({"project": self.p.id, "items": items, "deleteAdded": delete_added})).await["errors"].clone()
    }
    /// 回滚必须整体拒绝并列出 `files`，仓库状态不变。
    async fn refuses(&self, items: &[&str], delete_added: bool, files: &[&str]) {
        let before = self.r.git(&["status", "--porcelain", "-uall"]);
        let e = self.rollback(items, delete_added).await;
        assert_eq!((&e[0]["reason"], &e[0]["files"]), (&json!("wouldOverwrite"), &json!(files)), "{e}");
        assert_eq!(self.r.git(&["status", "--porcelain", "-uall"]), before);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_never_overwrites_files_at_restored_paths() {
    let t = T::new().await;
    t.r.commit("a.txt", &lines(5), "a");
    t.r.commit("m.txt", "m\n", "m");
    // 旧路径上又有了新文件；同一仓库里的其他条目也不应只回滚一半。
    t.r.git(&["mv", "a.txt", "b.txt"]);
    t.r.write("a.txt", "new\n");
    t.r.write("m.txt", "mine\n");
    t.refuses(&["b.txt", "m.txt"], false, &["a.txt"]).await;
    assert_eq!((t.r.read("a.txt"), t.r.read("m.txt")), ("new\n".into(), "mine\n".into()));
    // 旧路径的文件被忽略时同样保护。
    t.r.write(".git/info/exclude", "/a.txt\n");
    t.refuses(&["b.txt"], true, &["a.txt"]).await;
    // 内容与 HEAD 相同则没有损失。
    t.r.write("a.txt", &lines(5));
    assert_eq!(t.rollback(&["b.txt"], false).await, json!([]));
    assert!(!t.r.exists("b.txt") && t.r.exists("a.txt"));

    // 只从索引移除，磁盘上的内容改过。
    t.r.git(&["rm", "-q", "--cached", "a.txt"]);
    t.r.write("a.txt", "edited\n");
    t.refuses(&["a.txt"], false, &["a.txt"]).await;
    // 按行回滚删除时也不能写到它上面。
    let h = json!({"base": [[0, 1]], "work": [], "workHash": gitcore::util::sha1_hex(b"")});
    let it = json!([{"root": t.r.path, "path": "a.txt", "selection": h}]);
    let r = t.env.ok("changes.rollback", json!({"project": t.p.id, "items": it, "deleteAdded": false})).await;
    assert_eq!(r["errors"][0]["reason"], "wouldOverwrite");
    assert_eq!(t.r.read("a.txt"), "edited\n");
    // 重新加入后是普通修改，可以回滚。
    t.r.git(&["add", "-f", "a.txt"]);
    assert_eq!(t.rollback(&["a.txt"], false).await, json!([]));
    assert_eq!(t.r.read("a.txt"), lines(5));
}

/// 搁置复用同一回滚：内容已存入搁置，工作区保持原样并说明原因。
#[tokio::test(flavor = "multi_thread")]
async fn shelving_a_rename_keeps_new_file_at_old_path() {
    let t = T::new().await;
    t.r.commit("utils.js", &lines(5), "base");
    t.r.git(&["mv", "utils.js", "core.js"]);
    t.r.write("utils.js", "new\n");
    let it = json!([{"root": t.r.path, "path": "core.js", "oldPath": "utils.js"}]);
    let e = t.env.rpc("shelf.create", json!({"project": t.p.id, "items": it, "description": "s"})).await.unwrap_err();
    assert_eq!(e.code, "rollbackFailed");
    let d = e.details.unwrap();
    assert_eq!((&d["errors"][0]["reason"], &d["errors"][0]["files"]), (&json!("wouldOverwrite"), &json!(["utils.js"])));
    assert_eq!((t.r.read("utils.js"), t.r.read("core.js")), ("new\n".into(), lines(5)));
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_never_replaces_directories_or_files_in_the_way() {
    let t = T::new().await;
    t.r.write("config", "c\n");
    t.r.write("dir/a.json", "a\n");
    t.r.commit("x", "x\n", "base");
    std::fs::remove_file(t.r.path.join("config")).unwrap();
    t.r.write("config/sub/new.json", "new\n");
    t.refuses(&["config"], false, &["config/sub/new.json"]).await;
    std::fs::remove_dir_all(t.r.path.join("dir")).unwrap();
    t.r.write("dir", "file\n");
    t.refuses(&["dir/a.json"], false, &["dir"]).await;
    // 挡路的文件已加入版本控制但没有选中，或选中却要求保留本地副本，同样不能丢。
    t.r.git(&["add", "-A"]);
    t.refuses(&["config"], true, &["config/sub/new.json"]).await;
    t.refuses(&["dir/a.json", "dir"], false, &["dir"]).await;
    // 用户明确要求删除挡路的新文件时正常恢复。
    assert_eq!(t.rollback(&["config", "config/sub/new.json", "dir/a.json", "dir"], true).await, json!([]));
    assert_eq!((t.r.read("config"), t.r.read("dir/a.json")), ("c\n".into(), "a\n".into()));
    assert_eq!(t.r.git(&["status", "--porcelain"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_case_only_rename() {
    let t = T::new().await;
    t.r.commit("d/Name.txt", &lines(5), "base");
    t.r.git(&["mv", "d/Name.txt", "d/name.txt"]);
    t.r.write("d/name.txt", &format!("{}more\n", lines(5)));
    assert_eq!(t.rollback(&["d/name.txt"], false).await, json!([]));
    assert_eq!(t.r.read("d/Name.txt"), lines(5));
    assert_eq!(t.r.git(&["status", "--porcelain"]), "");
}

/// 同一改动块分两次提交：第二次不能按第一次提交前的边界合成。
#[tokio::test(flavor = "multi_thread")]
async fn partial_commits_of_one_block_in_inactive_list() {
    let t = T::new().await;
    t.r.commit("a", "a\nb\n", "base");
    t.r.write("a", "A\nB\n");
    t.get().await;
    let l = t.create("L").await;
    t.env.ok("changes.move", json!({"project": t.p.id, "items": [t.id("a")], "to": l})).await;
    for (line, want) in [(1, "a\nB"), (0, "A\nB")] {
        let h = t.env.ok("changes.hunks", json!({"project": t.p.id, "file": t.id("a")})).await;
        assert!(h["hunks"].as_array().unwrap().iter().all(|h| h["changelistId"] == json!(l)), "{h}");
        let it = json!([{"root": t.r.path, "path": "a", "selection": {"base": [[line, line + 1]], "work": [[line, line + 1]], "workHash": h["workHash"]}}]);
        let r = t.env.ok("commit.run", json!({"project": t.p.id, "items": it, "message": "m", "options": {}})).await;
        assert_eq!(r["errors"], json!([]));
        assert_eq!(t.r.git(&["show", "HEAD:a"]), want);
    }
    assert_eq!(t.r.git(&["status", "--porcelain"]), "");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_changelists_are_not_overwritten() {
    use std::os::unix::fs::PermissionsExt;
    let t = T::new().await;
    t.r.commit("f", &lines(20), "base");
    t.r.write("f", &lines(20).replace("line 2\n", "B\n").replace("line 18\n", "C\n"));
    t.get().await;
    let l = t.create("IMPORTANT").await;
    let h = t.hunks("f").await;
    t.env.ok("changes.moveHunks", json!({"project": t.p.id, "file": t.id("f"), "hunks": [{"base": h[0]["base"], "work": h[0]["work"]}], "to": l})).await;
    let lists = t.p.data_dir.join("changelists.json");
    let partial = std::fs::read_dir(t.p.data_dir.join("partial")).unwrap().next().unwrap().unwrap().path();
    let reopen = || async {
        let e = gitcore::Engine::new(gitcore::EngineOptions { data_dir: t.env.eng.data_dir.clone(), helper_exe: "x".into(), sink: Arc::new(|_| {}) }).await.unwrap();
        e.register_project(&t.r.path, vec![t.r.path.clone()]);
        e
    };
    let get = |e: Arc<gitcore::Engine>| {
        let a = json!({"project": t.p.id});
        async move { gitcore::rpc::rpc(&e, "changes.get", a).await }
    };
    let mode = |p: &std::path::Path, m| std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap();
    for f in [&lists, &partial] {
        let before = std::fs::read(f).unwrap();
        mode(f, 0);
        let e = reopen().await;
        assert_eq!(get(e.clone()).await.unwrap_err().code, "changelistsUnreadable");
        mode(f, 0o644);
        assert_eq!(std::fs::read(f).unwrap(), before);
        // 恢复可读后同一会话内即可继续使用。
        let s = get(e).await.unwrap();
        assert_eq!((names(&s, "IMPORTANT").len(), names(&s, "Changes").len()), (1, 1));
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn ignore_files_behind_symlinks() {
    use std::os::unix::fs::symlink;
    let t = T::new().await;
    t.r.commit("shared/ignore", "x\n", "base");
    symlink("shared/ignore", t.r.path.join(".gitignore")).unwrap();
    t.r.write("sub/log.txt", "1");
    let files = json!([t.id("sub/log.txt")]);
    // git 不读取符号链接形式的 .gitignore，写进去也不生效，因此不作为候选。
    let ts = t.env.ok("changes.ignoreTargets", json!({"files": files})).await;
    assert_eq!(ts.as_array().unwrap().iter().map(|x| x["kind"].as_str().unwrap()).collect::<Vec<_>>(), ["exclude"]);
    let a = json!({"files": files, "target": t.r.path.join(".gitignore")});
    assert_eq!(t.code("changes.ignore", a).await, "invalidArgs");
    // info/exclude 会被跟随：写入链接指向的文件，链接保留。
    let (ex, real) = (t.r.path.join(".git/info/exclude"), t.env.root_dir().join("my-excludes"));
    std::fs::write(&real, "y\n").unwrap();
    let _ = std::fs::remove_file(&ex);
    symlink(&real, &ex).unwrap();
    t.env.ok("changes.ignore", json!({"files": files, "target": ts[0]["path"]})).await;
    assert!(ex.symlink_metadata().unwrap().file_type().is_symlink());
    assert_eq!(std::fs::read_to_string(&real).unwrap(), "y\n/sub/log.txt\n");
    assert!(!paths(&t.get().await["unversioned"]).contains(&"sub/log.txt"));
}
