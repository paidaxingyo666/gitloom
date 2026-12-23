//! 引擎：全局状态、事件、写锁、任务、与前端的交互请求。
use crate::askpass::SecretCache;
use crate::console::Console;
use crate::error::{Result, RpcError};
use crate::events::{AppEvent, EventSink};
use crate::helper::Helper;
use crate::settings::SettingsStore;
use crate::types::{RepoChangeKind, RepoChanged};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Value};
use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{broadcast, oneshot, OwnedMutexGuard};
use tokio_util::sync::CancellationToken;

pub struct EngineOptions {
    /// 应用数据目录（设置、最近项目、搁置等）。
    pub data_dir: PathBuf,
    /// 作为 GIT_ASKPASS / GIT_EDITOR 被 git 启动的可执行文件。
    pub helper_exe: PathBuf,
    pub sink: EventSink,
}

/// 按类型存取的模块私有状态，避免各模块改动共享结构体。
#[derive(Default)]
pub struct StateMap(RwLock<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>);

impl StateMap {
    pub fn get<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        let id = TypeId::of::<T>();
        if let Some(v) = self.0.read().get(&id) {
            return v.clone().downcast::<T>().expect("state type");
        }
        let mut w = self.0.write();
        w.entry(id).or_insert_with(|| Arc::new(T::default())).clone().downcast::<T>().expect("state type")
    }
}

/// 一个打开的项目（对应一个窗口），可包含多个 git 根。
pub struct Project {
    pub id: String,
    pub path: PathBuf,
    pub name: String,
    pub roots: RwLock<Vec<PathBuf>>,
    pub data_dir: PathBuf,
    pub state: StateMap,
}

pub struct Engine {
    sink: EventSink,
    pub data_dir: PathBuf,
    pub console: Console,
    pub helper: Helper,
    pub secrets: SecretCache,
    pub settings: SettingsStore,
    pub projects: RwLock<HashMap<String, Arc<Project>>>,
    pub state: StateMap,
    tasks: Mutex<HashMap<String, CancellationToken>>,
    /// 未应答的交互：应答通道与事件内容。
    interactions: Mutex<HashMap<String, (oneshot::Sender<Value>, Value)>>,
    locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    /// 仓库变化的内部广播，模块据此失效缓存。
    pub repo_changes: broadcast::Sender<RepoChanged>,
    detected_git: once_cell::sync::OnceCell<PathBuf>,
}

impl Engine {
    pub async fn new(opts: EngineOptions) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&opts.data_dir)?;
        crate::platform::allow_interrupt();
        let eng = Arc::new(Self {
            console: Console::new(opts.sink.clone()),
            sink: opts.sink,
            helper: Helper::new(opts.helper_exe),
            secrets: SecretCache::default(),
            settings: SettingsStore::load(opts.data_dir.join("settings.json")),
            data_dir: opts.data_dir,
            projects: Default::default(),
            state: StateMap::default(),
            tasks: Default::default(),
            interactions: Default::default(),
            locks: Default::default(),
            repo_changes: broadcast::channel(1024).0,
            detected_git: Default::default(),
        });
        Helper::start(&eng).await?;
        Ok(eng)
    }

    pub fn emit(&self, name: &str, payload: Value) {
        (self.sink)(AppEvent { name: name.to_string(), payload });
    }

    pub fn git_executable(&self) -> PathBuf {
        let configured = self.settings.get().git.executable;
        if !configured.trim().is_empty() {
            return crate::platform::resolve_git(Path::new(configured.trim()));
        }
        if let Some(p) = self.detected_git.get() {
            return p.clone();
        }
        let p = crate::platform::detect_git();
        // 没找到时不缓存，用户装好 git 后无需重启应用。
        if p.is_absolute() {
            let _ = self.detected_git.set(p.clone());
        }
        p
    }

    pub fn project(&self, id: &str) -> Result<Arc<Project>> {
        self.projects.read().get(id).cloned().ok_or_else(|| RpcError::not_found(format!("Unknown project {id}")))
    }

    /// 包含该仓库根的项目（同一仓库可能在多个窗口打开）。
    pub fn projects_of_root(&self, root: &Path) -> Vec<Arc<Project>> {
        self.projects.read().values().filter(|p| p.roots.read().iter().any(|r| r == root)).cloned().collect()
    }

    /// 登记一个已打开的项目；`project.open` 与测试共用。同一路径重复打开返回已有实例。
    pub fn register_project(&self, path: &Path, roots: Vec<PathBuf>) -> Arc<Project> {
        let id = crate::util::sha1_hex(path.to_string_lossy().as_bytes())[..16].to_string();
        let mut w = self.projects.write();
        if let Some(p) = w.get(&id) {
            *p.roots.write() = roots;
            return p.clone();
        }
        let p = Arc::new(Project {
            name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string_lossy().into_owned()),
            data_dir: self.data_dir.join("projects").join(&id),
            path: path.to_path_buf(),
            roots: RwLock::new(roots),
            state: StateMap::default(),
            id: id.clone(),
        });
        w.insert(id, p.clone());
        p
    }

    /// 仓库发生变化时调用：写操作完成后由各模块调用，外部变化由文件监听调用。
    /// 先通知内部缓存失效，再向前端广播 `repo.changed`。
    pub fn notify_repo_changed(&self, root: &Path, kinds: &[RepoChangeKind], paths: Option<Vec<String>>) {
        let _ = self.repo_changes.send(RepoChanged { root: root.to_path_buf(), kinds: kinds.to_vec(), paths });
        for p in self.projects_of_root(root) {
            self.emit("repo.changed", json!({"project": p.id, "root": root, "kinds": kinds}));
        }
    }

    /// 是否有写操作正在进行；文件监听据此推迟刷新，避免中间态闪烁。
    pub fn is_write_locked(&self, root: &Path) -> bool {
        self.locks.lock().get(root).map(|m| m.try_lock().is_err()).unwrap_or(false)
    }

    /// 仓库写锁。只允许在 rpc 处理函数的最外层获取一次；内部辅助函数不要再次获取，否则死锁。
    ///
    /// 排队期间任务被取消时返回 canceled；锁空闲时即使已取消也照常取得，由后续的 git 命令报告取消。
    pub async fn write_lock(&self, root: &Path) -> Result<OwnedMutexGuard<()>> {
        let m = self.locks.lock().entry(root.to_path_buf()).or_default().clone();
        let cancel = crate::task::current().cancel;
        tokio::select! {
            biased;
            g = m.lock_owned() => Ok(g),
            _ = cancel.cancelled() => Err(RpcError::canceled()),
        }
    }

    pub fn begin_task(&self, id: &str) -> CancellationToken {
        let t = CancellationToken::new();
        self.tasks.lock().insert(id.to_string(), t.clone());
        t
    }
    pub fn end_task(&self, id: &str) {
        self.tasks.lock().remove(id);
    }
    pub fn cancel_task(&self, id: &str) -> bool {
        self.tasks.lock().get(id).map(|t| t.cancel()).is_some()
    }
    /// 应用退出前调用：取消进行中的任务并等 git 子进程结束，否则它们会成为孤儿继续运行。
    pub async fn shutdown(&self) {
        self.tasks.lock().values().for_each(|t| t.cancel());
        // 中断后强杀与清理最多需要数秒，见 ProcessTree::terminate。
        for _ in 0..160 {
            if self.tasks.lock().is_empty() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// 向前端发起交互（凭据、编辑提交消息等）并等待 `app.respond`。
    /// 前端以 `null` 应答表示用户取消。
    pub async fn interact(&self, kind: &str, payload: Value) -> Result<Value> {
        let id = crate::util::random_id();
        let (tx, rx) = oneshot::channel();
        let event = json!({"id": id, "kind": kind, "payload": payload});
        self.interactions.lock().insert(id.clone(), (tx, event.clone()));
        self.emit("interaction", event);
        let ctx = crate::task::current();
        let res = tokio::select! {
            r = rx => r.ok().filter(|v| !v.is_null()).ok_or_else(RpcError::canceled),
            _ = ctx.cancel.cancelled() => Err(RpcError::canceled()),
        };
        if res.is_err() {
            self.interactions.lock().remove(&id);
        }
        // 已应答也要通知：其他窗口可能还显示着同一个对话框。
        self.emit("interaction.closed", json!({"id": id}));
        res
    }

    /// 未应答的交互。发出请求时可能没有任何窗口，之后打开的窗口靠它补上。
    pub fn pending_interactions(&self) -> Vec<Value> {
        self.interactions.lock().values().map(|(_, e)| e.clone()).collect()
    }

    pub fn respond(&self, id: &str, value: Value) -> bool {
        match self.interactions.lock().remove(id) {
            Some((tx, _)) => tx.send(value).is_ok(),
            None => false,
        }
    }
}
