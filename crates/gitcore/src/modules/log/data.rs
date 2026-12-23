//! 项目级日志数据：首屏、后台全量加载、增量刷新、多仓库归并。
use super::graph::{BitSet, PermGraph, SortMap};
use super::refs::{java_hash, RefInfo, RefKind, RefsSnapshot};
use super::store::{self, Builder, Store};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::task::{self, TaskCtx};
use once_cell::sync::OnceCell;
use parking_lot::RwLock;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as Atomic};
use std::sync::{Arc, Weak};
use tokio_util::sync::CancellationToken;

/// 首屏读取的提交数与实际显示的提交数。多读一截再排序，避免时钟偏差让边界附近次序错误。
const FIRST_BLOCK: usize = 2000;
const FIRST_SHOWN: usize = 1000;
/// 同时读取的仓库数。
const PARALLEL: usize = 4;

/// 单个仓库的历史。
pub struct RootLog {
    pub root: PathBuf,
    pub refs: RefsSnapshot,
    pub store: Arc<Store>,
    pub complete: bool,
}

/// 所有仓库归并后的不可变快照。提交的全局编号即归并后的行号（nodeId）。
pub struct Pack {
    pub roots: Vec<Arc<RootLog>>,
    /// 全局编号 → (仓库, 仓库内下标)。
    pub order: Vec<(u32, u32)>,
    /// 每个仓库：仓库内下标 → 全局编号。
    pub global: Vec<Vec<u32>>,
    /// 未加载提交 `-2-i` → (仓库, missing 下标)。
    missing: Vec<(u32, u32)>,
    pub graph: Arc<PermGraph>,
    pub branch_nodes: Arc<BitSet>,
    /// 提交上的引用，按标签显示次序。值为 (仓库, refs 下标)。
    pub refs_at: HashMap<u32, Vec<(u32, u32)>>,
    head_colors: HashMap<u32, i32>,
    pub complete: bool,
    in_head: OnceCell<BitSet>,
    bek: OnceCell<Arc<SortMap>>,
}

impl Pack {
    fn build(roots: Vec<Arc<RootLog>>) -> Self {
        let total: usize = roots.iter().map(|r| r.store.len()).sum();
        let mut order = Vec::with_capacity(total);
        let mut global: Vec<Vec<u32>> = roots.iter().map(|r| Vec::with_capacity(r.store.len())).collect();
        while order.len() < total {
            let r = (0..roots.len())
                .filter(|r| global[*r].len() < roots[*r].store.len())
                // 时间相同取靠前的仓库。
                .max_by_key(|r| (roots[*r].store.commit_time[global[*r].len()], std::cmp::Reverse(*r)))
                .unwrap();
            let local = global[r].len() as u32;
            global[r].push(order.len() as u32);
            order.push((r as u32, local));
        }
        let mut missing = vec![];
        let mut missing_ids: Vec<Vec<i32>> = roots.iter().map(|r| vec![0; r.store.missing_len()]).collect();
        let mut off = Vec::with_capacity(total + 1);
        let mut parents = Vec::with_capacity(roots.iter().map(|r| r.store.parents.len()).sum());
        off.push(0);
        for (r, local) in &order {
            for p in roots[*r as usize].store.parents(*local) {
                parents.push(if *p >= 0 {
                    global[*r as usize][*p as usize] as i32
                } else {
                    let slot = &mut missing_ids[*r as usize][(-2 - p) as usize];
                    if *slot == 0 {
                        *slot = -2 - missing.len() as i32;
                        missing.push((*r, (-2 - p) as u32));
                    }
                    *slot
                });
            }
            off.push(parents.len() as u32);
        }

        let mut refs_at: HashMap<u32, Vec<(u32, u32)>> = HashMap::new();
        let mut branch_nodes = BitSet::new(total);
        for (r, log) in roots.iter().enumerate() {
            for (i, info) in log.refs.refs.iter().enumerate() {
                if let Some(l) = log.store.find(&info.hash) {
                    let g = global[r][l as usize];
                    refs_at.entry(g).or_default().push((r as u32, i as u32));
                    if info.is_branch() {
                        branch_nodes.set(g, true);
                    }
                }
            }
        }
        let info = |x: &(u32, u32)| -> &RefInfo { &roots[x.0 as usize].refs.refs[x.1 as usize] };
        let layout = |a: &(u32, u32), b: &(u32, u32)| info(a).layout_cmp(info(b)).then_with(|| roots[a.0 as usize].root.cmp(&roots[b.0 as usize].root));
        let best: HashMap<u32, (u32, u32)> = refs_at.iter().map(|(g, v)| (*g, *v.iter().min_by(|a, b| layout(a, b)).unwrap())).collect();
        let graph = PermGraph::build(off, parents, branch_nodes.iter().collect::<Vec<_>>(), |a, b| match (best.get(a), best.get(b)) {
            (Some(x), Some(y)) => layout(x, y).then(a.cmp(b)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => a.cmp(b),
        });
        let head_colors = best.iter().map(|(g, r)| (*g, java_hash(&info(r).name))).collect();
        for v in refs_at.values_mut() {
            v.sort_by(|a, b| info(a).label_cmp(info(b)));
        }
        Self {
            complete: roots.iter().all(|r| r.complete),
            graph: Arc::new(graph),
            branch_nodes: Arc::new(branch_nodes),
            order,
            global,
            missing,
            refs_at,
            head_colors,
            in_head: OnceCell::new(),
            bek: OnceCell::new(),
            roots,
        }
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }
    pub fn at(&self, id: u32) -> (&RootLog, u32) {
        let (r, l) = self.order[id as usize];
        (&self.roots[r as usize], l)
    }
    pub fn root_index(&self, root: &Path) -> Option<usize> {
        self.roots.iter().position(|r| r.root == root)
    }
    pub fn find(&self, root: usize, hash: &str) -> Option<u32> {
        self.roots[root].store.find(hash).map(|l| self.global[root][l as usize])
    }
    /// nodeId（可为未加载提交的负数）的仓库与哈希。
    pub fn hash_of(&self, id: i32) -> (&Path, String) {
        if id >= 0 {
            let (r, l) = self.at(id as u32);
            (&r.root, r.store.hash(l))
        } else {
            let (r, m) = self.missing[(-2 - id) as usize];
            let r = &self.roots[r as usize];
            (&r.root, r.store.missing_hash(m as usize))
        }
    }
    pub fn labels(&self, id: u32) -> impl Iterator<Item = &RefInfo> {
        self.refs_at.get(&id).into_iter().flatten().map(|(r, i)| &self.roots[*r as usize].refs.refs[*i as usize])
    }
    pub fn head_color(&self, id: u32) -> i32 {
        self.head_colors.get(&id).copied().unwrap_or(0)
    }
    pub fn is_head(&self, id: u32) -> bool {
        self.labels(id).any(|r| r.kind == RefKind::Head)
    }
    /// 是否属于所在仓库当前 HEAD 的历史。
    pub fn in_current_branch(&self, id: u32) -> bool {
        self.in_head
            .get_or_init(|| {
                let heads = self.roots.iter().enumerate().filter_map(|(i, r)| self.find(i, r.refs.head.as_deref()?));
                self.graph.reachable(heads.collect::<Vec<_>>())
            })
            .get(id)
    }
    pub fn bek(&self) -> Arc<SortMap> {
        self.bek
            .get_or_init(|| {
                Arc::new(SortMap::bek(&self.graph, |id| {
                    let (r, l) = self.at(id);
                    r.store.commit_time[l as usize] * 1000
                }))
            })
            .clone()
    }
}

/// 在保留任务上下文（取消、进度）的前提下并发执行，任一失败即返回错误。
pub async fn join_all<T, F>(futs: Vec<F>) -> Result<Vec<T>>
where
    T: Send + 'static,
    F: Future<Output = Result<T>> + Send + 'static,
{
    let n = futs.len();
    let gate = Arc::new(tokio::sync::Semaphore::new(PARALLEL));
    let ctx = task::current();
    let mut set = tokio::task::JoinSet::new();
    for (i, f) in futs.into_iter().enumerate() {
        let gate = gate.clone();
        set.spawn(task::scope(ctx.clone(), async move {
            let _permit = gate.acquire_owned().await;
            f.await.map(|v| (i, v))
        }));
    }
    let mut out: Vec<Option<T>> = (0..n).map(|_| None).collect();
    while let Some(r) = set.join_next().await {
        let (i, v) = r.map_err(|e| RpcError::internal(e.to_string()))??;
        out[i] = Some(v);
    }
    Ok(out.into_iter().flatten().collect())
}

pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| RpcError::internal(e.to_string()))
}

async fn read_log(eng: &Arc<Engine>, root: &Path, args: &[&str], stdin: String) -> Result<Builder> {
    let out = GitCmd::new(eng, root, "log").args(["-z", store::FORMAT, "--encoding=UTF-8"]).args(args.iter().copied()).arg("--stdin").stdin(stdin).silent().run_ok().await?;
    blocking(move || Builder::new().parse(&out.stdout)).await?.ok_or_else(|| RpcError::internal("Unexpected git log output"))
}

fn finish(b: Builder) -> Result<Store> {
    b.finish().ok_or_else(|| RpcError::internal("Duplicate commits in git log output"))
}

/// 供 `--stdin` 使用的版本列表；没有任何起点时不能调用 git log，否则它会默认取 HEAD。
fn rev_lines<'a>(tips: impl IntoIterator<Item = &'a str>) -> String {
    tips.into_iter().flat_map(|t| [t, "\n"]).collect()
}

async fn load_full(eng: Arc<Engine>, root: PathBuf, refs: RefsSnapshot) -> Result<Arc<RootLog>> {
    let tips = rev_lines(refs.tips(true));
    let store = if tips.is_empty() {
        Store::empty()
    } else {
        let b = read_log(&eng, &root, &["--date-order"], tips).await?;
        blocking(move || finish(b)).await??
    };
    Ok(Arc::new(RootLog { root, refs, store: Arc::new(store), complete: true }))
}

async fn load_first(eng: Arc<Engine>, root: PathBuf) -> Result<Arc<RootLog>> {
    let refs = RefsSnapshot::read(&eng, &root).await?;
    let tips = rev_lines(refs.tips(false));
    if tips.is_empty() {
        return load_full(eng, root, refs).await;
    }
    let count = format!("--max-count={FIRST_BLOCK}");
    let b = finish(read_log(&eng, &root, &[&count], tips).await?)?;
    if b.len() < FIRST_BLOCK {
        // 小仓库直接读全量，省去一次“先少后多”的界面跳变。
        return load_full(eng, root, refs).await;
    }
    let mut order = store::topo_order(&b);
    order.truncate(FIRST_SHOWN);
    let store = finish(Builder::merge(&b, &Store::empty(), order.into_iter().map(|i| (false, i))))?;
    Ok(Arc::new(RootLog { root, refs, store: Arc::new(store), complete: false }))
}

/// 增量刷新单个仓库；引用未变时原样返回。
async fn refresh_root(eng: Arc<Engine>, old: Arc<RootLog>) -> Result<Arc<RootLog>> {
    let refs = RefsSnapshot::read(&eng, &old.root).await?;
    if refs == old.refs && old.complete {
        return Ok(old);
    }
    if !old.complete || refs.grafts != old.refs.grafts {
        return load_full(eng, old.root.clone(), refs).await;
    }
    let before: HashSet<&str> = old.refs.tips(true).into_iter().collect();
    let added: Vec<&str> = refs.tips(true).into_iter().filter(|t| !before.contains(t) && old.store.find(t).is_none()).collect();
    let new = if added.is_empty() {
        Store::empty()
    } else {
        let mut stdin = rev_lines(added);
        before.iter().for_each(|t| stdin.extend(["^", *t, "\n"]));
        // 旧的起点可能已被 gc 清除。
        match read_log(&eng, &old.root, &["--date-order", "--ignore-missing"], stdin).await.and_then(finish) {
            Ok(s) => s,
            Err(e) if e.code == "canceled" => return Err(e),
            Err(_) => return load_full(eng, old.root.clone(), refs).await,
        }
    };
    let (old2, refs2) = (old.clone(), refs.clone());
    match blocking(move || join(&old2, refs2, new)).await? {
        Some(l) => Ok(Arc::new(l)),
        None => load_full(eng, old.root.clone(), refs).await,
    }
}

/// 接上新提交并去掉不再可达的旧提交；数据对不上时返回 None。
fn join(old: &RootLog, refs: RefsSnapshot, new: Store) -> Option<RootLog> {
    let s = &old.store;
    let tips = refs.tips(true);
    if tips.iter().any(|t| s.find(t).is_none() && new.find(t).is_none()) {
        return None;
    }
    let mut keep = BitSet::new(s.len());
    let mut stack: Vec<u32> = tips.iter().filter_map(|t| s.find(t)).collect();
    for i in 0..new.len() as u32 {
        for p in new.parents(i).iter().filter(|p| **p < 0) {
            // 增量结果的父若不在旧数据中，说明旧数据不完整。
            stack.push(s.find(&new.missing_hash((-2 - p) as usize))?);
        }
    }
    stack.retain(|i| keep.insert(*i));
    while let Some(c) = stack.pop() {
        stack.extend(s.parents(c).iter().filter(|p| **p >= 0).map(|p| *p as u32).filter(|p| keep.insert(*p)));
    }
    let store = if new.len() == 0 && keep.count() == s.len() {
        s.clone()
    } else {
        let order = store::join_order(s, |i| keep.get(i), &new);
        Arc::new(Builder::merge(s, &new, order).finish()?)
    };
    Some(RootLog { root: old.root.clone(), refs, store, complete: true })
}

/// 每个项目一份，放在 `project.state`。
#[derive(Default)]
pub struct ProjectLog {
    pack: RwLock<Option<Arc<Pack>>>,
    /// 串行化加载与刷新。
    load: tokio::sync::Mutex<()>,
    loading: AtomicBool,
    cancel: RwLock<CancellationToken>,
    pub paths: super::paths::PathCache,
}

impl ProjectLog {
    pub fn current(&self) -> Option<Arc<Pack>> {
        self.pack.read().clone()
    }

    /// 取得最新数据；从未加载过时读取首屏，并在需要时启动后台全量加载。
    /// `wait` 为真时等待正在进行的后台加载，否则先用已有的首屏数据。
    pub async fn refresh(self: &Arc<Self>, eng: &Arc<Engine>, project: &Arc<Project>, wait: bool) -> Result<Arc<Pack>> {
        if !wait && self.loading.load(Atomic::Acquire) {
            if let Some(p) = self.current() {
                return Ok(p);
            }
        }
        let ctx = task::current();
        let _guard = loop {
            self.complete().await?;
            let guard = tokio::select! {
                g = self.load.lock() => g,
                _ = ctx.cancel.cancelled() => return Err(RpcError::canceled()),
            };
            if !self.loading.load(Atomic::Acquire) {
                break guard;
            }
            // 等锁期间别的调用刚读完首屏并开始了后台加载。
            drop(guard);
            if !wait {
                if let Some(p) = self.current() {
                    return Ok(p);
                }
            }
        };
        let roots = project.roots.read().clone();
        let old = self.current();
        let logs = join_all(
            roots
                .iter()
                .map(|root| {
                    let known = old.as_ref().and_then(|p| p.root_index(root).map(|i| p.roots[i].clone()));
                    let (eng, root) = (eng.clone(), root.clone());
                    async move {
                        match known {
                            Some(l) => refresh_root(eng, l).await,
                            None => load_first(eng, root).await,
                        }
                    }
                })
                .collect(),
        )
        .await?;
        if let Some(p) = &old {
            if p.roots.len() == logs.len() && p.roots.iter().zip(&logs).all(|(a, b)| Arc::ptr_eq(a, b)) {
                return Ok(p.clone());
            }
        }
        let pack = self.install(logs).await?;
        if !pack.complete {
            self.load_rest(eng, project, pack.clone());
        }
        Ok(pack)
    }

    async fn install(&self, logs: Vec<Arc<RootLog>>) -> Result<Arc<Pack>> {
        let pack = Arc::new(blocking(move || Pack::build(logs)).await?);
        *self.pack.write() = Some(pack.clone());
        Ok(pack)
    }

    fn load_rest(self: &Arc<Self>, eng: &Arc<Engine>, project: &Arc<Project>, first: Arc<Pack>) {
        let cancel = CancellationToken::new();
        *self.cancel.write() = cancel.clone();
        self.loading.store(true, Atomic::Release);
        // 只持有弱引用：项目关闭后结果直接丢弃。
        let (this, eng, project) = (Arc::downgrade(self), eng.clone(), Arc::downgrade(project));
        tokio::spawn(task::scope(TaskCtx { id: None, cancel }, async move {
            let futs = first
                .roots
                .iter()
                .map(|r| {
                    let (eng, r) = (eng.clone(), r.clone());
                    async move { if r.complete { Ok(r) } else { load_full(eng, r.root.clone(), r.refs.clone()).await } }
                })
                .collect();
            let logs = join_all(futs).await;
            let Some(this) = Weak::upgrade(&this) else { return };
            let done = match logs {
                Ok(l) => this.install(l).await.map(|_| ()),
                Err(e) => Err(e),
            };
            this.loading.store(false, Atomic::Release);
            drop(this);
            let Some(p) = project.upgrade() else { return };
            match done {
                Ok(()) => super::view::data_changed(&eng, &p, None).await,
                Err(e) if e.code == "canceled" => {}
                Err(e) => super::view::load_failed(&eng, &p, &e),
            }
        }));
    }

    /// 等待后台全量加载结束。
    pub async fn complete(&self) -> Result<()> {
        let ctx = task::current();
        while self.loading.load(Atomic::Acquire) {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(20)) => {}
                _ = ctx.cancel.cancelled() => return Err(RpcError::canceled()),
            }
        }
        Ok(())
    }
}

impl Drop for ProjectLog {
    fn drop(&mut self) {
        self.cancel.read().cancel();
    }
}
