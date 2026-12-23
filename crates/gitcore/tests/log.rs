//! log.* 命令的集成测试：真实 git 仓库上的加载、过滤、刷新、图交互与详情。
mod common;
use common::{TestEnv, TestRepo};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn opts() -> Value {
    json!({"sort": "off", "showLongEdges": false})
}

struct Log<'a> {
    env: &'a TestEnv,
    id: String,
    view: Value,
}

impl<'a> Log<'a> {
    async fn open(env: &'a TestEnv, repos: &[&TestRepo], filter: Value, options: Value) -> Self {
        let p = env.open(repos);
        let view = env.ok("log.open", json!({"project": p.id, "filter": filter, "options": options})).await;
        Self { env, id: view["viewId"].as_str().unwrap().into(), view }
    }
    fn with(&self, mut extra: Value) -> Value {
        extra["viewId"] = json!(self.id);
        extra["version"] = self.view["version"].clone();
        extra
    }
    async fn call(&mut self, cmd: &str, extra: Value) -> &Value {
        self.view = self.env.ok(cmd, self.with(extra)).await;
        &self.view
    }
    async fn filter(&mut self, f: Value) -> Vec<String> {
        self.call("log.setFilter", json!({"filter": f})).await;
        self.subjects().await
    }
    async fn rows(&self) -> Vec<Value> {
        self.env.ok("log.rows", self.with(json!({"from": 0, "count": 100000}))).await.as_array().unwrap().clone()
    }
    async fn subjects(&self) -> Vec<String> {
        self.rows().await.iter().map(|r| r["subject"].as_str().unwrap().to_string()).collect()
    }
    async fn locate(&self, q: &str) -> Value {
        self.env.ok("log.locate", json!({"viewId": self.id, "query": q})).await
    }
    /// 等待后台任务推送满足条件的视图。
    async fn wait(&mut self, ok: impl Fn(&Value) -> bool) {
        let t = Instant::now();
        loop {
            let hit = self.env.events_named("log.updated").into_iter().rev().find(|e| e["viewId"] == json!(self.id) && ok(&e["view"]));
            if let Some(e) = hit {
                self.view = e["view"].clone();
                return;
            }
            assert!(t.elapsed() < Duration::from_secs(60), "log.updated not received");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    async fn wait_complete(&mut self) {
        if self.view["complete"] == json!(false) {
            self.wait(|v| v["complete"] == json!(true)).await;
        }
    }
}

/// 用 fast-import 构造指定时间、作者与拓扑的历史，比逐条提交快得多。
#[derive(Default)]
struct Fast(Vec<u8>);

impl Fast {
    fn commit(&mut self, branch: &str, mark: usize, who: &str, time: i64, msg: &str, parents: &[usize], files: &[(&str, &str)]) {
        let w = &mut self.0;
        write!(w, "commit refs/heads/{branch}\nmark :{mark}\nauthor {who} {time} +0000\ncommitter {who} {time} +0000\ndata {}\n{msg}\n", msg.len()).unwrap();
        for (i, p) in parents.iter().enumerate() {
            writeln!(w, "{} :{p}", if i == 0 { "from" } else { "merge" }).unwrap();
        }
        for (p, t) in files {
            write!(w, "M 100644 inline {p}\ndata {}\n{t}\n", t.len()).unwrap();
        }
        w.push(b'\n');
    }
    fn run(self, r: &TestRepo) {
        let mut c = Command::new("git").current_dir(&r.path).args(["fast-import", "--quiet", "--force"]).stdin(Stdio::piped()).spawn().unwrap();
        c.stdin.take().unwrap().write_all(&self.0).unwrap();
        assert!(c.wait().unwrap().success());
    }
}

// Windows 文件名不能含双引号。
const ODD: &str = if cfg!(windows) { "中文 目录/文 件'.txt" } else { "中文 目录/文\"件'.txt" };
const GLOB: &str = if cfg!(windows) { "odd[1].txt" } else { "odd[1]*.txt" };
const QUOTED: &str = if cfg!(windows) { "中文 q 'x'.txt" } else { "中文 \"q\" 'x'.txt" };
const ANN: &str = "Ann Lee <ann@example.com>";
const BOB: &str = "Bob <bob@example.com>";
const ME: &str = "Tester <tester@example.com>";
/// 2024-01-01T00:00:00Z
const T0: i64 = 1_704_067_200;

/// 主线 A-B-M-C，功能分支 X-Y 从 A 分出并在 M 合并；dev 从 B 分出 D。
fn sample(env: &TestEnv, name: &str) -> TestRepo {
    let r = env.repo(name);
    let mut f = Fast::default();
    f.commit("main", 1, ANN, T0, "A init", &[], &[("src/a.txt", "1"), ("docs/read me.md", "x")]);
    f.commit("main", 2, BOB, T0 + 100, "B fix parser", &[1], &[("src/a.txt", "2")]);
    f.commit("feature/x", 3, ANN, T0 + 200, "X 新功能 🎉", &[1], &[("src/x.txt", "1")]);
    f.commit("feature/x", 4, ME, T0 + 300, "Y (more) [x]", &[3], &[("src/x.txt", "2"), (ODD, "1")]);
    f.commit("main", 5, ME, T0 + 400, "M merge\n\nbody mentions needle", &[2, 4], &[("src/x.txt", "2"), (ODD, "1")]);
    f.commit("dev", 6, BOB, T0 + 500, "D dev", &[2], &[("src/d.txt", "1")]);
    f.commit("main", 7, ME, T0 + 600, "C top", &[5], &[("src/a.txt", "3")]);
    f.run(&r);
    r.git(&["reset", "-q", "--hard"]);
    r
}

fn rev(r: &TestRepo, s: &str) -> String {
    r.git(&["rev-parse", &format!("{s}^{{commit}}")])
}

#[tokio::test(flavor = "multi_thread")]
async fn open_and_rows() {
    let env = TestEnv::new().await;
    let r = sample(&env, "带 空格 仓库");
    r.git(&["tag", "-a", "v1.0", "-m", "x", "main~1"]);
    r.git(&["update-ref", "refs/remotes/origin/main", "main"]);
    r.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    let log = Log::open(&env, &[&r], json!({}), opts()).await;
    let v = &log.view;
    assert_eq!((v["complete"].clone(), v["rowCount"].clone(), v["version"].clone()), (json!(true), json!(7), json!(1)));
    assert_eq!((v["canCollapse"].clone(), v["graphVisible"].clone()), (json!(true), json!(true)));
    assert!(v["graphWidth"].as_u64().unwrap() >= 1);
    let rows = log.rows().await;
    let subjects: Vec<&str> = rows.iter().map(|r| r["subject"].as_str().unwrap()).collect();
    assert_eq!(subjects, ["C top", "D dev", "M merge", "Y (more) [x]", "X 新功能 🎉", "B fix parser", "A init"]);
    let top = &rows[0];
    assert_eq!(top["root"], r.root());
    assert_eq!(top["hash"], json!(r.head()));
    assert_eq!(top["parents"], json!([rev(&r, "main~1")]));
    assert_eq!(top["author"], json!({"name": "Tester", "email": "tester@example.com"}));
    assert_eq!((top["authorTime"].clone(), top["commitTime"].clone()), (json!((T0 + 600) * 1000), json!((T0 + 600) * 1000)));
    assert_eq!(
        top["refs"],
        json!([{"kind": "head", "name": "HEAD"}, {"kind": "local", "name": "main", "current": true}, {"kind": "remote", "name": "origin/main"}])
    );
    assert_eq!(rows[2]["refs"], json!([{"kind": "tag", "name": "v1.0"}]));
    assert_eq!((rows[0]["mine"].clone(), rows[1]["mine"].clone()), (json!(true), json!(false)));
    let current: Vec<bool> = rows.iter().map(|r| r["inCurrentBranch"].as_bool().unwrap()).collect();
    assert_eq!(current, [true, false, true, true, true, true, true]);
    // 图：每行恰有一个节点且在最后，id 为下标，相邻行的边首尾相接。
    let edges = |row: &Value, dir: &str| -> Vec<(u64, u64)> {
        let mut v: Vec<_> = row["graph"].as_array().unwrap().iter().filter(|e| e["dir"] == json!(dir)).map(|e| (e["pos"].as_u64().unwrap(), e["otherPos"].as_u64().unwrap())).collect();
        v.sort();
        v
    };
    for (i, row) in rows.iter().enumerate() {
        let g = row["graph"].as_array().unwrap();
        assert_eq!(g.iter().filter(|e| e["t"] == json!("node")).count(), 1);
        assert_eq!(g.last().unwrap()["t"], json!("node"));
        assert_eq!(g.last().unwrap()["head"], if i == 0 { json!(true) } else { Value::Null });
        assert!(g.iter().enumerate().all(|(k, e)| e["id"] == json!(k)));
        if let Some(next) = rows.get(i + 1) {
            let mut up: Vec<_> = edges(next, "up").into_iter().map(|(a, b)| (b, a)).collect();
            up.sort();
            assert_eq!(edges(row, "down"), up);
        }
    }
    assert_eq!(edges(&rows[2], "down").iter().filter(|e| e.0 == rows[2]["graph"].as_array().unwrap().last().unwrap()["pos"].as_u64().unwrap()).count(), 2);
    // 越界读取返回空，过期版本报错。
    assert_eq!(env.ok("log.rows", log.with(json!({"from": 100, "count": 5}))).await, json!([]));
    let e = env.rpc("log.rows", json!({"viewId": log.id, "version": 99, "from": 0, "count": 1})).await.unwrap_err();
    assert_eq!(e.code, "staleView");
    assert_eq!(env.ok("log.close", json!({"viewId": log.id})).await, Value::Null);
    assert_eq!(env.rpc("log.rows", log.with(json!({"from": 0, "count": 1}))).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("log.open", json!({"project": "nope", "filter": {}, "options": opts()})).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("log.nope", json!({})).await.unwrap_err().code, "unknownCommand");
}

#[tokio::test(flavor = "multi_thread")]
async fn empty_and_unborn() {
    let env = TestEnv::new().await;
    let r = env.repo("empty");
    let mut log = Log::open(&env, &[&r], json!({}), json!({"sort": "bek", "showLongEdges": true})).await;
    assert_eq!((log.view["rowCount"].clone(), log.view["complete"].clone(), log.view["graphVisible"].clone()), (json!(0), json!(true), json!(false)));
    assert_eq!(log.rows().await.len(), 0);
    assert_eq!(log.locate("main").await, json!({"kind": "notFound"}));
    assert!(log.filter(json!({"text": "x", "branches": ["main"]})).await.is_empty());
    log.filter(json!({})).await;
    r.commit("a.txt", "1", "first");
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.subjects().await, ["first"]);
    // 孤儿分支：HEAD 尚无提交，但其他分支仍要显示。
    r.git(&["checkout", "-q", "--orphan", "other"]);
    log.call("log.refresh", json!({})).await;
    let rows = log.rows().await;
    assert_eq!(rows[0]["refs"], json!([{"kind": "local", "name": "main"}]));
    assert_eq!(rows[0]["inCurrentBranch"], json!(false));
    // 多个根提交。
    r.commit("b.txt", "1", "second root");
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.view["rowCount"], json!(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn memory_filters() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    r.git(&["tag", "t1", "feature/x~1"]);
    let mut log = Log::open(&env, &[&r], json!({"branches": ["dev"]}), opts()).await;
    assert_eq!(log.subjects().await, ["D dev", "B fix parser", "A init"]);
    assert_eq!(log.view["canCollapse"], json!(true));
    assert_eq!(log.filter(json!({"branches": ["feature/x", "dev"]})).await, ["D dev", "Y (more) [x]", "X 新功能 🎉", "B fix parser", "A init"]);
    assert_eq!(log.filter(json!({"branches": ["t1"]})).await, ["X 新功能 🎉", "A init"]);
    assert_eq!(log.filter(json!({"branches": ["-main", "-HEAD"]})).await, ["D dev", "Y (more) [x]", "X 新功能 🎉", "B fix parser", "A init"]);
    assert_eq!(log.filter(json!({"branches": ["fea.*", "-dev"]})).await, ["Y (more) [x]", "X 新功能 🎉", "A init"]);
    assert_eq!(log.filter(json!({"branches": ["dev..main"]})).await, ["C top", "M merge", "Y (more) [x]", "X 新功能 🎉"]);
    assert_eq!(log.filter(json!({"branches": ["dev.."]})).await.len(), 4);
    assert_eq!(log.filter(json!({"branches": ["main..dev", "t1"]})).await, ["D dev", "X 新功能 🎉", "A init"]);
    assert_eq!(log.filter(json!({"branches": [format!("{}..dev", rev(&r, "main~3"))]})).await, ["D dev", "B fix parser"]);
    assert_eq!(log.filter(json!({"branches": [rev(&r, "dev")]})).await.len(), 3);
    assert!(log.filter(json!({"branches": ["no-such"]})).await.is_empty());
    assert_eq!(log.view["graphVisible"], json!(false));
    for bad in ["a\nb", "--all..x", "x..-y"] {
        assert_eq!(env.rpc("log.setFilter", json!({"viewId": log.id, "filter": {"branches": [bad]}})).await.unwrap_err().code, "invalidArgs");
    }

    assert_eq!(log.filter(json!({"users": ["*"]})).await, ["C top", "M merge", "Y (more) [x]"]);
    assert_eq!(log.view["canCollapse"], json!(false));
    // C 与 M 相邻，Y 是 M 的父：全部为实线；A 被滤掉后不留箭头。
    assert_eq!(log.filter(json!({"users": ["ann lee", "bob"]})).await, ["D dev", "X 新功能 🎉", "B fix parser", "A init"]);
    assert_eq!(log.filter(json!({"users": ["ann@example.com"], "noMerges": true})).await.len(), 2);
    assert!(log.filter(json!({"users": ["nobody"]})).await.is_empty());
    let day = |s: i64| (T0 + s) * 1000;
    assert_eq!(log.filter(json!({"after": day(300), "before": day(500)})).await, ["D dev", "M merge", "Y (more) [x]"]);
    assert_eq!(log.filter(json!({"after": day(300) + 1, "noMerges": true, "branches": ["main"]})).await, ["C top"]);
    // 过滤掉中间提交后以虚线相连。
    assert_eq!(log.filter(json!({"branches": ["dev"], "users": ["ann lee", "nobody"]})).await, ["A init"]);
    log.filter(json!({"users": ["bob", "tester"], "branches": ["main"]})).await;
    let rows = log.rows().await;
    assert_eq!(rows.len(), 4);
    assert!(rows[1]["graph"].as_array().unwrap().iter().all(|e| e["style"] != json!("dashed")));
    log.filter(json!({"after": day(600), "before": day(600)})).await;
    assert_eq!(log.view["rowCount"], json!(1));
    log.filter(json!({"text": "init"})).await;
    log.filter(json!({"text": "t"})).await;
    assert_eq!(log.subjects().await, ["C top", "M merge", "A init"]);
    let rows = log.rows().await;
    assert!(rows[1]["graph"].as_array().unwrap().iter().any(|e| e["style"] == json!("dashed") && e["dir"] == json!("down")));
}

#[tokio::test(flavor = "multi_thread")]
async fn git_filters() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    let mut log = Log::open(&env, &[&r], json!({"text": "NEEDLE"}), opts()).await;
    assert_eq!(log.subjects().await, ["M merge"]);
    assert!(log.filter(json!({"text": "NEEDLE", "matchCase": true})).await.is_empty());
    assert_eq!(log.filter(json!({"text": "新功能"})).await, ["X 新功能 🎉"]);
    assert_eq!(log.filter(json!({"text": "(more) [x]"})).await, ["Y (more) [x]"]);
    assert_eq!(log.filter(json!({"text": "^(D|C) ", "regex": true})).await, ["C top", "D dev"]);
    assert_eq!(log.filter(json!({"text": "^(D|C) "})).await.len(), 0);
    // 正则语法错误时按普通文本处理。
    assert_eq!(log.filter(json!({"text": "(more", "regex": true})).await, ["Y (more) [x]"]);
    assert_eq!(log.filter(json!({"text": "--all"})).await.len(), 0);
    assert_eq!(log.filter(json!({"text": "e", "branches": ["dev"], "users": ["bob"]})).await, ["D dev", "B fix parser"]);
    assert_eq!(log.filter(json!({"text": "e", "branches": ["dev..main"]})).await, ["M merge", "Y (more) [x]"]);

    let path = |p: &str, d: bool| json!({"root": r.root(), "path": p, "isDirectory": d});
    assert_eq!(log.filter(json!({"paths": [path("src/a.txt", false)]})).await, ["C top", "B fix parser", "A init"]);
    assert_eq!(log.filter(json!({"paths": [path("src/x.txt", false), path("src/d.txt", false)]})).await, ["D dev", "Y (more) [x]", "X 新功能 🎉"]);
    assert_eq!(log.filter(json!({"paths": [path("中文 目录", true)]})).await, ["Y (more) [x]"]);
    assert_eq!(log.filter(json!({"paths": [path(ODD, false)]})).await, ["Y (more) [x]"]);
    assert_eq!(log.filter(json!({"paths": [path("docs/read me.md", false)], "users": ["*"]})).await.len(), 0);
    assert_eq!(log.filter(json!({"paths": [path("", true)], "text": "top"})).await, ["C top"]);
    assert_eq!(log.filter(json!({"paths": [path("", true)]})).await.len(), 7);
    // 通配字符只按字面匹配。
    assert_eq!(log.filter(json!({"paths": [path("src/*.txt", false)]})).await.len(), 0);
    assert_eq!(log.filter(json!({"paths": [path(":(top)src", false)]})).await.len(), 0);
    r.commit(GLOB, "1", "glob name");
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.filter(json!({"paths": [path(GLOB, false)]})).await, ["glob name"]);

    // 哈希文本：忽略其他条件，并包含信息里提到该哈希的提交。
    let x = rev(&r, "feature/x~1");
    r.commit("p.txt", "1", &format!("pick\n\n(cherry picked from commit {x})"));
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.filter(json!({"text": &x[..8], "users": ["bob"]})).await, ["pick", "X 新功能 🎉"]);
    assert_eq!(log.filter(json!({"text": format!("{} {}", &x[..8], rev(&r, "dev"))})).await.len(), 3);
    assert_eq!(log.filter(json!({"text": "deadbeef"})).await.len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn options_and_folding() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let mut f = Fast::default();
    // 主线 1..=20，特性分支 21..=25 从 3 分出，在 26 合并，时间与主线交错。
    for i in 1..=20usize {
        f.commit("main", i, ANN, T0 + i as i64 * 1000, &format!("m{i}"), &(if i > 1 { vec![i - 1] } else { vec![] }), &[]);
    }
    for i in 21..=25usize {
        f.commit("tmp", i, BOB, T0 + (i as i64 - 15) * 1000 + 1, &format!("f{i}"), &[if i == 21 { 3 } else { i - 1 }], &[]);
    }
    f.commit("main", 26, ME, T0 + 100_000, "merge", &[20, 25], &[]);
    f.run(&r);
    r.git(&["branch", "-q", "-D", "tmp"]);
    r.git(&["reset", "-q", "--hard"]);
    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    let plain = log.subjects().await;
    log.call("log.setOptions", json!({"options": {"sort": "bek", "showLongEdges": false}})).await;
    let bek = log.subjects().await;
    assert_ne!(plain, bek);
    assert_eq!(bek[..6], ["merge", "f25", "f24", "f23", "f22", "f21"]);
    assert_eq!(bek.len(), 26);
    let v = log.view["version"].as_u64().unwrap();
    log.call("log.setOptions", json!({"options": {"sort": "bek", "showLongEdges": true}})).await;
    assert_eq!(log.view["version"], json!(v + 1));
    assert_eq!(log.subjects().await, bek);
    // 相同选项不产生新版本。
    log.call("log.setOptions", json!({"options": {"sort": "bek", "showLongEdges": true}})).await;
    assert_eq!(log.view["version"], json!(v + 1));

    // 悬停节点：高亮所在线性片段；点击：折叠；再点虚线：展开。
    let rows = log.rows().await;
    let node = |row: &Value| row["graph"].as_array().unwrap().last().unwrap()["id"].clone();
    let h = env.ok("log.graphHover", log.with(json!({"row": 3, "elementId": node(&rows[3])}))).await;
    assert_eq!(h["jumpTo"], Value::Null);
    assert!(h["selected"].as_array().unwrap().len() >= 5);
    let c = env.ok("log.graphClick", log.with(json!({"row": 3, "elementId": node(&rows[3])}))).await;
    assert_eq!(c["jumpTo"], Value::Null);
    log.view = c["view"].clone();
    let folded = log.view["rowCount"].as_u64().unwrap();
    assert!(folded < 26);
    let rows = log.rows().await;
    let (row, id) = rows
        .iter()
        .enumerate()
        .find_map(|(i, r)| r["graph"].as_array().unwrap().iter().find(|e| e["style"] == json!("dashed")).map(|e| (i, e["id"].clone())))
        .unwrap();
    let c = env.ok("log.graphClick", log.with(json!({"row": row, "elementId": id}))).await;
    log.view = c["view"].clone();
    assert_eq!(log.view["rowCount"], json!(26));
    log.call("log.collapseAll", json!({})).await;
    assert!(log.view["rowCount"].as_u64().unwrap() < 26);
    log.call("log.expandAll", json!({})).await;
    assert_eq!(log.subjects().await, bek);
    // 无效元素、清除高亮。
    let none = json!({"selected": [], "jumpTo": null});
    assert_eq!(env.ok("log.graphHover", log.with(json!({"row": 0, "elementId": null}))).await, none);
    assert_eq!(env.ok("log.graphHover", log.with(json!({"row": 9999, "elementId": 0}))).await, none);
    let before = log.view.clone();
    assert_eq!(env.ok("log.graphClick", log.with(json!({"row": 0, "elementId": 99}))).await, json!({"view": before, "jumpTo": null}));
    assert_eq!(env.rpc("log.graphClick", json!({"viewId": log.id, "version": 0, "row": 0, "elementId": 0})).await.unwrap_err().code, "staleView");

    log.call("log.setOptions", json!({"options": {"sort": "linear", "showLongEdges": false}})).await;
    assert_eq!(log.view["rowCount"], json!(26));
    let rows = log.rows().await;
    // 线性化后主线边改为从特性分支尾部接出的虚线。
    assert!(rows[5]["graph"].as_array().unwrap().iter().any(|e| e["style"] == json!("dashed")));
    log.call("log.expandAll", json!({})).await;
    assert!(log.rows().await.iter().all(|r| r["graph"].as_array().unwrap().iter().all(|e| e["style"] != json!("dashed"))));
    log.call("log.setOptions", json!({"options": {"sort": "off", "showLongEdges": false, "firstParent": true}})).await;
    assert_eq!((log.view["rowCount"].clone(), log.view["canCollapse"].clone()), (json!(21), json!(false)));
    let v = log.view["version"].clone();
    log.call("log.collapseAll", json!({})).await;
    assert_eq!(log.view["version"], v);
}

#[tokio::test(flavor = "multi_thread")]
async fn long_edge_arrows_and_adjacent() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let mut f = Fast::default();
    f.commit("main", 1, ANN, T0, "base", &[], &[]);
    f.commit("old", 2, ANN, T0 + 1, "old", &[1], &[]);
    for i in 3..=60usize {
        f.commit("main", i, ANN, T0 + i as i64 * 10, &format!("c{i}"), &[if i == 3 { 1 } else { i - 1 }], &[]);
    }
    f.commit("main", 61, ANN, T0 + 9999, "merge", &[60, 2], &[]);
    f.run(&r);
    let log = Log::open(&env, &[&r], json!({}), opts()).await;
    let rows = log.rows().await;
    let arrow = rows[1]["graph"].as_array().unwrap().iter().find(|e| e["arrow"] == json!(true)).unwrap().clone();
    assert_eq!((arrow["dir"].clone(), arrow["terminal"].clone()), (json!("down"), json!(true)));
    let old_row = rows.iter().position(|r| r["subject"] == json!("old")).unwrap();
    let h = env.ok("log.graphHover", log.with(json!({"row": 1, "elementId": arrow["id"]}))).await;
    assert_eq!(h, json!({"selected": [{"row": 1, "ids": [arrow["id"]]}], "jumpTo": {"row": old_row, "hash": rev(&r, "old")}}));
    let c = env.ok("log.graphClick", log.with(json!({"row": 1, "elementId": arrow["id"]}))).await;
    assert_eq!(c, json!({"view": log.view, "jumpTo": old_row}));
    assert_eq!(env.ok("log.adjacent", log.with(json!({"row": 0, "direction": "parent"}))).await, json!([1, old_row]));
    assert_eq!(env.ok("log.adjacent", log.with(json!({"row": 60, "direction": "child"}))).await, json!([58, 59]));
    assert_eq!(env.ok("log.adjacent", log.with(json!({"row": 60, "direction": "parent"}))).await, json!([]));
    assert_eq!(env.ok("log.adjacent", log.with(json!({"row": 600, "direction": "parent"}))).await, json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn refresh_incremental() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    let mut other = Log::open(&env, &[&r], json!({"branches": ["main"]}), opts()).await;
    let v = log.view["version"].clone();
    assert_eq!(log.call("log.refresh", json!({})).await["version"], v);
    let expect = |r: &TestRepo| -> Vec<String> {
        let mut v: Vec<String> = r.git(&["log", "--format=%s", "HEAD", "--branches", "--remotes", "--tags"]).lines().map(|s| s.into()).collect();
        v.sort();
        v
    };
    let check = |mut a: Vec<String>, r: &TestRepo| {
        a.sort();
        assert_eq!(a, expect(r));
    };
    // 普通提交。
    r.commit("n.txt", "1", "N1");
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.subjects().await[0], "N1");
    check(log.subjects().await, &r);
    other.wait(|v| v["rowCount"] == json!(7)).await;
    assert_eq!(other.subjects().await[0], "N1");
    // 改写历史（等同 force push 后的 fetch）：旧提交不再显示。
    r.git(&["reset", "-q", "--hard", "HEAD~2"]);
    r.commit("n2.txt", "1", "N2");
    r.git(&["update-ref", "-d", "refs/heads/dev"]);
    log.call("log.refresh", json!({})).await;
    let s = log.subjects().await;
    assert!(!s.contains(&"N1".to_string()) && !s.contains(&"C top".to_string()) && !s.contains(&"D dev".to_string()));
    check(s, &r);
    // 合并后刷新，图仍然连通且父在子之后。
    r.git(&["checkout", "-q", "-b", "side", "HEAD~1"]);
    r.commit("s.txt", "1", "S1");
    r.git(&["checkout", "-q", "main"]);
    r.git(&["merge", "-q", "--no-ff", "-m", "M2", "side"]);
    log.call("log.refresh", json!({})).await;
    check(log.subjects().await, &r);
    let rows = log.rows().await;
    for (i, row) in rows.iter().enumerate() {
        for p in row["parents"].as_array().unwrap() {
            assert!(rows.iter().position(|x| x["hash"] == *p).unwrap() > i);
        }
    }
    // 只改变引用：行数不变但标签更新。
    r.git(&["tag", "标签/v2"]);
    log.call("log.refresh", json!({})).await;
    assert!(log.rows().await[0]["refs"].as_array().unwrap().contains(&json!({"kind": "tag", "name": "标签/v2"})));
    // 游离 HEAD 上的提交。
    r.git(&["checkout", "-q", "--detach"]);
    r.commit("d.txt", "1", "detached");
    log.call("log.refresh", json!({})).await;
    let top = log.rows().await[0].clone();
    assert_eq!((top["subject"].clone(), top["refs"].clone()), (json!("detached"), json!([{"kind": "head", "name": "HEAD"}])));
    // 切换分支后旧的游离提交消失。
    r.git(&["checkout", "-q", "main"]);
    log.call("log.refresh", json!({})).await;
    check(log.subjects().await, &r);
    // 旧起点被 gc 清除后仍能刷新。
    r.git(&["reflog", "expire", "--expire=now", "--all"]);
    r.git(&["gc", "-q", "--prune=now"]);
    r.commit("g.txt", "1", "after gc");
    log.call("log.refresh", json!({})).await;
    check(log.subjects().await, &r);
    // 用户名变化影响“我”。
    r.git(&["config", "user.name", "Ann Lee"]);
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.filter(json!({"users": ["*"]})).await.last().unwrap(), "A init");
}

#[tokio::test(flavor = "multi_thread")]
async fn multi_root_worktree_and_roots_change() {
    let env = TestEnv::new().await;
    let a = env.repo("a");
    let b = env.repo("b 仓库");
    let mut f = Fast::default();
    f.commit("main", 1, ANN, T0, "a1", &[], &[("x", "1")]);
    f.commit("main", 2, ANN, T0 + 200, "a2", &[1], &[("x", "2")]);
    f.run(&a);
    let mut f = Fast::default();
    f.commit("main", 1, BOB, T0 + 100, "b1", &[], &[("y", "1")]);
    f.commit("dev", 2, BOB, T0 + 300, "b2", &[1], &[("y", "2")]);
    f.run(&b);
    let mut log = Log::open(&env, &[&a, &b], json!({}), json!({"sort": "bek", "showLongEdges": false})).await;
    assert_eq!(log.view["rowCount"], json!(4));
    log.call("log.setOptions", json!({"options": opts()})).await;
    assert_eq!(log.subjects().await, ["b2", "a2", "b1", "a1"]);
    assert_eq!(log.rows().await[0]["root"], b.root());
    assert_eq!(log.filter(json!({"roots": [a.root()]})).await, ["a2", "a1"]);
    assert!(log.filter(json!({"roots": []})).await.is_empty(), "空列表表示一个仓库都不看");
    assert_eq!(log.filter(json!({"branches": ["main"]})).await, ["a2", "b1", "a1"]);
    assert_eq!(log.filter(json!({"branches": ["dev"]})).await, ["b2", "b1"]);
    assert_eq!(log.filter(json!({"paths": [{"root": b.root(), "path": "y", "isDirectory": false}]})).await, ["b2", "b1"]);
    assert_eq!(log.filter(json!({"text": "1"})).await, ["b1", "a1"]);
    assert_eq!(log.filter(json!({"text": "2", "roots": [b.root()]})).await, ["b2"]);
    log.filter(json!({})).await;
    let q = json!({"viewId": log.id, "query": "main", "root": b.root()});
    assert_eq!(env.ok("log.locate", q).await["row"], json!(2));
    let p = env.open(&[&a, &b]);
    let users = env.ok("log.users", json!({"project": p.id})).await;
    assert_eq!(users, json!([{"name": "Ann Lee", "email": "ann@example.com"}, {"name": "Bob", "email": "bob@example.com"}]));

    // 工作树：HEAD 与当前分支取各自的。
    a.git(&["reset", "-q", "--hard"]);
    let wt = env.root_dir().join("wt");
    a.git(&["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap(), "main~1"]);
    let w = TestRepo { path: wt };
    *p.roots.write() = vec![a.path.clone(), b.path.clone(), w.path.clone()];
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.view["rowCount"], json!(6));
    let rows = log.rows().await;
    let row = rows.iter().find(|r| r["root"] == w.root() && r["subject"] == json!("a1")).unwrap();
    assert_eq!(row["refs"], json!([{"kind": "head", "name": "HEAD"}, {"kind": "local", "name": "wt", "current": true}]));
    let row = rows.iter().find(|r| r["root"] == w.root() && r["subject"] == json!("a2")).unwrap();
    assert_eq!(row["inCurrentBranch"], json!(false));
    *p.roots.write() = vec![b.path.clone()];
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.view["rowCount"], json!(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn locate() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    r.git(&["branch", "main-2", "dev"]);
    r.git(&["tag", "-a", "v1", "-m", "t", "feature/x"]);
    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    let found = |row: u64, h: &str| json!({"kind": "found", "row": row, "hash": h, "root": r.root()});
    let top = r.head();
    assert_eq!(log.locate(" main, ").await, found(0, &top));
    assert_eq!(log.locate("HEAD").await, found(0, &top));
    assert_eq!(log.locate("refs/heads/main").await, found(0, &top));
    assert_eq!(log.locate("v1").await["row"], json!(3));
    assert_eq!(log.locate("feat").await["row"], json!(3));
    assert_eq!(log.locate(&top[..7]).await, found(0, &top));
    assert_eq!(log.locate(&format!("({})", top.to_uppercase())).await, found(0, &top));
    for q in ["nothing", "", "ab", "ffffffffffffffffffffffffffffffffffffffff"] {
        assert_eq!(log.locate(q).await, json!({"kind": "notFound"}));
    }
    log.filter(json!({"branches": ["dev"]})).await;
    assert_eq!(log.locate(&top).await, json!({"kind": "filteredOut", "hash": top, "root": r.root()}));
    assert_eq!(log.locate("dev").await["row"], json!(0));
}

#[tokio::test(flavor = "multi_thread")]
async fn details() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    let long = format!("长标题{}\n\n第一段 \"引号\" 'x'\n\n  缩进保留 🎉", "字".repeat(3000));
    std::fs::write(env.root_dir().join("msg"), &long).unwrap();
    r.git(&["commit", "-q", "--allow-empty", "-F", env.root_dir().join("msg").to_str().unwrap()]);
    let log = Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!(log.rows().await[0]["subject"].as_str().unwrap().chars().count(), 2000);
    let (h, m) = (r.head(), rev(&r, "HEAD~2"));
    let c = |h: &str| json!({"root": r.root(), "hash": h});
    let d = env.ok("log.details", json!({"commits": [c(&m), c(&h[..10]), c(&m)], "withSignature": true})).await;
    assert_eq!(d.as_array().unwrap().len(), 3);
    assert_eq!(d[0], d[2]);
    assert_eq!((d[0]["message"].clone(), d[0]["parents"].as_array().unwrap().len()), (json!("M merge\n\nbody mentions needle"), 2));
    assert_eq!(d[0]["signature"], json!({"status": "none"}));
    assert_eq!((d[1]["message"].clone(), d[1]["hash"].clone()), (json!(long), json!(h)));
    assert_eq!(d[1]["refs"][1], json!({"kind": "local", "name": "main", "current": true}));
    let d = env.ok("log.details", json!({"commits": [c(&m)]})).await;
    assert_eq!(d[0]["signature"], Value::Null);
    assert_eq!(env.ok("log.details", json!({"commits": []})).await, json!([]));
    let bad = |h: &str| json!({"commits": [c(h)]});
    assert_eq!(env.rpc("log.details", bad("1234567890123456789012345678901234567890")).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("log.details", bad("--all")).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("log.files", bad("main")).await.unwrap_err().code, "invalidArgs");
    assert_eq!(env.rpc("log.files", bad("1234567890123456789012345678901234567890")).await.unwrap_err().code, "notFound");
}

#[tokio::test(flavor = "multi_thread")]
async fn files() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    let body: String = (0..40).map(|i| format!("line {i}\n")).collect();
    r.write("old name.txt", &body);
    r.write("conf.txt", "base\n");
    std::fs::write(r.path.join("bin.dat"), [0u8, 1, 2, 255]).unwrap();
    let root = r.commit(QUOTED, "1", "root");
    r.git(&["mv", "old name.txt", "新 name.txt"]);
    std::fs::write(r.path.join("bin.dat"), [0u8, 9]).unwrap();
    let ren = r.commit("a.txt", "1", "rename");
    r.git(&["checkout", "-q", "-b", "side"]);
    r.write("conf.txt", "side\n");
    let side = r.commit("side.txt", "1", "side");
    r.git(&["checkout", "-q", "main"]);
    r.write("conf.txt", "main\n");
    let main = r.commit("main.txt", "1", "main");
    assert!(!r.try_git(&["merge", "side"]).0);
    r.write("conf.txt", "both\n");
    r.git(&["add", "-A"]);
    r.git(&["commit", "-q", "-m", "merge"]);
    let merge = r.head();
    r.git(&["commit", "-q", "--allow-empty", "-m", "empty"]);
    let empty = r.head();
    let c = |h: &str| json!({"root": r.root(), "hash": h});
    // 先在没有打开日志时调用，再在打开后调用，两条路径结果一致。
    env.open(&[&r]);
    let q = json!({"commits": [c(&merge), c(&ren), c(&root), c(&empty)]});
    let v = env.ok("log.files", q.clone()).await;
    Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!(env.ok("log.files", q).await, v);
    assert_eq!(v[0]["hash"], json!(merge));
    assert_eq!(
        v[0]["groups"],
        json!([
            {"parent": null, "changes": [{"path": "conf.txt", "status": "modified"}]},
            {"parent": main, "changes": [{"path": "conf.txt", "status": "modified"}, {"path": "side.txt", "status": "added"}]},
            {"parent": side, "changes": [{"path": "conf.txt", "status": "modified"}, {"path": "main.txt", "status": "added"}]},
        ])
    );
    assert_eq!(
        v[1]["groups"],
        json!([{"parent": root, "changes": [
            {"path": "a.txt", "status": "added"},
            {"path": "bin.dat", "status": "modified"},
            {"path": "新 name.txt", "oldPath": "old name.txt", "status": "renamed", "similarity": 100},
        ]}])
    );
    assert_eq!(v[2]["groups"][0]["parent"], Value::Null);
    let paths: Vec<&str> = v[2]["groups"][0]["changes"].as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["bin.dat", "conf.txt", "old name.txt", QUOTED]);
    assert_eq!(v[3]["groups"], json!([{"parent": merge, "changes": []}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn shallow_clone() {
    let env = TestEnv::new().await;
    let src = sample(&env, "src");
    let url = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, src.path.to_string_lossy().replace('\\', "/"));
    let dst = env.root_dir().join("dst");
    src.git(&["clone", "-q", "--depth=1", &url, dst.to_str().unwrap()]);
    let d = TestRepo { path: dst };
    let mut log = Log::open(&env, &[&d], json!({}), opts()).await;
    assert_eq!(log.subjects().await, ["C top"]);
    assert_eq!(log.rows().await[0]["parents"], json!([]));
    let c = json!({"commits": [{"root": d.root(), "hash": d.head()}]});
    assert_eq!(env.ok("log.files", c.clone()).await[0]["groups"], json!([{"parent": null, "changes": []}]));
    // 加深后边界提交的父发生变化，必须全量重读。
    d.git(&["fetch", "-q", "--unshallow"]);
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.view["rowCount"], json!(6));
    assert_eq!(env.ok("log.files", c).await[0]["groups"][0]["changes"], json!([{"path": "src/a.txt", "status": "modified"}]));
}

/// 指向非提交对象的标签、嵌套标签、replace 引用、stash 与 sha256 仓库。
#[tokio::test(flavor = "multi_thread")]
async fn odd_refs_and_sha256() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    let blob = r.git(&["rev-parse", "HEAD:src/a.txt"]);
    r.git(&["tag", "blob", &blob]);
    r.git(&["tag", "-a", "-m", "x", "inner", "dev"]);
    r.git(&["tag", "-a", "-m", "x", "outer", "inner"]);
    r.write("src/a.txt", "wip");
    r.git(&["stash", "-q"]);
    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!(log.view["rowCount"], json!(7));
    let names: Vec<Value> = log.rows().await[1]["refs"].as_array().unwrap().iter().map(|x| x["name"].clone()).collect();
    assert_eq!(names, [json!("dev"), json!("inner"), json!("outer")]);
    assert_eq!(log.locate("blob").await["kind"], json!("notFound"));
    // replace 改变了已有提交的父，须全量重读。
    r.git(&["replace", "--graft", "main", "main~3"]);
    log.call("log.refresh", json!({})).await;
    assert_eq!(log.rows().await[0]["parents"], json!([rev(&r, "refs/tags/inner~2")]));

    let p = env.root_dir().join("s256");
    std::fs::create_dir_all(&p).unwrap();
    let s = TestRepo { path: p };
    if !s.try_git(&["init", "-q", "--object-format=sha256"]).0 {
        return;
    }
    s.commit("a", "1", "one");
    let h = s.commit("b", "1", "two");
    let mut log = Log::open(&env, &[&s], json!({}), opts()).await;
    assert_eq!(log.subjects().await, ["two", "one"]);
    assert_eq!(log.filter(json!({"text": h})).await, ["two"]);
    let f = env.ok("log.files", json!({"commits": [{"root": s.root(), "hash": h}]})).await;
    assert_eq!(f[0]["groups"][0]["changes"], json!([{"path": "b", "status": "added"}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn containing_branches() {
    let env = TestEnv::new().await;
    let r = sample(&env, "r");
    r.git(&["tag", "v10", "main"]);
    r.git(&["tag", "v9", "main"]);
    r.git(&["update-ref", "refs/remotes/origin/main", "main~1"]);
    let q = |h: String| json!({"root": r.root(), "hash": h});
    let want = json!({"local": ["dev", "main"], "remote": ["origin/main"], "tags": ["v9", "v10"]});
    // 未加载日志时由 git 计算，加载后在内存中计算。
    assert_eq!(env.ok("log.containingBranches", q(rev(&r, "main~2"))).await, want);
    Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!(env.ok("log.containingBranches", q(rev(&r, "main~2"))).await, want);
    // 不在任何引用中的提交。
    let tree = r.git(&["rev-parse", "HEAD^{tree}"]);
    let dangling = r.git(&["commit-tree", &tree, "-m", "dangling"]);
    assert_eq!(env.ok("log.containingBranches", q(dangling)).await, json!({"local": [], "remote": [], "tags": []}));
    assert_eq!(env.rpc("log.containingBranches", q("0123456789012345678901234567890123456789".into())).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("log.containingBranches", q("-x".into())).await.unwrap_err().code, "invalidArgs");
}

#[tokio::test(flavor = "multi_thread")]
async fn complete_path() {
    let env = TestEnv::new().await;
    let r = sample(&env, "Repo A");
    let b = env.repo("b");
    b.commit("src/inner/Main.rs", "1", "x");
    let p = env.open(&[&r, &b]);
    let ask = |q: String, limit: usize| {
        let (env, id) = (&env, p.id.clone());
        async move {
            let v = env.ok("log.completePath", json!({"project": id, "query": q, "limit": limit})).await;
            v.as_array().unwrap().iter().map(|x| (x["path"].as_str().unwrap().to_string(), x["isDirectory"].as_bool().unwrap())).collect::<Vec<_>>()
        }
    };
    let s = |p: &str, d: bool| (p.to_string(), d);
    assert_eq!(ask("src/a".into(), 10).await, [s("src/a.txt", false)]);
    assert_eq!(ask("main".into(), 10).await, [s("src/inner/Main.rs", false)]);
    assert_eq!(ask("中文".into(), 10).await, [s("中文 目录", true), s(ODD, false)]);
    assert_eq!(ask("SRC\\IN".into(), 1).await, [s("src/inner", true)]);
    assert_eq!(ask("".into(), 10).await.len(), 4);
    assert_eq!(ask("b/src/inner/".into(), 10).await, [s("src/inner/Main.rs", false)]);
    assert_eq!(ask(b.path.join("src").join("inner").join("M").to_string_lossy().into_owned(), 10).await, [s("src/inner/Main.rs", false)]);
    // 索引变化后缓存失效。
    r.commit("zeta/new.txt", "1", "z");
    assert_eq!(ask("zeta".into(), 10).await.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn cherry_pick_highlight() {
    let env = TestEnv::new().await;
    let r = env.repo("r");
    r.commit("a.txt", "1\n", "base");
    r.git(&["checkout", "-q", "-b", "topic"]);
    r.commit("p.txt", "p\n", "picked");
    r.commit("n.txt", "n\n", "not picked");
    r.git(&["checkout", "-q", "main"]);
    r.commit("m.txt", "m\n", "main only");
    r.git(&["cherry-pick", "topic~1"]);
    let mut log = Log::open(&env, &[&r], json!({"branches": ["topic"]}), opts()).await;
    log.call("log.setCherryPickHighlight", json!({"compare": {"root": r.root(), "source": "main", "target": "topic"}})).await;
    let flags = |rows: Vec<Value>| -> Vec<(String, bool)> { rows.iter().map(|r| (r["subject"].as_str().unwrap().into(), r["cherryPicked"] == json!(true))).collect() };
    assert_eq!(flags(log.rows().await), [("not picked".into(), false), ("picked".into(), true), ("base".into(), true)]);
    // 刷新后重新计算。
    r.git(&["cherry-pick", "topic"]);
    log.call("log.refresh", json!({})).await;
    assert!(flags(log.rows().await).iter().all(|f| f.1));
    log.call("log.setCherryPickHighlight", json!({"compare": null})).await;
    assert!(flags(log.rows().await).iter().all(|f| !f.1));
    let bad = |s: &str| json!({"viewId": log.id, "compare": {"root": r.root(), "source": "main", "target": s}});
    assert_eq!(env.rpc("log.setCherryPickHighlight", bad("nope")).await.unwrap_err().code, "notFound");
    assert_eq!(env.rpc("log.setCherryPickHighlight", bad("--x")).await.unwrap_err().code, "invalidArgs");
}

/// 生成 `n` 个提交、含大量合并的历史；最后更新 main 与若干分支、标签。
fn big(r: &TestRepo, n: usize) {
    let mut f = Fast::default();
    let people: Vec<String> = (0..200).map(|i| format!("Dev {i} <dev{i}@example.com>")).collect();
    // main 的最近提交，以及若干进行中的特性分支。
    let mut main = 1;
    let mut open: Vec<(usize, usize)> = vec![];
    f.commit("main", 1, &people[0], T0, "root", &[], &[("f0", "0")]);
    let mut seed = 12345u64;
    let mut rnd = |m: usize| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) as usize % m
    };
    for i in 2..=n {
        let who = &people[rnd(200)];
        let t = T0 + i as i64 * 60;
        let file = format!("dir{}/f{}", rnd(50), rnd(40));
        let text = i.to_string();
        let files = [(file.as_str(), text.as_str())];
        let msg = format!("commit {i} touching {file}{}", if i % 97 == 0 { " needle" } else { "" });
        if !open.is_empty() && rnd(10) < 2 {
            let (_, tip) = open.swap_remove(rnd(open.len()));
            f.commit("main", i, who, t, &format!("Merge branch {i}"), &[main, tip], &[]);
            main = i;
        } else if open.len() < 12 && rnd(10) < 3 {
            f.commit("tmp", i, who, t, &msg, &[main], &files);
            open.push((i, i));
        } else if !open.is_empty() && rnd(10) < 6 {
            let k = rnd(open.len());
            f.commit("tmp", i, who, t, &msg, &[open[k].1], &files);
            open[k].1 = i;
        } else {
            f.commit("main", i, who, t, &msg, &[main], &files);
            main = i;
        }
    }
    for (k, (_, tip)) in open.iter().enumerate() {
        write!(f.0, "reset refs/heads/topic/{k}\nfrom :{tip}\n\n").unwrap();
    }
    write!(f.0, "reset refs/tags/v0\nfrom :{}\n\n", n / 2).unwrap();
    f.run(r);
    r.git(&["update-ref", "-d", "refs/heads/tmp"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn background_load_failure_is_reported() {
    let env = TestEnv::new().await;
    let r = env.repo("broken");
    let mut f = Fast::default();
    for i in 1..=2600usize {
        let parents: Vec<usize> = if i > 1 { vec![i - 1] } else { vec![] };
        f.commit("main", i, ANN, T0 + i as i64, &format!("c{i}"), &parents, &[]);
    }
    f.run(&r);
    // 拿掉首屏读不到的一个旧提交，模拟仓库损坏。
    let old = r.git(&["rev-parse", "main~2500"]);
    let packs = r.path.join(".git/objects/pack");
    let pack = std::fs::read_dir(&packs).unwrap().map(|e| e.unwrap().path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
    let moved = env.root_dir().join("old.pack");
    std::fs::rename(&pack, &moved).unwrap();
    std::fs::remove_file(pack.with_extension("idx")).unwrap();
    let ok = Command::new("git").current_dir(&r.path).args(["unpack-objects", "-q"]).stdin(std::fs::File::open(&moved).unwrap()).status().unwrap();
    assert!(ok.success());
    let object = r.path.join(format!(".git/objects/{}/{}", &old[..2], &old[2..]));
    let saved = std::fs::read(&object).unwrap();
    std::fs::remove_file(&object).unwrap();

    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!(log.view["complete"], json!(false));
    let t = Instant::now();
    while !env.events_named("log.updated").iter().any(|e| e["viewId"] == json!(log.id) && e["error"].as_str().is_some_and(|m| !m.is_empty())) {
        assert!(t.elapsed() < Duration::from_secs(20), "读取失败没有通知");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // 修好后刷新即可取得完整历史。
    std::fs::write(&object, saved).unwrap();
    log.call("log.refresh", json!({})).await;
    assert_eq!((log.view["complete"].clone(), log.view["rowCount"].clone()), (json!(true), json!(2600)));
}

#[tokio::test(flavor = "multi_thread")]
async fn first_block_then_full() {
    let env = TestEnv::new().await;
    let r = env.repo("big");
    big(&r, 6000);
    let mut log = Log::open(&env, &[&r], json!({}), opts()).await;
    assert_eq!((log.view["complete"].clone(), log.view["rowCount"].clone()), (json!(false), json!(1000)));
    let first = log.rows().await;
    // 截断处的父提交未加载：边以箭头结束，悬停只给出哈希。
    let (row, id) = first
        .iter()
        .enumerate()
        .rev()
        .find_map(|(i, r)| r["graph"].as_array().unwrap().iter().find(|e| e["terminal"] == json!(true) && e["style"] == json!("solid") && e["dir"] == json!("down")).map(|e| (i, e["id"].clone())))
        .unwrap();
    let h = env.rpc("log.graphHover", log.with(json!({"row": row, "elementId": id}))).await;
    // 后台加载可能已完成并换了版本。
    match h {
        Ok(h) => {
            assert_eq!(h["jumpTo"]["row"], Value::Null);
            assert_eq!(h["jumpTo"]["hash"].as_str().unwrap().len(), 40);
        }
        Err(e) => assert_eq!(e.code, "staleView"),
    }
    // 首屏阶段定位较老的提交会等待完整历史。
    let old = r.git(&["rev-list", "--max-parents=0", "main"]);
    assert_eq!(log.locate(&old).await["kind"], json!("found"));
    log.wait_complete().await;
    assert_eq!(log.view["rowCount"].as_u64().unwrap().to_string(), r.git(&["rev-list", "--count", "--all"]));
    let all = log.rows().await;
    for (a, b) in first[..900].iter().zip(&all) {
        assert_eq!(a["hash"], b["hash"]);
    }
    // 文本过滤先返回部分结果，再补齐。
    let mut t = Log::open(&env, &[&r], json!({"text": "commit"}), opts()).await;
    assert_eq!((t.view["complete"].clone(), t.view["rowCount"].clone()), (json!(false), json!(2000)));
    t.wait_complete().await;
    assert_eq!(t.view["rowCount"].as_u64().unwrap().to_string(), r.git(&["rev-list", "--count", "--all", "-i", "--grep=commit"]));

    // 新过滤取代旧过滤。
    let (a, b) = tokio::join!(
        env.rpc("log.setFilter", json!({"viewId": log.id, "filter": {"text": "needle"}})),
        async {
            tokio::time::sleep(Duration::from_millis(2)).await;
            env.rpc("log.setFilter", json!({"viewId": log.id, "filter": {"text": "Merge"}})).await
        }
    );
    if let Err(e) = a {
        assert_eq!(e.code, "canceled");
    }
    log.view = b.unwrap();
    log.wait_complete().await;
    assert!(log.subjects().await.iter().all(|s| s.starts_with("Merge")));
    // 取消调用方的任务。
    let args = json!({"viewId": log.id, "filter": {"paths": [{"root": r.root(), "path": "dir1", "isDirectory": true}]}, "taskId": "t1"});
    let (a, _) = tokio::join!(env.rpc("log.setFilter", args), async {
        tokio::time::sleep(Duration::from_millis(3)).await;
        env.eng.cancel_task("t1");
    });
    assert_eq!(a.unwrap_err().code, "canceled");
}

/// 约 10 万提交的性能测量：
/// `cargo test --release -p gitcore --test log performance -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn performance() {
    let n: usize = std::env::var("LOG_COMMITS").ok().and_then(|s| s.parse().ok()).unwrap_or(100_000);
    let env = TestEnv::new().await;
    let r = env.repo("big");
    big(&r, n);
    let p = env.open(&[&r]);
    macro_rules! time {
        ($name:expr, $e:expr) => {{
            let t = Instant::now();
            let v = $e;
            println!("{:<28} {:>8.1} ms", $name, t.elapsed().as_secs_f64() * 1000.0);
            v
        }};
    }
    println!("commits: {n}");
    let mut log = time!("open (first block)", Log::open(&env, &[&r], json!({}), opts()).await);
    time!("full load", log.wait_complete().await);
    println!("rows: {}", log.view["rowCount"]);
    let mid = n / 2;
    for from in [0, mid, n - 200] {
        time!(format!("rows 60 @{from}"), env.ok("log.rows", log.with(json!({"from": from, "count": 60}))).await);
    }
    let id = log.id.clone();
    let set = |f: Value| json!({"viewId": id, "filter": f});
    for (name, f) in [
        ("filter branch", json!({"branches": ["topic/0"]})),
        ("filter user", json!({"users": ["Dev 7"]})),
        ("filter text (first result)", json!({"text": "needle"})),
        ("filter path dir", json!({"paths": [{"root": r.root(), "path": "dir7", "isDirectory": true}]})),
        ("filter range", json!({"branches": ["v0..main"]})),
        ("filter clear", json!({})),
    ] {
        let v = time!(name, env.ok("log.setFilter", set(f)).await);
        println!("    -> {} rows, complete {}", v["rowCount"], v["complete"]);
        if v["complete"] == json!(false) {
            time!("    completed", log.wait(|v| v["complete"] == json!(true) && v["rowCount"] != json!(n)).await);
        }
    }
    for (name, sort) in [("sort bek", "bek"), ("sort linear", "linear"), ("sort bek again", "bek"), ("sort off", "off")] {
        log.view = time!(name, env.ok("log.setOptions", json!({"viewId": log.id, "options": {"sort": sort, "showLongEdges": false}})).await);
        if sort == "linear" {
            time!("rows 60 (linear)", env.ok("log.rows", log.with(json!({"from": mid, "count": 60}))).await);
            time!("hover (linear, bottom)", env.ok("log.graphHover", log.with(json!({"row": n - 50, "elementId": 0}))).await);
        }
    }
    time!("collapse all", log.call("log.collapseAll", json!({})).await);
    time!("expand all", log.call("log.expandAll", json!({})).await);
    time!("refresh (no change)", log.call("log.refresh", json!({})).await);
    let tree = r.git(&["rev-parse", "main^{tree}"]);
    let c = r.git(&["commit-tree", &tree, "-p", "main", "-m", "new top"]);
    r.git(&["update-ref", "refs/heads/main", &c]);
    time!("refresh (1 new commit)", log.call("log.refresh", json!({})).await);
    assert_eq!(log.view["rowCount"], json!(n + 1));
    let root = r.git(&["rev-list", "--max-parents=0", "main"]);
    time!("containing branches (root)", env.ok("log.containingBranches", json!({"root": r.root(), "hash": root})).await);
    time!("locate root", log.locate(&root).await);
    time!("users", env.ok("log.users", json!({"project": p.id})).await);
}

/// 仓库很多时，后台补齐的结果不能互相挤掉，否则会反复重跑且永远不完整。
#[tokio::test(flavor = "multi_thread")]
async fn text_filter_completes_with_many_roots() {
    let env = TestEnv::new().await;
    let repos: Vec<TestRepo> = (0..66).map(|i| env.repo(&format!("r{i:02}"))).collect();
    for (i, r) in repos.iter().enumerate() {
        let mut f = Fast::default();
        let n = if i == 0 { 2100 } else { 1 };
        for k in 1..=n {
            let parents: Vec<usize> = if k > 1 { vec![k - 1] } else { vec![] };
            f.commit("main", k, "A <a@x>", 1_600_000_000 + k as i64, "fix", &parents, &[]);
        }
        f.run(r);
    }
    let mut l = Log::open(&env, &repos.iter().collect::<Vec<_>>(), json!({}), opts()).await;
    l.wait_complete().await;
    l.call("log.setFilter", json!({"filter": {"text": "fix"}})).await;
    let first = l.view["version"].as_u64().unwrap();
    if l.view["complete"] == json!(false) {
        l.wait(|v| v["complete"] == json!(true) && v["version"].as_u64() > Some(first)).await;
    }
    assert_eq!(l.view["rowCount"], json!(2165));
    let version = l.view["version"].as_u64().unwrap();
    // 已完整后不再有后台重算，切换排序也直接用已有结果。
    l.call("log.setOptions", json!({"options": {"sort": "bek", "showLongEdges": false}})).await;
    assert_eq!((l.view["complete"].clone(), l.view["rowCount"].clone(), l.view["version"].as_u64()), (json!(true), json!(2165), Some(version + 1)));
}
