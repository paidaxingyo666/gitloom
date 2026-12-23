//! 文件监听：每个打开的仓库根一个监听器，去抖、过滤后经 `notify_repo_changed` 发出。
//! 监听不可用时退化为轮询。
use super::classify::{self, GitChange};
use super::poll;
use super::roots::{looks_like_root, real_path};
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::repo::ALL_KINDS;
use crate::types::{RepoChangeKind, RepoChanged};
use notify::event::{EventKind, ModifyKind};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const DEBOUNCE: Duration = Duration::from_millis(300);
/// 事件持续不断（如编译输出）时也要定期刷新。
const MAX_DELAY: Duration = Duration::from_secs(2);
const RESCAN_DELAY: Duration = Duration::from_secs(1);
/// 超过此数的路径不再逐个上报，改为整仓库标脏。
const MAX_PATHS: usize = 1000;
const MAX_PENDING: usize = 5000;

/// 监听方式。默认使用系统监听，失败才轮询。
pub struct WatchOptions {
    pub force_poll: AtomicBool,
    pub poll_ms: AtomicU64,
    /// 系统监听工作时核对 git 目录的间隔，0 为不核对。
    pub verify_ms: AtomicU64,
}
impl Default for WatchOptions {
    fn default() -> Self {
        // Windows 的监听缓冲区溢出或中途失效时没有任何通知，只能自己核对。
        let verify = if cfg!(windows) { 5_000 } else { 0 };
        Self { force_poll: AtomicBool::new(false), poll_ms: AtomicU64::new(60_000), verify_ms: AtomicU64::new(verify) }
    }
}

#[derive(Default)]
struct Watches {
    /// 串行化启停，避免同一根被启动两次。
    sync: tokio::sync::Mutex<()>,
    roots: Mutex<HashMap<PathBuf, Watch>>,
    containers: Mutex<HashMap<String, RecommendedWatcher>>,
    rescans: Mutex<HashSet<String>>,
}

struct Watch {
    stop: CancellationToken,
    /// 系统监听在工作；轮询模式下为 false。
    live: bool,
    ctx: Arc<Ctx>,
    _watcher: Option<RecommendedWatcher>,
}
impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

/// 该仓库的外部变化能被及时感知，缓存可信。
pub fn is_live(eng: &Engine, root: &Path) -> bool {
    eng.state.get::<Watches>().roots.lock().get(root).map(|w| w.live).unwrap_or(false)
}

#[derive(Default)]
struct Pending {
    kinds: HashSet<RepoChangeKind>,
    refs: HashSet<String>,
    all_refs: bool,
    rules: bool,
    /// 事件丢失或无法定位，全部重读。
    everything: bool,
    /// 工作区整体标脏。
    worktree: bool,
    paths: HashSet<String>,
    /// 工作区里出现或消失了 `.git`，项目的根列表可能变化。
    rescan: bool,
    since: Option<Instant>,
    last: Option<Instant>,
}

pub(super) struct Ctx {
    eng: Weak<Engine>,
    pub(super) root: PathBuf,
    pub(super) git: PathBuf,
    pub(super) common: PathBuf,
    /// 位于本仓库之内、另有监听器负责的其他根。
    nested: RwLock<Vec<PathBuf>>,
    /// 已确认被忽略的目录。事件回调里据此快速丢弃 node_modules、target 之类的海量事件。
    ignored: RwLock<HashSet<String>>,
    pending: Mutex<Pending>,
    wake: Notify,
    /// 最近一次通知时 git 目录的指纹，见 [`verify_loop`]。
    stamp: Mutex<Option<poll::GitStamp>>,
}

fn rel(base: &Path, p: &Path) -> Option<String> {
    p.strip_prefix(base).ok().map(|r| {
        let s = r.to_string_lossy();
        if cfg!(windows) { s.replace('\\', "/") } else { s.into_owned() }
    })
}

impl Ctx {
    fn on_event(&self, ev: notify::Result<Event>) {
        let Ok(ev) = ev else { return self.add(|p| p.everything = true) };
        if ev.need_rescan() {
            return self.add(|p| p.everything = true);
        }
        if matches!(ev.kind, EventKind::Access(_)) {
            return;
        }
        let renames = matches!(ev.kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)));
        for p in &ev.paths {
            self.on_path(p, renames);
        }
    }

    fn on_path(&self, p: &Path, structural: bool) {
        if let Some(r) = rel(&self.git, p) {
            return self.on_git(&r, true, self.git == self.common, structural);
        }
        if let Some(r) = rel(&self.common, p) {
            return self.on_git(&r, false, true, structural);
        }
        let Some(r) = rel(&self.root, p) else { return };
        if r.is_empty() {
            // 根目录自身的属性变化没有意义；被删除或改名则一切都要重查。
            return if structural && !p.exists() { self.add(|x| x.everything = true) } else { () };
        }
        if self.nested.read().iter().any(|n| p.starts_with(n)) {
            return;
        }
        if let Some(i) = r.split('/').position(|c| c.eq_ignore_ascii_case(".git")) {
            // 其他仓库的内部文件与本仓库无关，只关心 .git 本身的出现与消失。
            if structural && r.split('/').count() == i + 1 {
                self.add(|x| x.rescan = true);
            }
            return;
        }
        {
            let ign = self.ignored.read();
            if !ign.is_empty() && (ign.contains(&r) || classify::parents(&r).any(|d| ign.contains(d))) {
                return;
            }
        }
        // 整个仓库目录移入时只报告目录本身，不会提到其中的 .git。
        if structural && p.join(".git").exists() {
            self.add(|x| x.rescan = true);
        }
        // 子项变化时系统会附带报告目录被修改；目录自身没有可提交的内容。
        if !structural && p.is_dir() {
            return;
        }
        self.add(|x| {
            if classify::is_rules_file(&r) {
                x.rules = true;
            } else if x.paths.len() >= MAX_PENDING {
                x.worktree = true;
            } else {
                x.paths.insert(r);
            }
        });
    }

    fn on_git(&self, r: &str, own: bool, common: bool, structural: bool) {
        if r.is_empty() {
            return if structural && !self.git.exists() { self.add(|x| x.everything = true) } else { () };
        }
        let Some(c) = classify::git_path(r, own, common) else { return };
        self.add(|x| match c {
            GitChange::Kind(RepoChangeKind::Worktree) => x.worktree = true,
            GitChange::Kind(k) => {
                x.kinds.insert(k);
            }
            GitChange::Ref(r) => {
                x.refs.insert(r);
            }
            GitChange::AllRefs => x.all_refs = true,
            GitChange::Rules => x.rules = true,
        });
    }

    fn add(&self, f: impl FnOnce(&mut Pending)) {
        {
            let mut p = self.pending.lock();
            f(&mut p);
            let now = Instant::now();
            p.since.get_or_insert(now);
            p.last = Some(now);
        }
        self.wake.notify_one();
    }

    /// 去抖后还需等待多久；没有待处理事件时返回 None。
    fn wait(&self) -> Option<Duration> {
        let p = self.pending.lock();
        let (since, last) = (p.since?, p.last?);
        let due = (last + DEBOUNCE).min(since + MAX_DELAY);
        Some(due.saturating_duration_since(Instant::now()))
    }
}

/// 定期核对 git 目录，与上次通知时不同即说明有事件丢失，全部重读。
/// 工作区的遗漏由窗口获得焦点时的刷新弥补，而引用与当前分支没有别的补救途径。
async fn verify_loop(ctx: Arc<Ctx>, every: Duration, stop: CancellationToken) {
    loop {
        tokio::select! {
            _ = tokio::time::sleep(every) => {}
            _ = stop.cancelled() => return,
        }
        let Some(eng) = ctx.eng.upgrade() else { return };
        // 有事件待处理说明监听正常；写操作期间的变化由操作自己通知。
        let busy = || eng.is_write_locked(&ctx.root) || ctx.pending.lock().since.is_some();
        if busy() {
            continue;
        }
        let before = ctx.stamp.lock().clone();
        let now = stamp(&ctx).await;
        if busy() || *ctx.stamp.lock() != before || now == before {
            continue;
        }
        *ctx.stamp.lock() = now;
        ctx.add(|p| p.everything = true);
    }
}

fn head_ref(ctx: &Ctx) -> String {
    let head = std::fs::read_to_string(ctx.git.join("HEAD")).unwrap_or_default();
    head.trim().strip_prefix("ref: ").unwrap_or_default().to_string()
}

/// git 目录里有变化没被这批事件提到：同一批中丢了一部分。
fn has_unreported(ctx: &Ctx, p: &Pending, before: Option<poll::GitStamp>, now: Option<poll::GitStamp>) -> bool {
    use RepoChangeKind::*;
    let (Some(a), Some(b)) = (before, now) else { return false };
    (0..a.len()).filter(|i| a[*i] != b[*i]).map(|i| poll::STAMP_KINDS[i]).any(|k| {
        let reported = p.kinds.contains(&k)
            || match k {
                Refs => p.all_refs || !p.refs.is_empty(),
                Head => p.all_refs || p.refs.contains(&head_ref(ctx)),
                _ => false,
            };
        !reported
    })
}

async fn stamp(ctx: &Arc<Ctx>) -> Option<poll::GitStamp> {
    let c = ctx.clone();
    tokio::task::spawn_blocking(move || poll::git_stamp(&c)).await.ok()
}

async fn flush_loop(ctx: Arc<Ctx>, stop: CancellationToken) {
    loop {
        tokio::select! {
            _ = ctx.wake.notified() => {}
            _ = stop.cancelled() => return,
        }
        while let Some(d) = ctx.wait().filter(|d| !d.is_zero()) {
            tokio::select! {
                _ = tokio::time::sleep(d) => {}
                _ = stop.cancelled() => return,
            }
        }
        let Some(eng) = ctx.eng.upgrade() else { return };
        // 写操作期间推迟，避免把中间态推给界面；拿到锁即表示已结束，随即放开。
        if eng.is_write_locked(&ctx.root) {
            tokio::select! {
                g = eng.write_lock(&ctx.root) => drop(g),
                _ = stop.cancelled() => return,
            }
        }
        let mut p = std::mem::take(&mut *ctx.pending.lock());
        if p.since.is_none() {
            continue;
        }
        // 先取指纹再通知：之后的变化要么另有事件，要么在下次核对时发现。
        if eng.state.get::<WatchOptions>().verify_ms.load(Ordering::Relaxed) > 0 {
            let now = stamp(&ctx).await;
            let before = std::mem::replace(&mut *ctx.stamp.lock(), now.clone());
            p.everything |= has_unreported(&ctx, &p, before, now);
        }
        tokio::select! {
            _ = flush(&eng, &ctx, p) => {}
            _ = stop.cancelled() => return,
        }
    }
}

async fn flush(eng: &Arc<Engine>, ctx: &Ctx, mut p: Pending) {
    if p.rescan || !looks_like_root(&ctx.root) {
        for pr in eng.projects_of_root(&ctx.root) {
            request_rescan(eng, &pr.id);
        }
    }
    if p.everything {
        ctx.ignored.write().clear();
        return eng.notify_repo_changed(&ctx.root, &ALL_KINDS, None);
    }
    use RepoChangeKind::*;
    // 目录里有了被跟踪的文件后就不再算忽略，因此暂存区变化也要重新求证。
    if p.rules || p.kinds.contains(&Index) || p.kinds.contains(&Config) {
        ctx.ignored.write().clear();
    }
    if !p.refs.is_empty() || p.all_refs {
        p.kinds.insert(Refs);
        if p.all_refs || p.refs.contains(&head_ref(ctx)) {
            p.kinds.insert(Head);
        }
    }
    let mut whole = p.rules || p.worktree;
    let mut paths = vec![];
    if !whole && !p.paths.is_empty() {
        paths = drop_ignored(eng, ctx, p.paths).await;
        whole = paths.len() > MAX_PATHS;
    }
    if whole || !paths.is_empty() {
        p.kinds.insert(Worktree);
    }
    if p.kinds.is_empty() {
        return;
    }
    // 除引用、贮藏外的 git 内部变化都会影响状态计算，整仓库标脏。
    let whole = whole || p.kinds.iter().any(|k| matches!(k, Index | Head | State | Config));
    let kinds: Vec<RepoChangeKind> = ALL_KINDS.into_iter().filter(|k| p.kinds.contains(k)).collect();
    paths.sort();
    eng.notify_repo_changed(&ctx.root, &kinds, (!whole).then_some(paths));
}

/// 去掉被忽略的路径。由 git 判断，因此“已跟踪但匹配忽略规则”的文件会保留。
async fn drop_ignored(eng: &Arc<Engine>, ctx: &Ctx, paths: HashSet<String>) -> Vec<String> {
    let dirs: HashSet<String> = paths.iter().flat_map(|p| classify::parents(p)).map(str::to_string).collect();
    let mut input = vec![];
    for p in dirs.iter().chain(paths.iter().filter(|p| !dirs.contains(*p))) {
        input.extend_from_slice(p.as_bytes());
        input.push(0);
    }
    let out = GitCmd::new(eng, &ctx.root, "check-ignore").args(["-z", "--stdin"]).stdin(input).silent().run().await;
    // 出错（例如路径落在未登记的子模块里）时宁可多刷新一次。
    let Ok(out) = out else { return paths.into_iter().collect() };
    let hit: HashSet<String> = base::split_z(&out.stdout).into_iter().collect();
    if hit.is_empty() {
        return paths.into_iter().collect();
    }
    ctx.ignored.write().extend(hit.iter().filter(|h| dirs.contains(*h) || ctx.root.join(h).is_dir()).cloned());
    paths.into_iter().filter(|p| !hit.contains(p) && !classify::parents(p).any(|d| hit.contains(d))).collect()
}

/// 使监听器与当前打开的项目一致：启动缺少的，停掉不再需要的。
pub async fn sync(eng: &Arc<Engine>) {
    let w = eng.state.get::<Watches>();
    let _g = w.sync.lock().await;
    let projects = super::opened(eng);
    let wanted: HashSet<PathBuf> = projects.iter().flat_map(|p| p.roots.read().clone()).collect();
    // 析构会停止系统监听，可能阻塞，不在锁内进行。
    let gone: Vec<Watch> = {
        let mut m = w.roots.lock();
        let keys: Vec<PathBuf> = m.keys().filter(|k| !wanted.contains(*k)).cloned().collect();
        keys.iter().filter_map(|k| m.remove(k)).collect()
    };
    drop(gone);
    let missing: Vec<PathBuf> = {
        let m = w.roots.lock();
        wanted.iter().filter(|r| !m.contains_key(*r)).cloned().collect()
    };
    for root in missing {
        if let Ok(watch) = start(eng, &root).await {
            w.roots.lock().insert(root.clone(), watch);
            // 监听开始之前的变化无从得知，让各模块丢弃旧缓存。
            let _ = eng.repo_changes.send(RepoChanged { root, kinds: ALL_KINDS.to_vec(), paths: None });
        }
    }
    for (root, watch) in w.roots.lock().iter() {
        *watch.ctx.nested.write() = wanted.iter().filter(|r| *r != root && r.starts_with(root)).cloned().collect();
    }
    sync_containers(eng, &w, &projects).await;
}

fn context(eng: &Arc<Engine>, root: &Path) -> Result<Arc<Ctx>> {
    Ok(Arc::new(Ctx {
        eng: Arc::downgrade(eng),
        root: root.to_path_buf(),
        git: real_path(&base::git_dir(root)?),
        common: real_path(&base::common_dir(root)?),
        nested: Default::default(),
        ignored: Default::default(),
        pending: Default::default(),
        wake: Notify::new(),
        stamp: Default::default(),
    }))
}

async fn start(eng: &Arc<Engine>, root: &Path) -> Result<Watch> {
    let ctx = context(eng, root)?;
    let opts = eng.state.get::<WatchOptions>();
    let watcher = if opts.force_poll.load(Ordering::Relaxed) {
        None
    } else {
        let c = ctx.clone();
        // 大目录上登记监听可能较慢（inotify 需逐目录注册）。
        tokio::task::spawn_blocking(move || system_watcher(c)).await.map_err(|e| RpcError::internal(e.to_string()))?.ok()
    };
    let stop = CancellationToken::new();
    let live = watcher.is_some();
    if live {
        spawn_loops(eng, &ctx, &stop).await;
    } else {
        let every = Duration::from_millis(opts.poll_ms.load(Ordering::Relaxed));
        tokio::spawn(poll::run(ctx.eng.clone(), ctx.clone(), every, stop.clone()));
    }
    Ok(Watch { stop, live, ctx, _watcher: watcher })
}

async fn spawn_loops(eng: &Arc<Engine>, ctx: &Arc<Ctx>, stop: &CancellationToken) {
    tokio::spawn(flush_loop(ctx.clone(), stop.clone()));
    let every = eng.state.get::<WatchOptions>().verify_ms.load(Ordering::Relaxed);
    if every > 0 {
        *ctx.stamp.lock() = stamp(ctx).await;
        tokio::spawn(verify_loop(ctx.clone(), Duration::from_millis(every), stop.clone()));
    }
}

fn system_watcher(ctx: Arc<Ctx>) -> notify::Result<RecommendedWatcher> {
    let c = ctx.clone();
    let mut w = notify::recommended_watcher(move |ev| c.on_event(ev))?;
    w.watch(&ctx.root, RecursiveMode::Recursive)?;
    // 工作树与子模块的 git 目录在仓库根之外；避免重复监听已被覆盖的目录。
    let mut covered = vec![ctx.root.clone()];
    for d in [&ctx.common, &ctx.git] {
        if !covered.iter().any(|c| d.starts_with(c)) {
            w.watch(d, RecursiveMode::Recursive)?;
            covered.push(d.clone());
        }
    }
    Ok(w)
}

/// 项目目录自身不属于任何仓库时（多仓库容器），监听其直接子项以发现新增或删除的仓库。
async fn sync_containers(eng: &Arc<Engine>, w: &Arc<Watches>, projects: &[Arc<crate::engine::Project>]) {
    let wanted: HashMap<String, PathBuf> =
        projects.iter().filter(|p| !p.roots.read().iter().any(|r| p.path.starts_with(r))).map(|p| (p.id.clone(), p.path.clone())).collect();
    w.containers.lock().retain(|id, _| wanted.contains_key(id));
    for (id, path) in wanted {
        if w.containers.lock().contains_key(&id) || eng.state.get::<WatchOptions>().force_poll.load(Ordering::Relaxed) {
            continue;
        }
        let (weak, pid, dir, rt) = (Arc::downgrade(eng), id.clone(), path.clone(), tokio::runtime::Handle::current());
        let made = notify::recommended_watcher(move |ev: notify::Result<Event>| {
            let Some(eng) = weak.upgrade() else { return };
            let relevant = match &ev {
                Ok(e) if matches!(e.kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))) => {
                    let roots = eng.project(&pid).map(|p| p.roots.read().clone()).unwrap_or_default();
                    e.paths.iter().any(|p| p.parent() == Some(&dir) && (p.is_dir() || roots.iter().any(|r| r.starts_with(p))))
                }
                Ok(_) => false,
                Err(_) => true,
            };
            if relevant {
                let _rt = rt.enter();
                request_rescan(&eng, &pid);
            }
        })
        .and_then(|mut x| x.watch(&path, RecursiveMode::NonRecursive).map(|_| x));
        if let Ok(x) = made {
            w.containers.lock().insert(id, x);
        }
    }
}

/// 去抖 1 秒后重新发现仓库根；短时间内的多次请求合并为一次。
pub(super) fn request_rescan(eng: &Arc<Engine>, project: &str) {
    let w = eng.state.get::<Watches>();
    if !w.rescans.lock().insert(project.to_string()) {
        return;
    }
    let (weak, id) = (Arc::downgrade(eng), project.to_string());
    tokio::spawn(async move {
        tokio::time::sleep(RESCAN_DELAY).await;
        let Some(eng) = weak.upgrade() else { return };
        eng.state.get::<Watches>().rescans.lock().remove(&id);
        // 项目可能已关闭；自动扫描失败不打扰用户。
        let _ = super::rescan(&eng, &id).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineOptions;

    /// 不接系统监听，等同于 Windows 上事件全部丢失。
    #[tokio::test(flavor = "multi_thread")]
    async fn lost_events_are_recovered() {
        let d = tempfile::tempdir().unwrap();
        let root = real_path(d.path()).join("r");
        let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap().status.success());
        std::fs::create_dir_all(&root).unwrap();
        git(&["init", "-q"]);
        git(&["-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "x", "--allow-empty", "--no-gpg-sign"]);
        let eng = Engine::new(EngineOptions { data_dir: d.path().join("data"), helper_exe: "x".into(), sink: Arc::new(|_| {}) }).await.unwrap();
        eng.state.get::<WatchOptions>().verify_ms.store(50, Ordering::Relaxed);
        let mut rx = eng.repo_changes.subscribe();
        let ctx = context(&eng, &root).unwrap();
        let stop = CancellationToken::new();
        spawn_loops(&eng, &ctx, &stop).await;
        for args in [vec!["branch", "feature/a"], vec!["pack-refs", "--all"], vec!["checkout", "-q", "feature/a"]] {
            git(&args);
            let c = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("lost change is noticed").unwrap();
            assert_eq!(c.kinds, ALL_KINDS.to_vec(), "{args:?}");
            // 一次 git 命令可能分两次被看到，排空后再继续。
            while tokio::time::timeout(Duration::from_millis(1000), rx.recv()).await.is_ok() {}
        }
        stop.cancel();
        // 只收到一部分事件时，在这一批里就能发现遗漏。
        let before = stamp(&ctx).await;
        git(&["branch", "feature/b"]);
        let now = stamp(&ctx).await;
        let mut p = Pending { kinds: [RepoChangeKind::Index].into(), ..Default::default() };
        assert!(has_unreported(&ctx, &p, before.clone(), now.clone()));
        p.refs.insert("refs/heads/feature/b".into());
        assert!(!has_unreported(&ctx, &p, before, now));
    }
}
