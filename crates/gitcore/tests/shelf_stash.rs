mod common;
use common::{TestEnv, TestRepo};
use gitcore::modules::preserve::{self, Saved};
use gitcore::modules::shelf::load_content;
use serde_json::{json, Value};

const ODD: &str = "目录 a/it's \"引号\" [x]*.txt";
/// Windows 文件名不允许引号与星号。
/// 当作通配符时会匹配 a.txt 的文件名；Windows 文件名不能含星号。
const GLOB: &str = if cfg!(windows) { "[a].txt" } else { "*.txt" };

fn odd() -> &'static str {
    if cfg!(windows) { "目录 a/it's 引号 [x].txt" } else { ODD }
}

fn item(r: &TestRepo, path: &str) -> Value {
    json!({"root": r.path, "path": path})
}
fn status(r: &TestRepo) -> String {
    r.git(&["-c", "core.quotepath=false", "status", "--porcelain", "-uall"])
}
fn bytes(r: &TestRepo, p: &str) -> Vec<u8> {
    std::fs::read(r.path.join(p)).unwrap()
}
fn put(r: &TestRepo, p: &str, b: &[u8]) {
    std::fs::write(r.path.join(p), b).unwrap();
}
fn selection(work: &[u8], base: &[(usize, usize)], w: &[(usize, usize)]) -> Value {
    json!({"base": base, "work": w, "workHash": gitcore::util::sha1_hex(work)})
}

struct Shelf<'a> {
    env: &'a TestEnv,
    pid: String,
}
impl<'a> Shelf<'a> {
    fn new(env: &'a TestEnv, repos: &[&TestRepo]) -> Self {
        Self { env, pid: env.open(repos).id.clone() }
    }
    async fn create(&self, items: Vec<Value>, desc: &str) -> String {
        let v = self.env.ok("shelf.create", json!({"project": self.pid, "items": items, "description": desc})).await;
        v["id"].as_str().unwrap().to_string()
    }
    async fn list(&self) -> Vec<Value> {
        self.env.ok("shelf.list", json!({"project": self.pid})).await.as_array().unwrap().clone()
    }
    async fn all(&self) -> Vec<Value> {
        self.env.ok("shelf.list", json!({"project": self.pid, "includeDeleted": true})).await.as_array().unwrap().clone()
    }
    async fn unshelve(&self, id: &str, remove: bool) -> Value {
        self.env.ok("shelf.unshelve", json!({"project": self.pid, "id": id, "removeApplied": remove})).await
    }
    async fn call(&self, cmd: &str, mut extra: Value) -> Value {
        extra["project"] = json!(self.pid);
        self.env.ok(cmd, extra).await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn shelve_roundtrip_all_kinds() {
    let env = TestEnv::new().await;
    let r = env.repo("仓库 a");
    let bin = [0u8, 1, 2, 255, 0, 10];
    r.write("mod.txt", "1\n2\n3\n");
    r.write("crlf.txt", "a\r\nb\r\n");
    r.write("del.txt", "gone\n");
    r.write("old name.txt", "r1\nr2\nr3\nr4\nr5\n");
    put(&r, "b.bin", &bin);
    r.commit(odd(), "x\n", "init");
    let sh = Shelf::new(&env, &[&r]);

    r.write("mod.txt", "1\n2x\n3\n");
    r.write("crlf.txt", "a\r\nB\r\n");
    std::fs::remove_file(r.path.join("del.txt")).unwrap();
    r.git(&["mv", "old name.txt", "新 name.txt"]);
    r.write("新 name.txt", "r1\nr2\nr3\nr4\nr5!\n");
    put(&r, "b.bin", &[9, 0, 9]);
    r.write(odd(), "y\n");
    r.write("added.txt", "new\n");
    r.git(&["add", "added.txt"]);
    r.write("dir/un tracked.txt", "u");
    let paths = ["mod.txt", "crlf.txt", "del.txt", "b.bin", odd(), "added.txt", "dir/un tracked.txt"];
    let mut items: Vec<Value> = paths.iter().map(|p| item(&r, p)).collect();
    items.push(json!({"root": r.path, "path": "新 name.txt", "oldPath": "old name.txt"}));
    let id = sh.create(items, "多行\n描述").await;

    assert_eq!(status(&r), "");
    assert!(!r.path.join("dir").exists() && r.exists("old name.txt"));
    let l = sh.list().await;
    assert_eq!((l.len(), l[0]["description"].as_str().unwrap(), l[0]["changes"].as_array().unwrap().len()), (1, "多行 描述", 8));
    let find = |p: &str| l[0]["changes"].as_array().unwrap().iter().find(|c| c["path"] == p).unwrap().clone();
    assert_eq!(find("新 name.txt")["status"], "renamed");
    assert_eq!(find("新 name.txt")["oldPath"], "old name.txt");
    assert_eq!((find("b.bin")["binary"].as_bool(), find("del.txt")["status"].as_str()), (Some(true), Some("deleted")));
    assert_eq!((find("mod.txt")["additions"].as_u64(), find("added.txt")["status"].as_str()), (Some(1), Some("added")));
    assert!(!env.events_named("shelf.changed").is_empty());
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "b.bin", "base").await.unwrap().unwrap(), bin);
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "crlf.txt", "patched").await.unwrap().unwrap(), b"a\r\nB\r\n");
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "del.txt", "patched").await.unwrap(), None);
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "nope", "base").await.unwrap_err().code, "notFound");

    let res = sh.unshelve(&id, false).await;
    assert_eq!((res["applied"].as_u64(), &res["errors"], &res["conflicts"]), (Some(8), &json!([]), &json!([])));
    assert_eq!(bytes(&r, "crlf.txt"), b"a\r\nB\r\n");
    assert_eq!(bytes(&r, "b.bin"), [9, 0, 9]);
    assert_eq!((r.read("新 name.txt"), r.read("dir/un tracked.txt"), r.read(odd())), ("r1\nr2\nr3\nr4\nr5!\n".into(), "u".into(), "y\n".into()));
    assert!(!r.exists("del.txt") && !r.exists("old name.txt"));
    assert!(status(&r).contains("R") && status(&r).contains("A  added.txt"));
    // 再次应用：全部已包含，视为成功；未勾选移除时搁置原样保留。
    assert_eq!(sh.unshelve(&id, false).await["applied"], 8);
    assert_eq!(sh.list().await[0]["recycled"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn unshelve_merges_and_reports_conflicts() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("clean.txt", "1\n2\n3\n4\n5\n6\n7\n");
    r.write("del.txt", "d\n");
    r.write("eol.txt", "1\n2\n3\n4\n5\n");
    put(&r, "b.bin", &[0, 1]);
    r.commit("bad.txt", "a\nb\nc\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("clean.txt", "1\n2\n3\n4\n5\n6\n7!\n");
    r.write("eol.txt", "1\n2\n3\n4\n5!\n");
    r.write("bad.txt", "a\nmine\nc\n");
    r.write("new.txt", "mine\n");
    put(&r, "b.bin", &[0, 2]);
    std::fs::remove_file(r.path.join("del.txt")).unwrap();
    let items = ["clean.txt", "bad.txt", "b.bin", "del.txt", "eol.txt", "new.txt"].iter().map(|p| item(&r, p)).collect();
    let id = sh.create(items, "s").await;
    r.write("clean.txt", "1!\n2\n3\n4\n5\n6\n7\n");
    r.write("eol.txt", "1!\r\n2\r\n3\r\n4\r\n5\r\n");
    r.write("del.txt", "changed\n");
    r.write("new.txt", "other\n");
    put(&r, "b.bin", &[0, 3]);
    r.write("bad.txt", "a\ntheirs\nc\n");

    let res = sh.unshelve(&id, true).await;
    assert_eq!(res["applied"], 2);
    assert_eq!(r.read("clean.txt"), "1!\n2\n3\n4\n5\n6\n7!\n");
    // 本地换行格式保持不变。
    assert_eq!(r.read("eol.txt"), "1!\r\n2\r\n3\r\n4\r\n5!\r\n");
    // 冲突与二进制不改动工作区。
    assert_eq!((r.read("bad.txt"), r.read("del.txt"), bytes(&r, "b.bin")), ("a\ntheirs\nc\n".into(), "changed\n".into(), vec![0, 3]));
    let c = res["conflicts"].as_array().unwrap();
    assert_eq!(c.len(), 3);
    let bad = c.iter().find(|c| c["path"] == "bad.txt").unwrap();
    assert_eq!((&bad["local"], &bad["base"], &bad["patched"]), (&json!("a\ntheirs\nc\n"), &json!("a\nb\nc\n"), &json!("a\nmine\nc\n")));
    assert_eq!((&res["errors"][0]["reason"], &res["errors"][0]["files"]), (&json!("binaryConflict"), &json!(["b.bin"])));
    // 成功的两个移到“已应用”，其余留在原搁置。
    let l = sh.list().await;
    assert_eq!(l.len(), 2);
    let keep = l.iter().find(|x| x["id"] == id.as_str()).unwrap();
    let done = l.iter().find(|x| x["recycled"] == true).unwrap();
    assert_eq!((keep["recycled"].as_bool(), keep["changes"].as_array().unwrap().len(), done["changes"].as_array().unwrap().len()), (Some(false), 4, 2));
    // 用户在合并界面处理完后把该文件标记为已应用。
    sh.call("shelf.markApplied", json!({"id": id, "files": [item(&r, "bad.txt")]})).await;
    assert_eq!(sh.list().await.iter().find(|x| x["id"] == id.as_str()).unwrap()["changes"].as_array().unwrap().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_shelve_and_partial_unshelve() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f.txt", "1\n2\n3\n4\n5\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    let work = "1!\n2\n3\n4\n5!\n";
    r.write("f.txt", work);
    r.write("新.txt", "a\nb\nc\n");
    let items = vec![
        json!({"root": r.path, "path": "f.txt", "selection": selection(work.as_bytes(), &[(0, 1)], &[(0, 1)])}),
        json!({"root": r.path, "path": "新.txt", "selection": selection(b"a\nb\nc\n", &[], &[(1, 2)])}),
    ];
    let id = sh.create(items, "part").await;
    assert_eq!(r.read("f.txt"), "1\n2\n3\n4\n5!\n");
    // 新文件只搁置一行，其余行必须还在。
    assert_eq!(r.read("新.txt"), "a\nc\n");
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "f.txt", "patched").await.unwrap().unwrap(), b"1!\n2\n3\n4\n5\n");

    let v = sh.call("shelf.unshelve", json!({"id": id, "files": [item(&r, "f.txt")], "removeApplied": true})).await;
    assert_eq!(v["applied"], 1);
    assert_eq!(r.read("f.txt"), work);
    let l = sh.list().await;
    assert_eq!(l.iter().find(|x| x["id"] == id.as_str()).unwrap()["changes"][0]["path"], "新.txt");

    let stale = json!({"root": r.path, "path": "f.txt", "selection": selection(b"other", &[(0, 1)], &[(0, 1)])});
    let e = env.rpc("shelf.create", json!({"project": sh.pid, "items": [stale], "description": ""})).await.unwrap_err();
    assert_eq!(e.code, "staleSelection");
    assert_eq!(r.read("f.txt"), work);
    let e = env.rpc("shelf.unshelve", json!({"project": sh.pid, "id": id, "files": [item(&r, "none")], "removeApplied": true})).await.unwrap_err();
    assert_eq!(e.code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn keep_local_and_failures_leave_worktree() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("f", "2\n");
    let base = json!({"project": sh.pid, "items": [item(&r, "f")], "description": "k", "keepLocal": true});
    env.ok("shelf.create", base).await;
    assert_eq!((r.read("f"), sh.list().await.len()), ("2\n".into(), 1));
    // 没有改动的文件、目录、越界路径。
    r.git(&["checkout", "-q", "f"]);
    let e = env.rpc("shelf.create", json!({"project": sh.pid, "items": [item(&r, "f")], "description": ""})).await.unwrap_err();
    assert_eq!(e.code, "nothingToShelve");
    let e = env.rpc("shelf.create", json!({"project": sh.pid, "items": [item(&r, "../x")], "description": ""})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
    let e = env.rpc("shelf.create", json!({"project": sh.pid, "items": [{"root": "/nowhere", "path": "f"}], "description": ""})).await.unwrap_err();
    assert_eq!(e.code, "invalidArgs");
    // 未解决冲突的文件不能搁置。
    r.git(&["checkout", "-qb", "b"]);
    r.commit("f", "b\n", "b");
    r.git(&["checkout", "-q", "main"]);
    r.commit("f", "m\n", "m");
    assert!(!r.try_git(&["merge", "b"]).0);
    let e = env.rpc("shelf.create", json!({"project": sh.pid, "items": [item(&r, "f")], "description": ""})).await.unwrap_err();
    assert_eq!(e.code, "unmerged");
    assert!(r.read("f").contains("<<<<<<<"));
    assert_eq!(sh.list().await.len(), 1);
    // 失败不留残留目录。
    let dir = env.eng.project(&sh.pid).unwrap().data_dir.join("shelf");
    assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn lifecycle_delete_restore_clean() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a", "1\n");
    r.commit("b", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a", "2\n");
    r.write("b", "2\n");
    let id = sh.create(vec![item(&r, "a"), item(&r, "b")], "one").await;
    sh.call("shelf.rename", json!({"id": id, "description": "二\nx"})).await;
    sh.call("shelf.rename", json!({"id": id, "description": "  "})).await;
    assert_eq!(sh.list().await[0]["description"], "二 x");
    // 部分删除：删掉的进入最近删除。
    sh.call("shelf.delete", json!({"id": id, "files": [item(&r, "a")]})).await;
    let l = sh.all().await;
    let del = l.iter().find(|x| x["deleted"] == true).unwrap();
    assert_eq!((l.len(), &del["changes"][0]["path"]), (2, &json!("a")));
    let del_id = del["id"].as_str().unwrap().to_string();
    sh.call("shelf.restore", json!({"id": del_id})).await;
    assert_eq!(sh.list().await.len(), 2);
    assert_eq!(sh.unshelve(&del_id, true).await["applied"], 1);
    assert_eq!(r.read("a"), "2\n");
    sh.call("shelf.cleanRecycled", json!({})).await;
    assert_eq!(sh.all().await.len(), 1);
    // 第一次删除可恢复，第二次彻底删除。
    sh.call("shelf.delete", json!({"id": id})).await;
    assert_eq!((sh.list().await.len(), sh.all().await.len()), (0, 1));
    sh.call("shelf.delete", json!({"id": id})).await;
    assert_eq!(sh.all().await.len(), 0);
    let id = sh.create(vec![item(&r, "a")], "p").await;
    sh.call("shelf.delete", json!({"id": id, "permanent": true})).await;
    assert_eq!(sh.all().await.len(), 0);
    for bad in ["../x", "", "nope"] {
        assert!(env.rpc("shelf.rename", json!({"project": sh.pid, "id": bad, "description": "x"})).await.is_err());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn old_deleted_shelves_are_purged() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a", "2\n");
    let id = sh.create(vec![item(&r, "a")], "x").await;
    sh.call("shelf.delete", json!({"id": id})).await;
    let p = env.eng.project(&sh.pid).unwrap().data_dir.join("shelf").join(&id).join("shelf.json");
    let mut m: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
    m["time"] = json!(gitcore::util::now_ms() - 8 * 24 * 3600 * 1000);
    std::fs::write(&p, m.to_string()).unwrap();
    assert_eq!(sh.all().await.len(), 0);
    assert!(!p.parent().unwrap().exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn damaged_content_is_not_written_back() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a", "2\n");
    let id = sh.create(vec![item(&r, "a")], "x").await;
    std::fs::write(env.eng.project(&sh.pid).unwrap().data_dir.join("shelf").join(&id).join("0.patched"), "junk").unwrap();
    let v = sh.unshelve(&id, true).await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"]), (&json!(0), &json!("shelfCorrupted")));
    assert_eq!((r.read("a"), sh.list().await.len()), ("1\n".into(), 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn multi_repo_empty_repo_worktree_and_detached() {
    let env = TestEnv::new().await;
    let (a, b) = (env.repo("a"), env.repo("b"));
    a.commit("f", "1\n", "init");
    a.git(&["checkout", "-q", "--detach"]);
    a.git(&["worktree", "add", "-q", "../wt 工作树", "main"]);
    let w = TestRepo { path: env.root_dir().join("wt 工作树") };
    let sh = Shelf::new(&env, &[&a, &b, &w]);
    a.write("f", "2\n");
    w.write("f", "w\n");
    b.write("首个.txt", "b\n");
    b.git(&["add", "-A"]);
    b.write("raw", "r\n");
    let id = sh.create(vec![item(&a, "f"), item(&b, "首个.txt"), item(&b, "raw"), item(&w, "f")], "multi").await;
    assert_eq!((a.read("f"), w.read("f"), b.exists("首个.txt"), b.exists("raw")), ("1\n".into(), "1\n".into(), false, false));
    assert_eq!(sh.unshelve(&id, true).await["applied"], 4);
    assert_eq!((a.read("f"), w.read("f"), b.read("首个.txt"), b.read("raw")), ("2\n".into(), "w\n".into(), "b\n".into(), "r\n".into()));
    assert_eq!(sh.list().await[0]["recycled"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn autocrlf_is_not_a_conflict() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n2\n3\n", "init");
    r.git(&["config", "core.autocrlf", "true"]);
    r.write("f", "1\r\n2x\r\n3\r\n");
    let sh = Shelf::new(&env, &[&r]);
    let id = sh.create(vec![item(&r, "f")], "x").await;
    assert_eq!(bytes(&r, "f"), b"1\r\n2\r\n3\r\n");
    assert_eq!(sh.unshelve(&id, true).await["conflicts"], json!([]));
    assert_eq!(bytes(&r, "f"), b"1\r\n2x\r\n3\r\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_target_and_missing_source() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("keep", "k\n");
    r.commit("old", "1\n2\n3\n4\n5\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.git(&["mv", "old", "new"]);
    r.write("new", "1\n2\n3\n4\n5!\n");
    r.write("keep", "K\n");
    let id = sh.create(vec![json!({"root": r.path, "path": "new", "oldPath": "old"}), item(&r, "keep")], "mv").await;
    // 原文件在别处被修改：改动合并进新文件。
    r.commit("old", "1!\n2\n3\n4\n5\n", "edit");
    std::fs::remove_file(r.path.join("keep")).unwrap();
    let v = sh.unshelve(&id, false).await;
    assert_eq!((&v["applied"], &v["errors"][0]["reason"], &v["errors"][0]["files"]), (&json!(1), &json!("notFound"), &json!(["keep"])));
    assert_eq!(r.read("new"), "1!\n2\n3\n4\n5!\n");
    assert!(!r.exists("old"));
    r.write("old", "again\n");
    let v = sh.unshelve(&id, false).await;
    assert_eq!(v["errors"][0]["reason"], "targetExists");
}

#[tokio::test(flavor = "multi_thread")]
async fn case_only_rename_survives() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("readme.md", "1\n2\n3\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.git(&["mv", "readme.md", "README.md"]);
    let id = sh.create(vec![json!({"root": r.path, "path": "README.md", "oldPath": "readme.md"})], "case").await;
    assert_eq!((r.read("readme.md"), status(&r)), ("1\n2\n3\n".into(), "".into()));
    assert_eq!(sh.unshelve(&id, true).await["applied"], 1);
    let names: Vec<String> = std::fs::read_dir(&r.path).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n != ".git").collect();
    assert_eq!(names, ["README.md"]);
    assert_eq!((r.git(&["ls-files"]), status(&r)), ("README.md".into(), "R  readme.md -> README.md".into()));
}

/// core.filemode=false（Windows、exFAT）时重命名不能丢掉执行位。
#[tokio::test(flavor = "multi_thread")]
async fn renamed_script_stays_executable_without_filemode() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.git(&["config", "core.filemode", "false"]);
    r.write("a.sh", "#!/bin/sh\n1\n2\n");
    r.write("t", "t\n");
    r.git(&["add", "-A"]);
    r.git(&["update-index", "--chmod=+x", "a.sh"]);
    r.git(&["commit", "-qm", "init"]);
    let sh = Shelf::new(&env, &[&r]);
    r.git(&["mv", "a.sh", "b.sh"]);
    let id = sh.create(vec![json!({"root": r.path, "path": "b.sh", "oldPath": "a.sh"})], "s").await;
    assert_eq!(sh.unshelve(&id, true).await["applied"], 1);
    assert!(r.git(&["ls-files", "-s", "b.sh"]).starts_with("100755 "));
    assert_eq!(status(&r), "R  a.sh -> b.sh");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn modes_and_symlinks() {
    use std::os::unix::fs::PermissionsExt;
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("run.sh", "#!/bin/sh\n");
    std::os::unix::fs::symlink("run.sh", r.path.join("link")).unwrap();
    r.commit("t", "t", "init");
    let sh = Shelf::new(&env, &[&r]);
    let exec = |r: &TestRepo| std::fs::metadata(r.path.join("run.sh")).unwrap().permissions().mode() & 0o111;
    std::fs::set_permissions(r.path.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::remove_file(r.path.join("link")).unwrap();
    std::os::unix::fs::symlink("目标", r.path.join("link")).unwrap();
    let id = sh.create(vec![item(&r, "run.sh"), item(&r, "link")], "m").await;
    assert_eq!((exec(&r), status(&r)), (0, "".into()));
    assert_eq!(sh.unshelve(&id, true).await["applied"], 2);
    assert_ne!(exec(&r), 0);
    assert_eq!(std::fs::read_link(r.path.join("link")).unwrap(), std::path::PathBuf::from("目标"));
}

#[tokio::test(flavor = "multi_thread")]
async fn export_patch_applies_with_git() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("old", "1\n2\n3\n4\n5\n");
    put(&r, "b.bin", &[0, 1, 2]);
    r.commit(odd(), "a\n", "init");
    r.git(&["mv", "old", "new"]);
    r.write("new", "1\n2\n3\n4\n5!\n");
    put(&r, "b.bin", &[0, 9, 9]);
    r.write(odd(), "b\n");
    r.write("n/新", "no eol");
    let sh = Shelf::new(&env, &[&r]);
    let id = sh.create(vec![json!({"root": r.path, "path": "new", "oldPath": "old"}), item(&r, "b.bin"), item(&r, odd()), item(&r, "n/新")], "e").await;
    let objects = r.git(&["count-objects"]);
    let v = sh.call("shelf.exportPatch", json!({"id": id})).await;
    // 导出过程不得向用户仓库写入对象。
    assert_eq!(r.git(&["count-objects"]), objects);
    let f = env.root_dir().join("x.patch");
    std::fs::write(&f, v["text"].as_str().unwrap()).unwrap();
    r.git(&["apply", f.to_str().unwrap()]);
    assert_eq!((r.read("new"), r.read(odd()), r.read("n/新"), bytes(&r, "b.bin")), ("1\n2\n3\n4\n5!\n".into(), "b\n".into(), "no eol".into(), vec![0, 9, 9]));
    let one = sh.call("shelf.exportPatch", json!({"id": id, "files": [item(&r, "b.bin")]})).await;
    assert!(!one["text"].as_str().unwrap().contains("rename"));
}

#[tokio::test(flavor = "multi_thread")]
async fn import_reports_unreadable_files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    let v = sh.call("shelf.import", json!({"paths": [env.root_dir().join("missing.patch")]})).await;
    assert_eq!((v["ids"].as_array().unwrap().len(), v["errors"].as_array().unwrap().len()), (0, 1));
    assert_eq!(sh.list().await.len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn import_patch_files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("d", "x\n");
    put(&r, "b.bin", &[0, 1, 2]);
    r.commit("目录/f.txt", "1\n2\n3\n4\n5\n", "init");
    r.write("目录/f.txt", "1\n2x\n3\n4\n5\n");
    r.write("new file", "n");
    put(&r, "b.bin", &[0, 7, 7]);
    std::fs::remove_file(r.path.join("d")).unwrap();
    r.git(&["add", "-A"]);
    let text = r.git(&["-c", "core.quotepath=false", "diff", "--cached", "--binary", "--full-index"]) + "\n";
    r.git(&["reset", "-q", "--hard"]);
    let dir = env.root_dir().join("补丁/sub");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("my_fix.patch"), &text).unwrap();
    std::fs::write(dir.join("ignored.txt"), &text).unwrap();
    let sh = Shelf::new(&env, &[&r]);
    let v = sh.call("shelf.import", json!({"paths": [env.root_dir().join("补丁")]})).await;
    assert_eq!((v["ids"].as_array().unwrap().len(), &v["errors"]), (1, &json!([])));
    let id = v["ids"][0].as_str().unwrap().to_string();
    assert_eq!(sh.list().await[0]["description"], "my fix");
    assert_eq!(load_content(&env.eng, &sh.pid, &id, &r.path, "目录/f.txt", "base").await.unwrap().unwrap(), b"1\n2\n3\n4\n5\n");
    let v = sh.unshelve(&id, true).await;
    assert_eq!(v["applied"], 4, "{v}");
    assert_eq!((r.read("目录/f.txt"), r.read("new file"), r.exists("d"), bytes(&r, "b.bin")), ("1\n2x\n3\n4\n5\n".into(), "n".into(), false, vec![0, 7, 7]));
}

#[tokio::test(flavor = "multi_thread")]
async fn import_without_matching_base() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("f.txt", "totally\ndifferent\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    let p = env.root_dir().join("x.diff");
    std::fs::write(&p, "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n").unwrap();
    let id = sh.call("shelf.import", json!({"paths": [p]})).await["ids"][0].as_str().unwrap().to_string();
    let v = sh.unshelve(&id, true).await;
    assert_eq!((&v["applied"], &v["conflicts"][0]["base"], &v["conflicts"][0]["patched"]), (&json!(0), &json!("alpha\nbeta\ngamma\ntotally\ndifferent\n"), &json!("alpha\nBETA\ngamma\ntotally\ndifferent\n")));
    // 基准后来出现，补丁即可直接应用。
    r.write("f.txt", "alpha\nbeta\ngamma\n");
    assert_eq!(sh.unshelve(&id, true).await["applied"], 1);
    assert_eq!(r.read("f.txt"), "alpha\nBETA\ngamma\n");
    // 指向 .git 内部的补丁必须拒绝。
    std::fs::write(env.root_dir().join("evil.patch"), "diff --git a/.git/hooks/x b/.git/hooks/x\nnew file mode 100755\n--- /dev/null\n+++ b/.git/hooks/x\n@@ -0,0 +1 @@\n+evil\n").unwrap();
    let v = sh.call("shelf.import", json!({"paths": [env.root_dir().join("evil.patch")]})).await;
    assert_eq!((v["ids"].as_array().unwrap().len(), v["errors"].as_array().unwrap().len()), (0, 1));
}

// ---------- stash ----------

async fn stashes(env: &TestEnv, pid: &str) -> Vec<Value> {
    env.ok("stash.list", json!({"project": pid})).await.as_array().unwrap().clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn stash_push_list_apply_pop() {
    let env = TestEnv::new().await;
    let r = env.repo("r 空格");
    let pid = env.open(&[&r]).id.clone();
    // 空仓库。
    assert!(stashes(&env, &pid).await.is_empty());
    r.write("f", "1\n");
    assert_eq!(env.rpc("stash.push", json!({"root": r.path})).await.unwrap_err().code, "git");
    r.commit("f", "1\n", "init");
    assert_eq!(env.ok("stash.push", json!({"root": r.path})).await["created"], false);

    r.write("f", "2\n");
    r.write("新 文件", "u\n");
    assert_eq!(env.ok("stash.push", json!({"root": r.path, "message": " 说明: a ", "includeUntracked": true})).await["created"], true);
    assert_eq!(status(&r), "");
    r.git(&["checkout", "-q", "--detach"]);
    r.write("f", "3\n");
    env.ok("stash.push", json!({"root": r.path})).await;
    let l = stashes(&env, &pid).await;
    assert_eq!((&l[0]["branch"], &l[0]["message"], &l[0]["index"]), (&Value::Null, &json!("init"), &json!(0)));
    assert_eq!((&l[1]["branch"], &l[1]["message"], &l[1]["author"]["name"]), (&json!("main"), &json!("说明: a"), &json!("Tester")));
    assert!(l[1]["time"].as_i64().unwrap() > 1_600_000_000_000);

    let f = env.ok("stash.files", json!({"root": r.path, "hash": l[1]["hash"]})).await;
    assert_eq!((&f["changes"][0]["path"], &f["changes"][0]["additions"], &f["untracked"][0]["path"]), (&json!("f"), &json!(1), &json!("新 文件")));
    assert_eq!(f["parent"], r.head());
    assert!(f["untrackedCommit"].is_string());

    let h1 = l[1]["hash"].clone();
    // 未版本文件已存在：不做任何改动直接报告。
    r.write("新 文件", "mine\n");
    let v = env.ok("stash.apply", json!({"root": r.path, "hash": h1, "pop": true})).await;
    assert_eq!((&v["untracked"], r.read("f")), (&json!(["新 文件"]), "1\n".into()));
    std::fs::remove_file(r.path.join("新 文件")).unwrap();
    // 本地改动会被覆盖。
    r.write("f", "local\n");
    let v = env.ok("stash.apply", json!({"root": r.path, "hash": h1, "pop": true})).await;
    assert_eq!((&v["localChanges"], r.read("f")), (&json!(["f"]), "local\n".into()));
    // git 被本地改动拦下时会先放出未版本文件，必须撤掉，否则无法重试。
    assert!(!r.exists("新 文件"));
    r.git(&["checkout", "-q", "f"]);
    let v = env.ok("stash.apply", json!({"root": r.path, "hash": h1, "pop": false})).await;
    assert_eq!(v, json!({"conflicts": [], "localChanges": [], "untracked": []}));
    assert_eq!((r.read("f"), r.read("新 文件"), stashes(&env, &pid).await.len()), ("2\n".into(), "u\n".into(), 2));
    r.git(&["reset", "-q", "--hard"]);
    r.git(&["clean", "-fdq"]);
    env.ok("stash.apply", json!({"root": r.path, "hash": h1, "pop": true})).await;
    // 弹出的是指定的那条，而不是栈顶。
    let l = stashes(&env, &pid).await;
    assert_eq!((l.len(), &l[0]["message"], r.read("f")), (1, &json!("init"), "2\n".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn stash_conflict_keeps_entry_and_index_mode() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let pid = env.open(&[&r]).id.clone();
    r.commit("f", "1\n", "init");
    r.write("f", "stashed\n");
    r.git(&["add", "f"]);
    r.write("f", "stashed\nmore\n");
    env.ok("stash.push", json!({"root": r.path, "keepIndex": true})).await;
    assert_eq!(status(&r), "M  f");
    r.git(&["reset", "-q", "--hard"]);
    let h = stashes(&env, &pid).await[0]["hash"].clone();
    env.ok("stash.apply", json!({"root": r.path, "hash": h, "pop": false, "reinstateIndex": true})).await;
    assert_eq!(status(&r), "MM f");
    r.git(&["reset", "-q", "--hard"]);
    r.commit("f", "other\n", "o");
    let e = env.rpc("stash.apply", json!({"root": r.path, "hash": h, "pop": true, "reinstateIndex": true})).await.unwrap_err();
    assert_eq!(e.code, "indexConflict");
    let v = env.ok("stash.apply", json!({"root": r.path, "hash": h, "pop": true})).await;
    assert_eq!((&v["conflicts"], stashes(&env, &pid).await.len()), (&json!(["f"]), 1));
    // 已有未解决冲突时拒绝，不把旧冲突误报为本次冲突。
    let e = env.rpc("stash.apply", json!({"root": r.path, "hash": h, "pop": true})).await.unwrap_err();
    assert_eq!(e.code, "unmerged");
}

#[tokio::test(flavor = "multi_thread")]
async fn stash_selected_paths() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let pid = env.open(&[&r]).id.clone();
    r.write(GLOB, "1\n");
    r.write("a.txt", "1\n");
    r.commit(odd(), "1\n", "init");
    for f in [GLOB, "a.txt", odd(), "未版本"] {
        r.write(f, "2\n");
    }
    // 通配字符按字面匹配，不得带走 a.txt。
    let v = env.ok("stash.push", json!({"root": r.path, "message": "sel", "paths": [GLOB, odd(), "未版本"]})).await;
    assert_eq!(v["created"], true);
    assert_eq!(status(&r), " M a.txt");
    let h = stashes(&env, &pid).await[0]["hash"].clone();
    let f = env.ok("stash.files", json!({"root": r.path, "hash": h})).await;
    assert_eq!((f["changes"].as_array().unwrap().len(), f["untracked"].as_array().unwrap().len()), (2, 1));
    let v = env.ok("stash.apply", json!({"root": r.path, "hash": h, "pop": true})).await;
    assert_eq!(v["conflicts"], json!([]));
    assert_eq!((r.read(odd()), r.read("未版本")), ("2\n".into(), "2\n".into()));
    assert!(env.rpc("stash.push", json!({"root": r.path, "paths": ["../x"]})).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn stash_branch_drop_restore_clear() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let pid = env.open(&[&r]).id.clone();
    r.commit("f", "1\n", "init");
    for n in ["a", "b", "c"] {
        r.write("f", n);
        env.ok("stash.push", json!({"root": r.path, "message": n})).await;
    }
    let l = stashes(&env, &pid).await;
    let b = l[1]["hash"].clone();
    env.ok("stash.drop", json!({"root": r.path, "hash": b})).await;
    let msgs = |l: &[Value]| l.iter().map(|x| x["message"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(msgs(&stashes(&env, &pid).await), ["c", "a"]);
    assert_eq!(env.rpc("stash.drop", json!({"root": r.path, "hash": b})).await.unwrap_err().code, "notFound");
    env.ok("stash.restore", json!({"root": r.path, "hash": b, "message": "On main: b"})).await;
    env.ok("stash.restore", json!({"root": r.path, "hash": b, "message": "On main: b"})).await;
    assert_eq!(msgs(&stashes(&env, &pid).await), ["b", "c", "a"]);
    assert_eq!(env.rpc("stash.restore", json!({"root": r.path, "hash": r.head(), "message": "x"})).await.unwrap_err().code, "notFound");

    r.commit("f", "moved\n", "next");
    let v = env.ok("stash.branch", json!({"root": r.path, "hash": b, "branch": "特性/x"})).await;
    assert_eq!((&v["conflicts"], r.git(&["branch", "--show-current"]), r.read("f")), (&json!([]), "特性/x".into(), "b".into()));
    assert_eq!(stashes(&env, &pid).await.len(), 2);
    r.git(&["commit", "-qam", "b"]);
    let a = l[2]["hash"].clone();
    assert_eq!(env.rpc("stash.branch", json!({"root": r.path, "hash": a, "branch": "main"})).await.unwrap_err().code, "git");
    assert_eq!(env.rpc("stash.branch", json!({"root": r.path, "hash": a, "branch": "--force"})).await.unwrap_err().code, "invalidArgs");
    r.write("f", "dirty");
    let e = env.rpc("stash.branch", json!({"root": r.path, "hash": a, "branch": "y"})).await.unwrap_err();
    assert_eq!((e.code.as_str(), &e.details.unwrap()["files"]), ("localChanges", &json!(["f"])));
    env.ok("stash.clear", json!({"root": r.path})).await;
    assert!(stashes(&env, &pid).await.is_empty());
}

// ---------- preserve ----------

async fn policy(env: &TestEnv, p: &str) {
    env.eng.settings.patch(json!({"git": {"saveChangesPolicy": p}})).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn preserve_shelves_and_restores_exact_state() {
    let env = TestEnv::new().await;
    let (r, other) = (env.repo("r"), env.repo("外部"));
    r.write("staged", "1\n");
    r.write("both", "1\n");
    r.write("gone", "1\n");
    r.write("rm cached", "1\n");
    r.write("hidden", "1\n");
    r.commit("mv old", "1\n2\n3\n4\n", "init");
    other.commit("o", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("staged", "2\n");
    r.git(&["add", "staged"]);
    r.write("both", "2\n");
    r.git(&["add", "both"]);
    r.write("both", "3\n");
    r.git(&["rm", "-q", "gone"]);
    r.git(&["rm", "-q", "--cached", "rm cached"]);
    // 暂存了改动但工作区又改了回去。
    r.write("hidden", "2\n");
    r.git(&["add", "hidden"]);
    r.write("hidden", "1\n");
    r.git(&["mv", "mv old", "mv 新"]);
    r.write("added", "a\n");
    r.git(&["add", "added"]);
    r.write("untracked", "u\n");
    other.write("o", "2\n");
    let before = status(&r);

    let roots = [r.path.clone(), other.path.clone()];
    let saved = preserve::save(&env.eng, &roots, "checkout").await.unwrap();
    assert!(matches!(&saved[..], [Saved::Stash { root, .. }, Saved::Shelf { .. }] if *root == other.path));
    assert_eq!((status(&r), status(&other)), ("?? untracked".into(), "".into()));
    let name = sh.list().await[0]["description"].as_str().unwrap().to_string();
    assert!(name.starts_with("Uncommitted changes before checkout at "));

    assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![]);
    assert_eq!((status(&r), other.read("o")), (before, "2\n".into()));
    assert_eq!((r.read("both"), r.git(&["show", ":both"]), r.git(&["show", ":hidden"])), ("3\n".into(), "2".into(), "2".into()));
    // 用完后静默进入最近删除。
    let l = sh.all().await;
    assert_eq!((sh.list().await.len(), l.len(), &l[0]["deleted"]), (0, 1, &json!(true)));
    // 没有改动。
    r.git(&["reset", "-q", "--hard"]);
    assert_eq!(preserve::save(&env.eng, &[r.path.clone()], "x").await.unwrap(), vec![]);
}

#[tokio::test(flavor = "multi_thread")]
async fn preserve_conflict_keeps_saved_content() {
    for p in ["shelve", "stash"] {
        let env = TestEnv::new().await;
        policy(&env, p).await;
        let r = env.repo("r");
        r.write("ok", "1\n");
        r.commit("f", "1\n", "init");
        r.git(&["checkout", "-qb", "b"]);
        r.commit("f", "b\n", "b");
        r.git(&["checkout", "-q", "main"]);
        let sh = Shelf::new(&env, &[&r]);
        r.write("f", "local\n");
        r.write("ok", "2\n");
        let saved = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap();
        r.git(&["checkout", "-q", "b"]);
        let c = preserve::restore(&env.eng, saved).await.unwrap();
        assert_eq!((c.len(), c[0].files.clone()), (1, vec!["f".to_string()]));
        assert_eq!(r.read("ok"), "2\n");
        if p == "stash" {
            assert_eq!((c[0].saved_as.as_str(), stashes(&env, &sh.pid).await.len()), ("stash", 1));
        } else {
            assert_eq!((c[0].saved_as.as_str(), r.read("f").as_str()), ("shelf", "b\n"));
            let l = sh.list().await;
            assert_eq!((l.len(), l[0]["changes"].as_array().unwrap().len(), &l[0]["changes"][0]["path"]), (1, 1, &json!("f")));
            let id = l[0]["id"].as_str().unwrap();
            assert_eq!(load_content(&env.eng, &sh.pid, id, &r.path, "f", "patched").await.unwrap().unwrap(), b"local\n");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn preserve_save_failure_restores_everything() {
    let env = TestEnv::new().await;
    let (a, b) = (env.repo("a"), env.repo("b"));
    a.commit("f", "1\n", "init");
    b.commit("f", "1\n", "init");
    let sh = Shelf::new(&env, &[&a, &b]);
    a.write("f", "a\n");
    b.write("f", "b\n");
    // b 的暂存区被占用：搁置写完后回滚失败。
    std::fs::write(b.path.join(".git/index.lock"), "").unwrap();
    for p in ["shelve", "stash"] {
        policy(&env, p).await;
        assert!(preserve::save(&env.eng, &[a.path.clone(), b.path.clone()], "merge").await.is_err());
        assert_eq!((a.read("f"), b.read("f")), ("a\n".into(), "b\n".into()));
        assert_eq!(sh.all().await.len(), 0);
        assert_eq!(a.git(&["stash", "list"]), "");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn preserve_ignores_cancellation_and_survives_dropped_stash() {
    use gitcore::task::{scope, TaskCtx};
    let env = TestEnv::new().await;
    policy(&env, "stash").await;
    let r = env.repo("r");
    r.commit("f", "1\n", "init");
    r.write("f", "2\n");
    let cancel = tokio_util::sync::CancellationToken::new();
    cancel.cancel();
    let ctx = || TaskCtx { id: None, cancel: cancel.clone() };
    let saved = scope(ctx(), preserve::save(&env.eng, &[r.path.clone()], "pull")).await.unwrap();
    assert_eq!(r.read("f"), "1\n");
    r.git(&["stash", "drop"]);
    assert_eq!(scope(ctx(), preserve::restore(&env.eng, saved)).await.unwrap(), vec![]);
    assert_eq!(r.read("f"), "2\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn unborn_repo_preserve() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    Shelf::new(&env, &[&r]);
    r.write("n 1", "x\n");
    r.git(&["add", "-A"]);
    let saved = preserve::save(&env.eng, &[r.path.clone()], "pull").await.unwrap();
    assert_eq!((saved.len(), status(&r)), (1, "".into()));
    assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![]);
    assert_eq!(status(&r), "A  \"n 1\"");
}

#[tokio::test(flavor = "multi_thread")]
async fn changelist_membership_is_restored() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("b", "1\n");
    r.commit("a", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a", "2\n");
    r.write("b", "2\n");
    let list = sh.call("changes.createList", json!({"name": "修复"})).await["id"].as_str().unwrap().to_string();
    sh.call("changes.move", json!({"items": [item(&r, "b")], "to": list})).await;
    let of_b = |v: Value| v["changelists"].as_array().unwrap().iter().find(|l| l["changes"].as_array().unwrap().iter().any(|c| c["path"] == "b")).map(|l| l["id"].as_str().unwrap().to_string());

    let guard = env.eng.write_lock(&r.path).await;
    let saved = preserve::save(&env.eng, &[r.path.clone()], "checkout").await.unwrap();
    // 每个 changelist 一份，名称带列表名。
    let names: Vec<String> = sh.list().await.iter().map(|l| l["description"].as_str().unwrap().to_string()).collect();
    assert_eq!(saved.len(), 2);
    assert!(names.iter().any(|n| n.ends_with(" [修复]")), "{names:?}");
    assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![]);
    drop(guard);
    env.eng.notify_repo_changed(&r.path, &[gitcore::types::RepoChangeKind::Worktree], None);
    assert_eq!(of_b(sh.call("changes.refresh", json!({})).await), Some(list.clone()));

    let id = sh.create(vec![item(&r, "b")], "x").await;
    assert_eq!(of_b(sh.call("changes.refresh", json!({})).await), None);
    sh.unshelve(&id, true).await;
    assert_eq!(of_b(sh.call("changes.refresh", json!({})).await), Some(list.clone()));
    let e = env.rpc("shelf.unshelve", json!({"project": sh.pid, "id": id, "changelist": "none", "removeApplied": true})).await.unwrap_err();
    assert_eq!(e.code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_changelist_is_recreated_when_enabled() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    let lists = |v: Value| v["changelists"].as_array().unwrap().iter().map(|l| (l["name"].as_str().unwrap().to_string(), l["changes"].as_array().unwrap().len())).collect::<Vec<_>>();
    for on in [false, true] {
        env.eng.settings.patch(json!({"changes": {"createChangelistsAutomatically": on}})).unwrap();
        let list = sh.call("changes.createList", json!({"name": "feature"})).await["id"].clone();
        r.write("a.txt", "2\n");
        sh.call("changes.refresh", json!({})).await;
        sh.call("changes.move", json!({"items": [item(&r, "a.txt")], "to": list})).await;
        let id = sh.create(vec![item(&r, "a.txt")], "feature").await;
        sh.call("changes.deleteList", json!({"id": list})).await;
        assert_eq!(sh.unshelve(&id, true).await["errors"], json!([]));
        let now = lists(sh.call("changes.refresh", json!({})).await);
        assert_eq!(now.iter().any(|l| l == &("feature".to_string(), 1)), on, "{now:?}");
        r.git(&["checkout", "-q", "a.txt"]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn partly_applied_unshelve_can_be_rolled_back() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.write("a.txt", "a\n");
    r.commit("c.txt", "c\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a.txt", "a2\n");
    r.write("c.txt", "c2\n");
    r.write("dir/new.txt", "n\n");
    let id = sh.create(vec![item(&r, "a.txt"), item(&r, "c.txt"), item(&r, "dir/new.txt")], "s").await;
    r.write("c.txt", "mine\n");
    let before = status(&r);
    let v = sh.unshelve(&id, false).await;
    assert_eq!((&v["applied"], v["conflicts"].as_array().unwrap().len()), (&json!(2), 1), "{v}");
    assert!(r.exists("dir/new.txt"));
    env.ok("patch.rollback", json!({"project": sh.pid, "snapshot": v["snapshot"]})).await;
    assert_eq!((status(&r), r.read("c.txt"), r.exists("dir")), (before, "mine\n".into(), false));
    assert_eq!(sh.list().await[0]["changes"].as_array().unwrap().len(), 3);
}

/// 上千个文件时不能逐个启动 git 或逐个 fsync。
#[tokio::test(flavor = "multi_thread")]
async fn thousands_of_files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    for i in 0..1000 {
        r.write(&format!("d{}/f{i}.txt", i % 20), &format!("{i}\n"));
    }
    r.commit("x", "x", "init");
    let sh = Shelf::new(&env, &[&r]);
    let mut items = vec![];
    for i in 0..2000 {
        let p = format!("d{}/f{i}.txt", i % 20);
        r.write(&p, &format!("{i}!\n"));
        items.push(item(&r, &p));
    }
    let t = std::time::Instant::now();
    let id = sh.create(items, "big").await;
    println!("create {:?}", t.elapsed());
    assert_eq!(status(&r), "");
    let t = std::time::Instant::now();
    let v = sh.unshelve(&id, true).await;
    println!("unshelve {:?}", t.elapsed());
    assert_eq!((&v["applied"], &v["errors"]), (&json!(2000), &json!([])));
    assert_eq!((r.read("d0/f0.txt"), r.read("d19/f1999.txt")), ("0!\n".into(), "1999!\n".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn preserve_leaves_submodules_and_handles_intent_to_add() {
    let env = TestEnv::new().await;
    let (r, lib) = (env.repo("r"), env.repo("lib"));
    lib.commit("l", "1\n", "one");
    r.git(&["submodule", "add", "-q", lib.path.to_str().unwrap(), "sub"]);
    r.commit("f", "1\n", "init");
    Shelf::new(&env, &[&r]);
    let sub = TestRepo { path: r.path.join("sub") };
    let moved = sub.commit("l", "2\n", "two");
    r.write("i-t-a", "x\n");
    r.git(&["add", "-N", "i-t-a"]);
    let saved = preserve::save(&env.eng, &[r.path.clone()], "merge").await.unwrap();
    // 子模块不属于文件改动，保持原样，不切换也不丢失。
    assert_eq!((sub.head(), r.exists("i-t-a"), status(&r)), (moved, false, " M sub".into()));
    assert_eq!(preserve::restore(&env.eng, saved).await.unwrap(), vec![]);
    assert_eq!(r.read("i-t-a"), "x\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn undo_date_export_base_and_partial_import() {
    let env = TestEnv::new().await;
    let r = env.repo("a");
    r.write("src/a.txt", "a\n");
    r.write("src/b.txt", "b\n");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-qm", "init"]);
    r.write("src/a.txt", "A\n");
    r.write("src/b.txt", "B\n");
    let sh = Shelf::new(&env, &[&r]);
    let id = sh.create(vec![item(&r, "src/a.txt"), item(&r, "src/b.txt")], "s").await;
    let time = sh.list().await[0]["time"].clone();
    sh.call("shelf.delete", json!({"id": id})).await;
    sh.call("shelf.restore", json!({"id": id, "time": time})).await;
    assert_eq!(sh.list().await[0]["time"], time);
    let v = sh.call("shelf.exportPatch", json!({"id": id, "basePath": r.path.join("src")})).await;
    let text = v["text"].as_str().unwrap();
    assert!(text.contains("diff --git a/a.txt b/a.txt"), "{text}");
    let f = env.root_dir().join("two.patch");
    std::fs::write(&f, sh.call("shelf.exportPatch", json!({"id": id})).await["text"].as_str().unwrap()).unwrap();
    let v = sh.call("shelf.import", json!({"paths": [f], "files": [1], "description": "only b"})).await;
    let l = sh.list().await;
    let one = l.iter().find(|x| x["id"] == v["ids"][0]).unwrap();
    assert_eq!((&one["description"], &one["changes"][0]["path"], one["changes"].as_array().unwrap().len()), (&json!("only b"), &json!("src/b.txt"), 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn shelf_location_can_be_changed() {
    let env = TestEnv::new().await;
    let r = env.repo("a");
    r.commit("a.txt", "a\n", "init");
    let sh = Shelf::new(&env, &[&r]);
    r.write("a.txt", "one\n");
    let id = sh.create(vec![item(&r, "a.txt")], "one").await;
    let own = env.root_dir().join("我的 shelves");
    std::fs::create_dir_all(own.join("unrelated")).unwrap();

    sh.call("shelf.setLocation", json!({"dir": own, "moveExisting": true})).await;
    let at = sh.call("shelf.location", json!({})).await;
    let dir = std::path::PathBuf::from(at["current"].as_str().unwrap());
    assert!(dir.starts_with(&own) && dir.join(&id).join("shelf.json").exists());
    assert_eq!(std::fs::read_dir(at["defaultDir"].as_str().unwrap()).unwrap().count(), 0);
    sh.unshelve(&id, true).await;
    assert_eq!(r.read("a.txt"), "one\n");

    // 不移动时旧位置的搁置留在原处，换回来仍可见。
    let before = sh.list().await.len();
    sh.call("shelf.setLocation", json!({"dir": null, "moveExisting": false})).await;
    assert_eq!((sh.list().await.len(), before), (0, 1));
    sh.call("shelf.setLocation", json!({"dir": own, "moveExisting": false})).await;
    assert_eq!(sh.list().await.len(), 1);

    // 目标不可用时不切换。
    let file = env.root_dir().join("file");
    std::fs::write(&file, "x").unwrap();
    assert!(env.rpc("shelf.setLocation", json!({"project": sh.pid, "dir": file, "moveExisting": true})).await.is_err());
    assert_eq!((sh.list().await.len(), sh.call("shelf.location", json!({})).await["custom"].clone()), (1, json!(own)));
    assert!(own.join("unrelated").exists());
}
