//! changelist 数据、状态缓存与刷新。
//!
//! 约定：`op` 锁串行化所有对归属数据的修改；持有 `op` 时不得再去等待仓库写锁。
use super::status::{self, Change, Opts};
use crate::modules::conflict::ConflictFile;
use super::tracker::{Block, Tracker};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::content::{self, Object, TextPair};
use crate::types::{FileChange, FileId, FileStatus, RepoChangeKind};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::broadcast;

/// 未版本 / 忽略文件列表的长度上限；总数另行给出。
pub const LIST_LIMIT: usize = 10_000;
/// 为整文件归属建立行跟踪的数量上限，避免一次刷新读取过多文件。
const TRACK_LIMIT: usize = 200;
const DEBOUNCE: Duration = Duration::from_millis(300);
pub const DEFAULT_NAME: &str = "Changes";

pub fn is_default_name(n: &str) -> bool {
    matches!(n, "Changes" | "Default Changelist" | "Default")
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalChange {
    pub root: PathBuf,
    #[serde(flatten)]
    pub change: FileChange,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Changelist {
    pub id: String,
    pub name: String,
    pub comment: String,
    pub active: bool,
    pub changes: Vec<LocalChange>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u64,
    pub changelists: Vec<Changelist>,
    pub unversioned: Vec<FileId>,
    pub unversioned_total: usize,
    pub ignored: Vec<FileId>,
    pub conflicts: Vec<ConflictFile>,
    /// 合并等操作进行中、冲突已解决的文件。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved: Vec<FileId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ListRec {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub active: bool,
}

pub type Key = (PathBuf, String);

#[derive(Serialize, Deserialize, Default, PartialEq, Clone)]
struct Persisted {
    lists: Vec<ListRec>,
    /// 根 → 路径 → 列表 id；活动列表中的文件不写，缺省即活动。
    files: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Serialize, Deserialize)]
struct PersistedTracker {
    root: PathBuf,
    path: String,
    tracker: Tracker,
}

#[derive(Default, Clone)]
struct RootStatus {
    changes: Vec<Change>,
    untracked: Vec<String>,
    untracked_total: usize,
    ignored: Vec<String>,
    with_ignored: bool,
    conflicts: Vec<ConflictFile>,
    resolved: Vec<String>,
}

#[derive(Default)]
struct Data {
    loaded: bool,
    lists: Vec<ListRec>,
    files: HashMap<Key, String>,
    trackers: HashMap<Key, Tracker>,
    /// 调用方预先指定、尚未在 status 中出现的归属，下一次刷新时生效。
    pending: HashMap<Key, String>,
    roots: HashMap<PathBuf, RootStatus>,
    dirty: HashSet<PathBuf>,
    last: Snapshot,
    saved: Persisted,
    /// 已落盘的跟踪文件名 → 内容摘要，避免重复写盘。
    saved_trackers: HashMap<String, String>,
}

#[derive(Default)]
pub struct Store {
    data: Mutex<Data>,
    op: tokio::sync::Mutex<()>,
    rx: Mutex<Option<broadcast::Receiver<crate::types::RepoChanged>>>,
}

fn relevant(kinds: &[RepoChangeKind]) -> bool {
    kinds.iter().any(|k| !matches!(k, RepoChangeKind::Refs | RepoChangeKind::Stash))
}

impl Data {
    fn active(&self) -> String {
        self.lists.iter().find(|l| l.active).map(|l| l.id.clone()).unwrap_or_default()
    }
    fn has(&self, id: &str) -> bool {
        self.lists.iter().any(|l| l.id == id)
    }
    fn list(&mut self, id: &str) -> Result<&mut ListRec> {
        self.lists.iter_mut().find(|l| l.id == id).ok_or_else(|| RpcError::not_found(format!("Unknown changelist {id}")))
    }
    fn changes_in(&self, id: &str) -> usize {
        let whole = self.files.iter().filter(|(k, l)| l.as_str() == id && !self.trackers.contains_key(*k)).count();
        whole + self.trackers.values().filter(|t| t.blocks.iter().any(|b| b.list == id)).count()
    }
    /// 整个文件归入 `to`；`from` 存在时只移动属于该列表的块。
    fn assign(&mut self, k: &Key, to: &str, from: Option<&str>) {
        if let Some(t) = self.trackers.get_mut(k) {
            for b in t.blocks.iter_mut().filter(|b| from.map(|f| b.list == f).unwrap_or(true)) {
                b.list = to.to_string();
            }
            if t.lists().len() > 1 {
                return;
            }
        } else if from.is_some() && self.files.get(k).map(|s| s.as_str()) != from {
            return;
        }
        self.files.insert(k.clone(), to.to_string());
    }
}

fn tracker_file(k: &Key) -> String {
    format!("{}.json", crate::util::sha1_hex(format!("{}\n{}", k.0.display(), k.1).as_bytes()))
}

/// 只有文件不存在才算“还没有数据”；其他读取失败若当作空数据，随后的保存会抹掉用户的列表。
fn read_opt<T>(path: &Path, r: std::io::Result<T>) -> Result<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(RpcError::new("changelistsUnreadable", format!("Cannot read {}: {e}", path.display())).with(json!({ "path": path }))),
    }
}

/// 全部读取成功后才改动 `d`。
fn load(p: &Project, d: &mut Data) -> Result<()> {
    let path = p.data_dir.join("changelists.json");
    let mut saved = Persisted::default();
    if let Some(b) = read_opt(&path, std::fs::read(&path))? {
        match serde_json::from_slice::<Persisted>(&b) {
            Ok(v) => saved = v,
            // 内容损坏：留下副本后重建；副本写不出来就不能继续覆盖。
            // 重建的列表 id 不同，按块归属会随之失效并被清掉，要一起留下才能找回。
            Err(_) => {
                let dir = p.data_dir.join("partial");
                for e in read_opt(&dir, std::fs::read_dir(&dir))?.into_iter().flatten() {
                    let e = e?;
                    if let Some(b) = read_opt(&e.path(), std::fs::read(e.path()))? {
                        crate::util::write_atomic(&p.data_dir.join("partial.bak").join(e.file_name()), &b)?;
                    }
                }
                std::fs::copy(&path, path.with_extension("json.bak"))?;
            }
        }
    }
    let (mut trackers, mut saved_trackers) = (HashMap::new(), HashMap::new());
    let dir = p.data_dir.join("partial");
    if let Some(rd) = read_opt(&dir, std::fs::read_dir(&dir))? {
        for e in rd {
            let Some(e) = read_opt(&dir, e)? else { continue };
            let Some(b) = read_opt(&e.path(), std::fs::read(e.path()))? else { continue };
            match serde_json::from_slice::<PersistedTracker>(&b) {
                Ok(t) => drop(trackers.insert((t.root, t.path), t.tracker)),
                // 之后保存时会清掉这个文件，先留下副本。不能放在同一目录，那里的文件都会被当作归属数据读取。
                Err(_) => crate::util::write_atomic(&p.data_dir.join("partial.bak").join(e.file_name()), &b)?,
            }
            saved_trackers.insert(e.file_name().to_string_lossy().into_owned(), String::new());
        }
    }
    d.lists = saved.lists.clone();
    for (r, m) in &saved.files {
        for (f, l) in m {
            d.files.insert((PathBuf::from(r), f.clone()), l.clone());
        }
    }
    normalize_lists(&mut d.lists);
    (d.saved, d.trackers, d.saved_trackers, d.loaded) = (saved, trackers, saved_trackers, true);
    Ok(())
}

/// 首次使用时读入归属数据。Windows 上杀毒或备份软件会短暂独占文件，稍候重试。
async fn ensure_loaded(p: &Project, s: &Store) -> Result<()> {
    let mut left = 4;
    loop {
        let r = {
            let mut d = s.data.lock();
            if d.loaded { Ok(()) } else { load(p, &mut d) }
        };
        left -= 1;
        if r.is_ok() || left == 0 {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn normalize_lists(lists: &mut Vec<ListRec>) {
    if lists.is_empty() {
        lists.push(ListRec { id: crate::util::random_id(), name: DEFAULT_NAME.into(), comment: String::new(), active: true });
    }
    let keep = lists.iter().position(|l| l.active).unwrap_or(0);
    for (i, l) in lists.iter_mut().enumerate() {
        l.active = i == keep;
    }
}

fn save(p: &Project, d: &mut Data) -> Result<()> {
    let active = d.active();
    let mut next = Persisted { lists: d.lists.clone(), ..Default::default() };
    for ((r, f), l) in d.files.iter().filter(|(_, l)| **l != active) {
        next.files.entry(r.to_string_lossy().into_owned()).or_default().insert(f.clone(), l.clone());
    }
    let dir = p.data_dir.join("partial");
    let mut names = HashMap::new();
    for (k, t) in &d.trackers {
        let n = tracker_file(k);
        let json = serde_json::to_vec(&PersistedTracker { root: k.0.clone(), path: k.1.clone(), tracker: t.clone() })?;
        let digest = crate::util::sha1_hex(&json);
        if d.saved_trackers.get(&n) != Some(&digest) {
            crate::util::write_atomic(&dir.join(&n), &json)?;
        }
        names.insert(n, digest);
    }
    for old in d.saved_trackers.keys().filter(|n| !names.contains_key(*n)) {
        let _ = std::fs::remove_file(dir.join(old));
    }
    d.saved_trackers = names;
    if next != d.saved {
        crate::util::write_atomic(&p.data_dir.join("changelists.json"), &serde_json::to_vec_pretty(&next)?)?;
        d.saved = next;
    }
    Ok(())
}

pub fn store(eng: &Arc<Engine>, p: &Arc<Project>) -> Arc<Store> {
    let s = p.state.get::<Store>();
    let mut rx = s.rx.lock();
    if rx.is_none() {
        *rx = Some(eng.repo_changes.subscribe());
        tokio::spawn(watch(Arc::downgrade(eng), Arc::downgrade(p), eng.repo_changes.subscribe()));
    }
    drop(rx);
    s
}

/// 仓库变化后去抖刷新，内容有变才通知前端。
async fn watch(eng: Weak<Engine>, p: Weak<Project>, mut rx: broadcast::Receiver<crate::types::RepoChanged>) {
    loop {
        match rx.recv().await {
            Ok(m) => {
                let Some(p) = p.upgrade() else { return };
                if !relevant(&m.kinds) || !p.roots.read().contains(&m.root) {
                    continue;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {}
            Err(broadcast::error::RecvError::Closed) => return,
        }
        tokio::time::sleep(DEBOUNCE).await;
        while rx.try_recv().is_ok() {}
        let (Some(eng), Some(p)) = (eng.upgrade(), p.upgrade()) else { return };
        if eng.project(&p.id).map(|cur| !Arc::ptr_eq(&cur, &p)).unwrap_or(true) {
            return;
        }
        // 写操作进行中时推迟，避免把中间态展示出来或丢掉归属。
        while p.roots.read().iter().any(|r| eng.is_write_locked(r)) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let _ = refresh(&eng, &p, false, false).await;
    }
}

/// 把尚未处理的仓库变化事件转成脏标记，保证写操作之后立即查询能得到新结果。
fn drain(s: &Store, d: &mut Data) {
    let mut rx = s.rx.lock();
    let Some(rx) = rx.as_mut() else { return };
    loop {
        match rx.try_recv() {
            Ok(m) if relevant(&m.kinds) => {
                d.dirty.insert(m.root);
            }
            Ok(_) => {}
            Err(broadcast::error::TryRecvError::Lagged(_)) => d.roots.clear(),
            Err(_) => return,
        }
    }
}

/// 刷新并返回快照。`force` 重查全部仓库；`in_write` 表示调用者持有写锁，此时不使用旧缓存。
pub async fn refresh(eng: &Arc<Engine>, p: &Arc<Project>, force: bool, in_write: bool) -> Result<Snapshot> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    refresh_locked(eng, p, &s, force, in_write).await
}

/// 持有写锁时强制重读一个仓库，确保后续计算基于磁盘上的最新状态。
pub async fn refresh_root(eng: &Arc<Engine>, p: &Arc<Project>, root: &Path) -> Result<()> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    s.data.lock().dirty.insert(root.to_path_buf());
    refresh_locked(eng, p, &s, false, true).await.map(|_| ())
}

async fn refresh_locked(eng: &Arc<Engine>, p: &Arc<Project>, s: &Store, force: bool, in_write: bool) -> Result<Snapshot> {
    let show_ignored = eng.settings.get().changes.show_ignored;
    let roots = p.roots.read().clone();
    ensure_loaded(p, s).await?;
    let todo: Vec<PathBuf> = {
        let mut d = s.data.lock();
        drain(s, &mut d);
        d.roots.retain(|r, _| roots.contains(r));
        let mut v = vec![];
        for r in &roots {
            let cached = d.roots.get(r);
            let stale = force || d.dirty.contains(r) || cached.map(|c| c.with_ignored != show_ignored).unwrap_or(true);
            if stale && (in_write || cached.is_none() || !eng.is_write_locked(r)) {
                d.dirty.remove(r);
                v.push(r.clone());
            }
        }
        v
    };
    for r in &todo {
        match query(eng, &roots, r, show_ignored).await {
            Ok(st) => {
                s.data.lock().roots.insert(r.clone(), st);
            }
            Err(e) => {
                let mut d = s.data.lock();
                d.dirty.extend(todo.iter().cloned());
                return Err(e);
            }
        }
    }
    reconcile(eng, s, &todo).await;
    publish(eng, p, s)
}

async fn query(eng: &Arc<Engine>, roots: &[PathBuf], root: &Path, ignored: bool) -> Result<RootStatus> {
    let st = status::read(eng, root, Opts { untracked: true, ignored, renames: true }).await?;
    let changes = status::local_changes(eng, root, &st).await?;
    let conflicts = if st.entries.iter().any(|e| e.unmerged) {
        crate::modules::conflict::list_root(eng, root, None).await?
    } else {
        vec![]
    };
    let resolved = resolved_files(eng, root, &conflicts).await?;
    // 嵌套仓库作为独立根展示，不在外层仓库里再列为未版本目录。
    let nested = |f: &String| f.ends_with('/') && crate::util::join_repo_path(root, f).map(|a| roots.contains(&a)).unwrap_or(false);
    let mut untracked: Vec<String> = st.untracked.into_iter().filter(|f| !nested(f)).collect();
    let mut ign: Vec<String> = st.ignored.into_iter().filter(|f| !nested(f)).collect();
    let untracked_total = untracked.len();
    untracked.truncate(LIST_LIMIT);
    ign.truncate(LIST_LIMIT);
    Ok(RootStatus { changes, untracked, untracked_total, ignored: ign, with_ignored: ignored, conflicts, resolved })
}

/// 索引的 resolve-undo 记录。操作结束后记录可能残留，因此只在操作进行中读取。
async fn resolved_files(eng: &Arc<Engine>, root: &Path, conflicts: &[ConflictFile]) -> Result<Vec<String>> {
    use crate::types::RepoState::*;
    if !matches!(crate::base::repo_state(eng, root).await?, Merging | Rebasing | CherryPicking | Reverting | Applying) {
        return Ok(vec![]);
    }
    let o = GitCmd::new(eng, root, "ls-files").args(["--resolve-undo", "-z"]).silent().run_ok().await?;
    let mut v: Vec<String> = crate::base::split_z(&o.stdout).into_iter().filter_map(|l| l.split_once('\t').map(|(_, p)| p.to_string())).collect();
    v.dedup();
    v.retain(|p| !conflicts.iter().any(|c| c.path == *p));
    Ok(v)
}

/// 读取改动文件的基准与工作区文本；二进制或过大时返回 None。
/// 读取失败必须作为错误上报：当成“不可按块处理”会让部分提交变成整文件提交。
pub async fn text_pair(eng: &Arc<Engine>, root: &Path, c: &Change) -> Result<Option<TextPair>> {
    let abs = crate::util::join_repo_path(root, &c.change.path)?;
    if std::fs::metadata(&abs).map(|m| m.len() > content::MAX_TEXT).unwrap_or(false) {
        return Ok(None);
    }
    let work = if c.change.status == FileStatus::Deleted { vec![] } else { std::fs::read(&abs)? };
    let base = if c.oid_head.is_empty() || c.oid_head.bytes().all(|b| b == b'0') {
        vec![]
    } else {
        let src = c.change.old_path.as_deref().unwrap_or(&c.change.path);
        content::object_bytes(eng, root, src, &Object { mode: "100644".into(), oid: c.oid_head.clone() }).await?
    };
    Ok(TextPair::new(base, work))
}

/// 根据最新状态更新文件与行块的归属。
async fn reconcile(eng: &Arc<Engine>, s: &Store, roots: &[PathBuf]) {
    let cfg = eng.settings.get();
    // 关闭 changelist（或启用暂存区模式）期间冻结数据，切回后原样恢复。
    if !cfg.changes.changelists_enabled || cfg.git.staging_area_enabled {
        return;
    }
    let mut jobs: Vec<(Key, Change, Option<Tracker>, String)> = vec![];
    let active;
    {
        let mut d = s.data.lock();
        active = d.active();
        for r in roots {
            let Some(st) = d.roots.get(r).cloned() else { continue };
            let mut files: HashMap<Key, String> = HashMap::new();
            let mut trackers: HashMap<Key, Tracker> = HashMap::new();
            for c in &st.changes {
                let k: Key = (r.clone(), c.change.path.clone());
                let old: Option<Key> = c.change.old_path.clone().map(|o| (r.clone(), o));
                let forced = d.pending.remove(&k).filter(|l| d.has(l));
                let known = d.files.get(&k).or_else(|| old.as_ref().and_then(|o| d.files.get(o))).filter(|l| d.has(l)).cloned();
                let list = forced.clone().or(known).unwrap_or_else(|| active.clone());
                files.insert(k.clone(), list.clone());
                if !cfg.changes.partial_changelists_enabled || !c.trackable() {
                    continue;
                }
                let t = if forced.is_some() { None } else { d.trackers.remove(&k).or_else(|| old.as_ref().and_then(|o| d.trackers.remove(o))) };
                if t.is_some() || (list != active && jobs.len() < TRACK_LIMIT) {
                    if let Some(t) = &t {
                        // 读取内容期间先保留旧跟踪，读取失败时也不至于丢失归属。
                        trackers.insert(k.clone(), t.clone());
                    }
                    jobs.push((k, c.clone(), t, list));
                }
            }
            // 冲突文件解决后会重新成为普通改动，期间保留其归属。
            for c in &st.conflicts {
                let k: Key = (r.clone(), c.path.clone());
                if let Some(l) = d.files.get(&k).cloned() {
                    files.insert(k.clone(), l);
                }
            }
            d.pending.retain(|k, _| k.0 != *r);
            d.files.retain(|k, _| k.0 != *r);
            d.trackers.retain(|k, _| k.0 != *r);
            d.files.extend(files);
            d.trackers.extend(trackers);
        }
    }
    // 每个文件要起一个 git 进程，小批并发以缩短大列表的刷新时间。
    let mut done: Vec<(Key, String, Option<Tracker>)> = vec![];
    for chunk in jobs.chunks(8) {
        let mut set = tokio::task::JoinSet::new();
        for (k, c, t, list) in chunk.iter().cloned() {
            let (eng, active) = (eng.clone(), active.clone());
            set.spawn(async move {
                let t = track(&eng, &k, &c, t, &list, &active).await;
                (k, list, t)
            });
        }
        while let Some(r) = set.join_next().await {
            done.extend(r.ok());
        }
    }
    let mut d = s.data.lock();
    for (k, list, t) in done {
        d.trackers.remove(&k);
        let Some(mut t) = t else { continue };
        for b in t.blocks.iter_mut() {
            if !d.has(&b.list) {
                b.list = active.clone();
            }
        }
        store_tracker(&mut d, k, t, list, &active);
    }
}

/// 全部块都在活动列表中时无需跟踪：之后的新块同样归活动列表。
fn store_tracker(d: &mut Data, k: Key, t: Tracker, list: String, active: &str) {
    let lists = t.lists();
    match lists.as_slice() {
        [] => {
            d.files.insert(k, list);
        }
        [one] if one == active => {
            d.trackers.remove(&k);
            d.files.insert(k, one.clone());
        }
        _ => {
            let main = if lists.iter().any(|l| l == active) { active.to_string() } else { lists[0].clone() };
            d.files.insert(k.clone(), main);
            d.trackers.insert(k, t);
        }
    }
}

async fn track(eng: &Arc<Engine>, k: &Key, c: &Change, old: Option<Tracker>, list: &str, active: &str) -> Option<Tracker> {
    let p = match text_pair(eng, &k.0, c).await {
        Ok(p) => p?,
        // 文件被占用等暂时性失败：保留旧跟踪，下次刷新再映射。
        Err(_) => return old,
    };
    Some(match old {
        Some(mut t) => {
            t.update(&c.oid_head, p.base.text, p.work.text, active);
            t
        }
        None => Tracker::new(c.oid_head.clone(), p.base.text, p.work.text, list),
    })
}

fn build(eng: &Arc<Engine>, p: &Arc<Project>, d: &Data) -> Snapshot {
    let cfg = eng.settings.get();
    let enabled = cfg.changes.changelists_enabled && !cfg.git.staging_area_enabled;
    let mut lists: Vec<Changelist> = if enabled {
        d.lists.iter().map(|l| Changelist { id: l.id.clone(), name: l.name.clone(), comment: l.comment.clone(), active: l.active, changes: vec![] }).collect()
    } else {
        vec![Changelist { id: d.active(), name: DEFAULT_NAME.into(), comment: String::new(), active: true, changes: vec![] }]
    };
    let active = d.active();
    let mut out = Snapshot { version: d.last.version, ..Default::default() };
    for r in p.roots.read().iter() {
        let Some(st) = d.roots.get(r) else { continue };
        let ids = |v: &Vec<String>| v.iter().map(|f| FileId { root: r.clone(), path: f.clone() }).collect::<Vec<_>>();
        out.unversioned.extend(ids(&st.untracked));
        out.unversioned_total += st.untracked_total;
        out.ignored.extend(ids(&st.ignored));
        out.conflicts.extend(st.conflicts.clone());
        out.resolved.extend(ids(&st.resolved));
        for c in &st.changes {
            let k = (r.clone(), c.change.path.clone());
            let own = if enabled {
                match d.trackers.get(&k).map(|t| t.lists()).filter(|l| !l.is_empty()) {
                    Some(l) => l,
                    None => vec![d.files.get(&k).cloned().unwrap_or_else(|| active.clone())],
                }
            } else {
                vec![active.clone()]
            };
            for l in lists.iter_mut().filter(|l| own.contains(&l.id)) {
                l.changes.push(LocalChange { root: r.clone(), change: c.change.clone(), partial: own.len() > 1 });
            }
        }
    }
    out.changelists = lists;
    out
}

fn publish(eng: &Arc<Engine>, p: &Arc<Project>, s: &Store) -> Result<Snapshot> {
    let mut d = s.data.lock();
    let before = std::mem::take(&mut d.last);
    let first = before.version == 0;
    d.last = before.clone();
    let mut snap = build(eng, p, &d);
    let changed = snap != before || first;
    if changed {
        snap.version = before.version + 1;
        d.last = snap.clone();
    }
    save(p, &mut d)?;
    drop(d);
    if changed && !first {
        eng.emit("changes.updated", json!({"project": p.id, "version": snap.version}));
    }
    Ok(snap)
}

/// 在 `op` 锁内修改归属数据，随后落盘并广播。
async fn mutate<T>(eng: &Arc<Engine>, p: &Arc<Project>, f: impl FnOnce(&mut Data) -> Result<T>) -> Result<T> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    refresh_locked(eng, p, &s, false, false).await?;
    let v = f(&mut s.data.lock())?;
    // 非活动列表里的文件需要建立跟踪，用当前状态重新整理一次。
    let roots = p.roots.read().clone();
    reconcile(eng, &s, &roots).await;
    publish(eng, p, &s)?;
    Ok(v)
}

fn check_name(d: &Data, name: &str, except: Option<&str>) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(RpcError::new("emptyName", "Changelist name is empty"));
    }
    if d.lists.iter().any(|l| l.name == name && Some(l.id.as_str()) != except) {
        return Err(RpcError::new("duplicateName", format!("A changelist named '{name}' already exists")).with(json!({ "name": name })));
    }
    Ok(name.to_string())
}

pub async fn create_list(eng: &Arc<Engine>, p: &Arc<Project>, name: &str, comment: &str, active: bool) -> Result<String> {
    mutate(eng, p, |d| {
        let name = check_name(d, name, None)?;
        let id = crate::util::random_id();
        d.lists.push(ListRec { id: id.clone(), name, comment: comment.into(), active: false });
        if active {
            activate(d, &id);
        }
        Ok(id)
    })
    .await
}

pub async fn edit_list(eng: &Arc<Engine>, p: &Arc<Project>, id: &str, name: &str, comment: &str) -> Result<()> {
    mutate(eng, p, |d| {
        let name = check_name(d, name, Some(id))?;
        let l = d.list(id)?;
        l.name = name;
        l.comment = comment.into();
        Ok(())
    })
    .await
}

pub async fn delete_list(eng: &Arc<Engine>, p: &Arc<Project>, id: &str, to: Option<&str>) -> Result<()> {
    mutate(eng, p, |d| {
        if d.list(id)?.active {
            return Err(RpcError::new("activeList", "Set another changelist active before deleting this one"));
        }
        let to = to.map(|s| s.to_string()).unwrap_or_else(|| d.active());
        d.list(&to)?;
        if to == id {
            return Err(RpcError::invalid("Cannot move changes into the deleted changelist"));
        }
        remove(d, id, &to);
        Ok(())
    })
    .await
}

fn remove(d: &mut Data, id: &str, to: &str) {
    for l in d.files.values_mut().chain(d.pending.values_mut()).filter(|l| *l == id) {
        *l = to.to_string();
    }
    for b in d.trackers.values_mut().flat_map(|t| t.blocks.iter_mut()).filter(|b| b.list == id) {
        b.list = to.to_string();
    }
    d.lists.retain(|l| l.id != id);
}

fn activate(d: &mut Data, id: &str) {
    for l in d.lists.iter_mut() {
        l.active = l.id == id;
    }
}

pub async fn set_active(eng: &Arc<Engine>, p: &Arc<Project>, id: &str) -> Result<()> {
    let auto = eng.settings.get().changes.delete_empty_inactive_list == "yes";
    mutate(eng, p, |d| {
        d.list(id)?;
        let old = d.active();
        activate(d, id);
        if auto && old != id {
            let gone = empty_candidates(d, &[old]);
            d.lists.retain(|l| !gone.contains(&l.id));
        }
        Ok(())
    })
    .await
}

/// 已空、不活动、非默认名的列表。
fn empty_candidates(d: &Data, ids: &[String]) -> Vec<String> {
    d.lists.iter().filter(|l| ids.contains(&l.id) && !l.active && !is_default_name(&l.name) && d.changes_in(&l.id) == 0).map(|l| l.id.clone()).collect()
}

pub async fn move_files(eng: &Arc<Engine>, p: &Arc<Project>, files: &[FileId], to: &str, from: Option<&str>) -> Result<()> {
    mutate(eng, p, |d| {
        d.list(to)?;
        for f in files {
            let k = (f.root.clone(), f.path.clone());
            if d.files.contains_key(&k) {
                d.assign(&k, to, from);
            }
        }
        Ok(())
    })
    .await
}

/// 供其他模块在持有写锁时调用：立即读取新状态并归类；尚未成为改动的文件先记下归属。
pub async fn assign_now(eng: &Arc<Engine>, p: &Arc<Project>, files: &[FileId], to: &str) -> Result<()> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    ensure_loaded(p, &s).await?;
    {
        let mut d = s.data.lock();
        d.list(to)?;
        for f in files {
            d.pending.insert((f.root.clone(), f.path.clone()), to.to_string());
            d.dirty.insert(f.root.clone());
        }
    }
    refresh_locked(eng, p, &s, false, true).await?;
    let mut d = s.data.lock();
    for f in files {
        let k = (f.root.clone(), f.path.clone());
        if !d.files.contains_key(&k) {
            d.pending.insert(k, to.to_string());
        }
    }
    Ok(())
}

/// 某文件当前的改动块、内容与状态。没有行跟踪时块由整文件归属推出。
pub struct FileBlocks {
    pub change: Option<Change>,
    pub pair: Option<TextPair>,
    pub blocks: Vec<Block>,
}

pub async fn file_blocks(eng: &Arc<Engine>, p: &Arc<Project>, f: &FileId, in_write: bool) -> Result<FileBlocks> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    refresh_locked(eng, p, &s, false, in_write).await?;
    blocks_locked(eng, &s, f).await
}

async fn blocks_locked(eng: &Arc<Engine>, s: &Store, f: &FileId) -> Result<FileBlocks> {
    let k = (f.root.clone(), f.path.clone());
    let (change, tracker, list, active) = {
        let d = s.data.lock();
        let c = d.roots.get(&f.root).and_then(|r| r.changes.iter().find(|c| c.change.path == f.path)).cloned();
        let active = d.active();
        (c, d.trackers.get(&k).cloned(), d.files.get(&k).cloned().unwrap_or_else(|| active.clone()), active)
    };
    let pair = match &change {
        Some(c) if !c.change.submodule && c.mode_work != status::SYMLINK_MODE => text_pair(eng, &f.root, c).await?,
        Some(_) => None,
        None => {
            let abs = crate::util::join_repo_path(&f.root, &f.path)?;
            // 已跟踪而没有改动的文件两侧相同；未版本文件则整个内容都是新增。
            let tracked = crate::modules::content::index_entry(eng, &f.root, &f.path, 0).await?.is_some();
            std::fs::read(abs).ok().and_then(|b| TextPair::new(if tracked { b.clone() } else { vec![] }, b))
        }
    };
    let blocks = match (&pair, tracker) {
        (Some(p), Some(mut t)) => {
            let oid = change.as_ref().map(|c| c.oid_head.clone()).unwrap_or_default();
            t.update(&oid, p.base.text.clone(), p.work.text.clone(), &active);
            // 磁盘内容可能比缓存的状态新，映射结果要记下来，后续编辑才能接着映射。
            store_tracker(&mut s.data.lock(), k, t.clone(), list, &active);
            t.blocks
        }
        (Some(p), None) => super::tracker::whole(&p.base.text, &p.work.text, &list),
        (None, _) => vec![],
    };
    Ok(FileBlocks { change, pair, blocks })
}

pub async fn move_hunks(eng: &Arc<Engine>, p: &Arc<Project>, f: &FileId, hunks: &[(crate::types::LineRange, crate::types::LineRange)], to: &str) -> Result<()> {
    let cfg = eng.settings.get();
    if !cfg.changes.partial_changelists_enabled || !cfg.changes.changelists_enabled {
        return Err(RpcError::new("partialDisabled", "Partial changelists are disabled"));
    }
    let s = store(eng, p);
    let _op = s.op.lock().await;
    refresh_locked(eng, p, &s, false, false).await?;
    s.data.lock().list(to)?;
    let fb = blocks_locked(eng, &s, f).await?;
    let (Some(c), Some(pair)) = (fb.change.filter(|c| c.trackable()), fb.pair) else {
        return Err(RpcError::new("notPartial", "This file can only be moved as a whole"));
    };
    let mut t = Tracker { base_oid: c.oid_head.clone(), base_text: pair.base.text, work_text: pair.work.text, blocks: fb.blocks };
    if !t.move_ranges(hunks, to) {
        return Err(RpcError::new("staleSelection", "The change no longer exists"));
    }
    {
        let mut d = s.data.lock();
        let active = d.active();
        store_tracker(&mut d, (f.root.clone(), f.path.clone()), t, active.clone(), &active);
    }
    publish(eng, p, &s)?;
    Ok(())
}

/// 部分提交后某文件的新基准与剩余块。
pub struct Committed {
    pub path: String,
    pub base_text: String,
    pub remaining: Vec<Block>,
}

/// 提交成功后调用（仍持有写锁）：先按提交内容精确更新行跟踪，再读取新状态。
pub async fn after_commit(eng: &Arc<Engine>, p: &Arc<Project>, root: &Path, partial: Vec<Committed>) -> Result<()> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    {
        let mut d = s.data.lock();
        let active = d.active();
        for c in partial {
            if let Some(t) = d.trackers.get_mut(&(root.to_path_buf(), c.path.clone())) {
                t.rebase(c.base_text, &c.remaining, &active);
            }
        }
        d.dirty.insert(root.to_path_buf());
    }
    refresh_locked(eng, p, &s, false, true).await.map(|_| ())
}

/// 提交或回滚后处理变空的列表。返回 (按设置自动删除的, 变空但需询问用户的)。
pub async fn sweep(eng: &Arc<Engine>, p: &Arc<Project>, was_in: &[String]) -> Result<(Vec<String>, Vec<String>)> {
    let mode = eng.settings.get().changes.delete_empty_inactive_list;
    let s = store(eng, p);
    let _op = s.op.lock().await;
    refresh_locked(eng, p, &s, false, false).await?;
    let gone = empty_candidates(&s.data.lock(), was_in);
    match mode.as_str() {
        "yes" if !gone.is_empty() => {
            s.data.lock().lists.retain(|l| !gone.contains(&l.id));
            publish(eng, p, &s)?;
            Ok((gone, vec![]))
        }
        "ask" => Ok((vec![], gone)),
        _ => Ok((vec![], vec![])),
    }
}

/// 这些文件涉及的 changelist。先重读状态：文件可能刚被外部修改，监听事件还没到。
pub async fn lists_of(eng: &Arc<Engine>, p: &Arc<Project>, files: &[FileId]) -> Result<Vec<String>> {
    let s = store(eng, p);
    let _op = s.op.lock().await;
    s.data.lock().dirty.extend(files.iter().map(|f| f.root.clone()));
    refresh_locked(eng, p, &s, false, false).await?;
    let d = s.data.lock();
    let mut out: Vec<String> = vec![];
    for f in files {
        let k = (f.root.clone(), f.path.clone());
        let ids = d.trackers.get(&k).map(|t| t.lists()).filter(|l| !l.is_empty()).or_else(|| d.files.get(&k).map(|l| vec![l.clone()])).unwrap_or_default();
        for id in ids {
            if !out.contains(&id) {
                out.push(id);
            }
        }
    }
    Ok(out)
}

pub async fn set_comment(eng: &Arc<Engine>, p: &Arc<Project>, id: &str, comment: &str) -> Result<()> {
    mutate(eng, p, |d| {
        d.list(id)?.comment = comment.to_string();
        Ok(())
    })
    .await
}

/// 已有行跟踪且内容与给定文本一致时返回其块。
pub fn tracked_blocks(p: &Arc<Project>, root: &Path, path: &str, base: &str, work: &str) -> Option<Vec<Block>> {
    let s = p.state.get::<Store>();
    let d = s.data.lock();
    let t = d.trackers.get(&(root.to_path_buf(), path.to_string()))?;
    (t.base_text == base && t.work_text == work).then(|| t.blocks.clone())
}
