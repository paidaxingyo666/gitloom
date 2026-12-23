//! 集成测试夹具：临时目录中的真实 git 仓库 + 真实引擎。
//! 全局 git 配置被重定向到临时文件，不读写用户的 ~/.gitconfig。
#![allow(dead_code)]
use gitcore::engine::Project;
use gitcore::events::AppEvent;
use gitcore::{Engine, EngineOptions, RpcError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, Once};

static INIT: Once = Once::new();

pub struct TestEnv {
    pub dir: tempfile::TempDir,
    pub eng: Arc<Engine>,
    pub events: Arc<Mutex<Vec<AppEvent>>>,
}

fn global_config() {
    INIT.call_once(|| {
        let p = std::env::temp_dir().join(format!("gitloom-test-gitconfig-{}", std::process::id()));
        std::fs::write(
            &p,
            "[user]\n\tname = Tester\n\temail = tester@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[protocol \"file\"]\n\tallow = always\n[core]\n\tautocrlf = false\n",
        )
        .unwrap();
        std::env::set_var("GIT_CONFIG_GLOBAL", &p);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
}

/// 交叉编译的测试拿到别的机器上跑时，由环境变量指明辅助程序。
pub fn helper_exe() -> PathBuf {
    std::env::var_os("GITLOOM_TEST_HELPER").map_or_else(|| env!("CARGO_BIN_EXE_gitloom-helper").into(), PathBuf::from)
}

impl TestEnv {
    pub async fn new() -> Self {
        global_config();
        let dir = tempfile::tempdir().unwrap();
        let events: Arc<Mutex<Vec<AppEvent>>> = Default::default();
        let ev = events.clone();
        let eng = Engine::new(EngineOptions {
            data_dir: dir.path().join("data"),
            helper_exe: helper_exe(),
            sink: Arc::new(move |e| ev.lock().unwrap().push(e)),
        })
        .await
        .unwrap();
        Self { dir, eng, events }
    }

    /// 新建仓库 `<tmp>/<name>`，默认分支 main，尚无提交。
    pub fn repo(&self, name: &str) -> TestRepo {
        let p = native(self.root_dir(), name);
        std::fs::create_dir_all(&p).unwrap();
        let r = TestRepo { path: p };
        r.git(&["init", "-q"]);
        r
    }

    /// 裸远程仓库，返回路径。
    pub fn bare(&self, name: &str) -> PathBuf {
        let p = native(self.root_dir(), name);
        run(self.dir.path(), &["init", "-q", "--bare", p.to_str().unwrap()]);
        p
    }

    /// 临时目录的真实路径（macOS 上 /var 是符号链接）。
    pub fn root_dir(&self) -> PathBuf {
        let p = std::fs::canonicalize(self.dir.path()).unwrap();
        // Windows 的 canonicalize 会带 \\?\ 前缀，git 不接受。
        PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\").to_string())
    }

    pub fn open(&self, repos: &[&TestRepo]) -> Arc<Project> {
        let path = if let [one] = repos { one.path.clone() } else { self.root_dir() };
        self.eng.register_project(&path, repos.iter().map(|r| r.path.clone()).collect())
    }

    pub async fn rpc(&self, cmd: &str, args: Value) -> Result<Value, RpcError> {
        gitcore::rpc::rpc(&self.eng, cmd, args).await
    }
    pub async fn ok(&self, cmd: &str, args: Value) -> Value {
        match self.rpc(cmd, args).await {
            Ok(v) => v,
            Err(e) => panic!("{cmd} failed: {} {} {:?}", e.code, e.message, e.details),
        }
    }
    pub fn events_named(&self, name: &str) -> Vec<Value> {
        self.events.lock().unwrap().iter().filter(|e| e.name == name).map(|e| e.payload.clone()).collect()
    }
    /// 自动应答后续所有交互请求。
    pub fn auto_respond(&self, f: impl Fn(&Value) -> Value + Send + 'static) {
        let (eng, events) = (self.eng.clone(), self.events.clone());
        tokio::spawn(async move {
            let mut seen = 0;
            loop {
                let pending: Vec<Value> = {
                    let e = events.lock().unwrap();
                    let v = e[seen.min(e.len())..].iter().filter(|e| e.name == "interaction").map(|e| e.payload.clone()).collect();
                    seen = e.len();
                    v
                };
                for p in pending {
                    eng.respond(p["id"].as_str().unwrap(), f(&p));
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        });
    }
}

/// 逐段拼接相对路径，使结果只含本系统的分隔符。
pub fn native(base: PathBuf, rel: &str) -> PathBuf {
    rel.split('/').fold(base, |p, s| p.join(s))
}

pub struct TestRepo {
    pub path: PathBuf,
}

fn run(cwd: &Path, args: &[&str]) -> String {
    let o = Command::new("git").current_dir(cwd).args(args).output().unwrap();
    assert!(o.status.success(), "git {args:?} failed: {}{}", String::from_utf8_lossy(&o.stderr), String::from_utf8_lossy(&o.stdout));
    String::from_utf8_lossy(&o.stdout).trim_end().to_string()
}

impl TestRepo {
    pub fn git(&self, args: &[&str]) -> String {
        run(&self.path, args)
    }
    /// 允许失败，返回 (是否成功, 输出)。
    pub fn try_git(&self, args: &[&str]) -> (bool, String) {
        let o = Command::new("git").current_dir(&self.path).args(args).output().unwrap();
        (o.status.success(), format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
    }
    pub fn write(&self, path: &str, text: &str) {
        let p = self.path.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    pub fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.path.join(path)).unwrap()
    }
    pub fn exists(&self, path: &str) -> bool {
        self.path.join(path).exists()
    }
    /// 写文件、add、提交，返回提交哈希。
    pub fn commit(&self, path: &str, text: &str, msg: &str) -> String {
        self.write(path, text);
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", msg]);
        self.head()
    }
    pub fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"])
    }
    pub fn root(&self) -> Value {
        json!(self.path)
    }
}
