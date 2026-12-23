//! 日志视图：过滤与图选项的结果、版本号，以及图上的交互。
use super::data::{blocking, Pack, ProjectLog};
use super::filter::{self, GitCache, LogFilter};
use super::graph::{BitSet, EdgeKind, Element, ElementKind, GraphSpec, Hover, PrintElement, Sort, VisibleGraph};
use super::refs::{RefInfo, RefKind};
use super::store::is_hex;
use crate::base;
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::task::{self, TaskCtx};
use crate::types::LogCommit;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum SortMode {
    Off,
    Bek,
    Linear,
}

#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogOptions {
    sort: SortMode,
    show_long_edges: bool,
    #[serde(default)]
    first_parent: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogViewInfo {
    view_id: String,
    version: u64,
    row_count: usize,
    graph_width: u32,
    complete: bool,
    can_collapse: bool,
    graph_visible: bool,
}

#[derive(Serialize)]
pub struct RefLabel {
    kind: RefKind,
    name: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    current: bool,
}

impl From<&RefInfo> for RefLabel {
    fn from(r: &RefInfo) -> Self {
        Self { kind: r.kind, name: r.name.clone(), current: r.current }
    }
}

#[derive(Serialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GraphElement {
    Node {
        id: usize,
        pos: u32,
        color: i32,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        head: bool,
    },
    Edge {
        id: usize,
        pos: u32,
        other_pos: u32,
        dir: &'static str,
        style: &'static str,
        color: i32,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        arrow: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        terminal: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRow {
    #[serde(flatten)]
    commit: LogCommit,
    refs: Vec<RefLabel>,
    graph: Vec<GraphElement>,
    in_current_branch: bool,
    mine: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    cherry_picked: bool,
}

#[derive(Serialize)]
pub struct Jump {
    row: Option<u32>,
    hash: Option<String>,
}

#[derive(Serialize)]
pub struct SelectedRow {
    row: u32,
    ids: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverResult {
    selected: Vec<SelectedRow>,
    jump_to: Option<Jump>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Located {
    Found { row: u32, hash: String, root: PathBuf },
    FilteredOut { hash: String, root: PathBuf },
    NotFound,
}

#[derive(Deserialize, Clone, PartialEq, Debug)]
pub struct Compare {
    root: PathBuf,
    source: String,
    target: String,
}

/// 期望状态；过滤或选项变化时先写这里，再触发重算。
struct Wanted {
    filter: LogFilter,
    options: LogOptions,
    compare: Option<Compare>,
    /// 用户操作的序号，用于让新的过滤取代未完成的旧过滤。
    seq: u64,
    cancel: CancellationToken,
}

struct State {
    version: u64,
    /// 计算时的 [`Wanted::seq`]；与当前不同说明上次重算失败或被取消。
    seq: u64,
    pack: Arc<Pack>,
    graph: VisibleGraph,
    width: u32,
    more: bool,
    /// 每个仓库中属于“我”的 users 下标。
    mine: Vec<Vec<bool>>,
    picked: Option<BitSet>,
}

pub struct View {
    pub id: String,
    project: Weak<Project>,
    wanted: Mutex<Wanted>,
    /// 串行化重算，保证最后安装的总是最新数据与最新过滤。
    work: tokio::sync::Mutex<()>,
    state: RwLock<Option<State>>,
    cache: GitCache,
    /// 后台补齐过滤结果的任务。
    background: Mutex<CancellationToken>,
    /// 补齐失败；下次刷新须重做，否则数据没变会被跳过。
    failed: AtomicBool,
}

#[derive(Default)]
pub struct Views(RwLock<HashMap<String, Arc<View>>>);

impl Views {
    pub fn get(&self, id: &str) -> Result<Arc<View>> {
        self.0.read().get(id).cloned().ok_or_else(|| RpcError::not_found(format!("Unknown log view {id}")))
    }
    pub fn close(&self, id: &str) {
        if let Some(v) = self.0.write().remove(id) {
            v.stop();
        }
    }
    fn of_project(&self, p: &Arc<Project>) -> Vec<Arc<View>> {
        self.0.read().values().filter(|v| v.project.upgrade().is_some_and(|x| Arc::ptr_eq(&x, p))).cloned().collect()
    }
    /// 项目关闭后其视图不会再被访问。
    fn prune(&self) {
        self.0.write().retain(|_, v| {
            let alive = v.project.strong_count() > 0;
            if !alive {
                v.stop();
            }
            alive
        });
    }
}

/// 项目数据变化后重算其视图并推送；`except` 为发起刷新的视图，它从返回值得到结果。
/// 完整历史读取失败：告诉各视图不必再等，由用户决定是否重试。
pub fn load_failed(eng: &Arc<Engine>, project: &Arc<Project>, e: &RpcError) {
    eng.state.get::<Views>().of_project(project).iter().for_each(|v| v.emit(eng, Some(&e.message)));
}

pub async fn data_changed(eng: &Arc<Engine>, project: &Arc<Project>, except: Option<&str>) {
    let views = eng.state.get::<Views>().of_project(project);
    for v in views.into_iter().filter(|v| Some(v.id.as_str()) != except) {
        if let Ok(true) = v.rebuild(eng, false).await {
            v.emit(eng, None);
        }
    }
}

impl View {
    pub async fn open(eng: &Arc<Engine>, project: &Arc<Project>, filter: LogFilter, options: LogOptions) -> Result<LogViewInfo> {
        filter::check(&filter)?;
        project.state.get::<ProjectLog>().refresh(eng, project, false).await?;
        let v = Arc::new(View {
            id: crate::util::random_id(),
            project: Arc::downgrade(project),
            wanted: Mutex::new(Wanted { filter, options, compare: None, seq: 0, cancel: CancellationToken::new() }),
            work: Default::default(),
            state: RwLock::new(None),
            cache: Default::default(),
            background: Default::default(),
            failed: Default::default(),
        });
        let views = eng.state.get::<Views>();
        views.prune();
        // 先登记再计算：计算期间后台加载完成时也能通知到它。
        views.0.write().insert(v.id.clone(), v.clone());
        match v.rebuild(eng, false).await {
            Ok(_) => v.info(),
            Err(e) => {
                views.close(&v.id);
                Err(e)
            }
        }
    }

    fn stop(&self) {
        self.wanted.lock().cancel.cancel();
        self.background.lock().cancel();
    }

    fn project(&self) -> Result<Arc<Project>> {
        self.project.upgrade().ok_or_else(|| RpcError::not_found("The project is closed"))
    }

    fn emit(&self, eng: &Engine, error: Option<&str>) {
        if let Ok(info) = self.info() {
            // 视图可能在重算期间被关闭。
            if eng.state.get::<Views>().get(&self.id).is_ok() {
                let mut payload = json!({"viewId": self.id, "view": info});
                if let Some(e) = error {
                    payload["error"] = json!(e);
                }
                eng.emit("log.updated", payload);
            }
        }
    }

    pub fn info(&self) -> Result<LogViewInfo> {
        self.read(None, |s| self.info_of(s))
    }
    fn info_of(&self, s: &State) -> LogViewInfo {
        LogViewInfo {
            view_id: self.id.clone(),
            version: s.version,
            row_count: s.graph.len(),
            graph_width: s.width,
            complete: s.pack.complete && !s.more,
            can_collapse: s.graph.can_collapse(),
            graph_visible: !s.graph.is_empty(),
        }
    }

    /// 读取状态；给出 `version` 时要求与当前一致。
    fn read<T>(&self, version: Option<u64>, f: impl FnOnce(&State) -> T) -> Result<T> {
        let g = self.state.read();
        let s = g.as_ref().ok_or_else(|| RpcError::not_found("Log view is not ready"))?;
        check_version(s, version)?;
        Ok(f(s))
    }

    /// 修改期望状态并重算。被更新的操作取代时返回 canceled。
    async fn change(self: &Arc<Self>, eng: &Arc<Engine>, f: impl FnOnce(&mut Wanted)) -> Result<LogViewInfo> {
        let seq = {
            let mut w = self.wanted.lock();
            f(&mut w);
            w.seq += 1;
            w.cancel.cancel();
            w.cancel = CancellationToken::new();
            w.seq
        };
        let r = self.rebuild(eng, true).await;
        if self.wanted.lock().seq != seq {
            return Err(RpcError::canceled());
        }
        r?;
        self.info()
    }

    pub async fn set_filter(self: &Arc<Self>, eng: &Arc<Engine>, filter: LogFilter) -> Result<LogViewInfo> {
        filter::check(&filter)?;
        if self.wanted.lock().filter == filter {
            return self.settled(eng).await;
        }
        self.cache.clear();
        self.change(eng, |w| w.filter = filter).await
    }

    /// 期望状态没有变化：等可能正在进行的重算结束后返回当前结果。
    async fn settled(self: &Arc<Self>, eng: &Arc<Engine>) -> Result<LogViewInfo> {
        self.rebuild(eng, false).await?;
        self.info()
    }

    pub async fn set_options(self: &Arc<Self>, eng: &Arc<Engine>, options: LogOptions) -> Result<LogViewInfo> {
        let old = self.wanted.lock().options.clone();
        if old == options {
            return self.settled(eng).await;
        }
        if (LogOptions { show_long_edges: options.show_long_edges, ..old }) == options {
            // 长边开关只影响绘制，保留折叠状态。
            let _work = self.work.lock().await;
            self.wanted.lock().options = options.clone();
            return self.modify(None, |s| {
                s.graph.set_long_edges(options.show_long_edges);
                s.version += 1;
                s.width = s.graph.recommended_width();
                self.info_of(s)
            });
        }
        self.change(eng, |w| w.options = options).await
    }

    pub async fn set_compare(self: &Arc<Self>, eng: &Arc<Engine>, compare: Option<Compare>) -> Result<LogViewInfo> {
        if let Some(c) = &compare {
            base::check_ref(&c.source)?;
            base::check_ref(&c.target)?;
            let pack = self.read(None, |s| s.pack.clone())?;
            if pack.root_index(&c.root).is_none() {
                return Err(RpcError::not_found(format!("Unknown root {}", c.root.display())));
            }
        }
        let old = self.wanted.lock().compare.clone();
        let picked = match &compare {
            Some(c) => {
                let pack = self.read(None, |s| s.pack.clone())?;
                Some(picked(eng, &pack, c).await?)
            }
            None if old.is_none() => return self.info(),
            None => None,
        };
        // 计算期间数据可能已刷新，此时按新数据重算。
        let _work = self.work.lock().await;
        self.wanted.lock().compare = compare;
        let fresh = self.modify(None, |s| {
            let fits = picked.as_ref().is_none_or(|(p, _)| Arc::ptr_eq(p, &s.pack));
            if fits {
                s.picked = picked.map(|p| p.1);
                s.version += 1;
            }
            fits
        })?;
        drop(_work);
        if !fresh {
            self.rebuild(eng, true).await?;
        }
        self.info()
    }

    pub async fn refresh(self: &Arc<Self>, eng: &Arc<Engine>) -> Result<LogViewInfo> {
        let project = self.project()?;
        let log = project.state.get::<ProjectLog>();
        let before = log.current();
        let pack = log.refresh(eng, &project, true).await?;
        let retry = self.failed.swap(false, Ordering::AcqRel);
        self.rebuild(eng, retry).await?;
        if !before.is_some_and(|b| Arc::ptr_eq(&b, &pack)) {
            // 其他视图在后台更新，不拖慢本次调用。
            let (eng, id) = (eng.clone(), self.id.clone());
            tokio::spawn(async move { data_changed(&eng, &project, Some(&id)).await });
        }
        self.info()
    }

    /// 用最新数据与期望状态重算；数据没有变化且 `force` 为假时不做任何事。返回是否有变化。
    async fn rebuild(self: &Arc<Self>, eng: &Arc<Engine>, force: bool) -> Result<bool> {
        let _work = self.work.lock().await;
        let project = self.project()?;
        let pack = project.state.get::<ProjectLog>().current().ok_or_else(|| RpcError::internal("Log is not loaded"))?;
        let (filter, options, compare, cancel, seq) = {
            let w = self.wanted.lock();
            (w.filter.clone(), w.options.clone(), w.compare.clone(), w.cancel.clone(), w.seq)
        };
        if !force && self.state.read().as_ref().is_some_and(|s| Arc::ptr_eq(&s.pack, &pack) && s.seq == seq) {
            return Ok(false);
        }
        self.background.lock().cancel();
        let ctx = task::current();
        // 视图自身的取代与调用方的取消都要能中断 git。
        let token = cancel.child_token();
        let inner = TaskCtx { id: ctx.id.clone(), cancel: token.clone() };
        let work = task::scope(inner, async {
            let out = filter::run(eng, &pack, &filter, options.first_parent, &self.cache, true).await?;
            let picked = match &compare {
                // 比较的分支可能已被删除，此时只是不再高亮。
                Some(c) => match picked(eng, &pack, c).await {
                    Ok((_, set)) => Some(set),
                    Err(e) if e.code == "canceled" => return Err(e),
                    Err(_) => None,
                },
                None => None,
            };
            Ok((out, picked))
        });
        let (out, picked) = tokio::select! {
            r = work => r?,
            _ = ctx.cancel.cancelled() => return Err(RpcError::canceled()),
        };
        let more = out.more;
        let (p, o) = (pack.clone(), options.clone());
        let (graph, width) = blocking(move || {
            let sort = match o.sort {
                _ if o.first_parent => Sort::FirstParent,
                SortMode::Off => Sort::Normal,
                SortMode::Bek => Sort::Bek(p.bek()),
                SortMode::Linear => Sort::LinearBek(p.bek()),
            };
            let spec = GraphSpec { sort, heads: out.heads, matched: out.matched.as_ref(), branch_nodes: p.branch_nodes.clone(), show_long_edges: o.show_long_edges };
            let g = VisibleGraph::new(p.graph.clone(), spec);
            let w = g.recommended_width();
            (g, w)
        })
        .await?;
        if token.is_cancelled() || ctx.cancel.is_cancelled() {
            return Err(RpcError::canceled());
        }
        let mine = pack
            .roots
            .iter()
            .map(|r| {
                let users = &r.store.users;
                let me = &r.refs.user;
                let name = |p: &crate::types::Person| filter::standard_name(if p.name.is_empty() { p.email.split('@').next().unwrap_or_default() } else { &p.name });
                let known = !(me.name.is_empty() && me.email.is_empty());
                let my = name(me);
                users.iter().map(|u| known && name(u) == my).collect()
            })
            .collect();
        {
            let mut s = self.state.write();
            let version = s.as_ref().map_or(1, |s| s.version + 1);
            *s = Some(State { version, seq, pack: pack.clone(), graph, width, more, mine, picked });
        }
        if more {
            self.fetch_rest(eng, pack, filter, options.first_parent);
        }
        Ok(true)
    }

    /// 后台取完全部匹配后重算并推送。
    fn fetch_rest(self: &Arc<Self>, eng: &Arc<Engine>, pack: Arc<Pack>, filter: LogFilter, first_parent: bool) {
        let cancel = CancellationToken::new();
        *self.background.lock() = cancel.clone();
        let (this, eng) = (self.clone(), eng.clone());
        tokio::spawn(async move {
            let ctx = TaskCtx { id: None, cancel: cancel.clone() };
            // 结果进入缓存，随后的重算直接命中。
            let done = task::scope(ctx, filter::run(&eng, &pack, &filter, first_parent, &this.cache, false)).await;
            if cancel.is_cancelled() {
                return;
            }
            match done {
                Ok(_) if matches!(this.rebuild(&eng, true).await, Ok(true)) => this.emit(&eng, None),
                Err(e) if e.code != "canceled" => {
                    this.failed.store(true, Ordering::Release);
                    this.emit(&eng, Some(&e.message));
                }
                _ => {}
            }
        });
    }

    fn modify<T>(&self, version: Option<u64>, f: impl FnOnce(&mut State) -> T) -> Result<T> {
        let mut g = self.state.write();
        let s = g.as_mut().ok_or_else(|| RpcError::not_found("Log view is not ready"))?;
        check_version(s, version)?;
        Ok(f(s))
    }

    pub fn rows(&self, version: u64, from: usize, count: usize) -> Result<Vec<LogRow>> {
        self.read(Some(version), |s| {
            let len = s.graph.len();
            let from = from.min(len) as u32;
            let to = (from as usize).saturating_add(count).min(len) as u32;
            s.graph.print(from, to).into_iter().zip(from..to).map(|(els, row)| s.row(row, &els)).collect()
        })
    }

    pub fn hover(&self, version: u64, row: u32, element: Option<usize>) -> Result<HoverResult> {
        self.read(Some(version), |s| {
            let none = HoverResult { selected: vec![], jump_to: None };
            let Some((i, el)) = element.and_then(|i| Some((i, s.element(row, i)?))) else { return none };
            match s.graph.hover(&el) {
                Hover::None => none,
                Hover::Arrow(id) => HoverResult {
                    selected: vec![SelectedRow { row, ids: vec![i] }],
                    jump_to: Some(Jump { row: if id >= 0 { s.graph.row_of(id as u32) } else { None }, hash: Some(s.pack.hash_of(id).1) }),
                },
                Hover::Rows(rows) => {
                    // 片段很长时只需覆盖可视区附近。
                    let from = rows.first().copied().unwrap_or(row).max(row.saturating_sub(2000));
                    let to = rows.last().map_or(row + 1, |r| r + 1).min(row + 2000);
                    let selected = s
                        .graph
                        .print(from, to)
                        .iter()
                        .zip(from..to)
                        .map(|(els, r)| SelectedRow { row: r, ids: els.iter().enumerate().filter(|(_, e)| VisibleGraph::in_rows(&e.element, &rows)).map(|x| x.0).collect() })
                        .filter(|r| !r.ids.is_empty())
                        .collect();
                    HoverResult { selected, jump_to: None }
                }
            }
        })
    }

    /// 点击图元素；返回视图与跳转目标行。
    pub fn click(&self, version: u64, row: u32, element: usize) -> Result<(LogViewInfo, Option<u32>)> {
        self.modify(Some(version), |s| {
            let mut jump = None;
            if let Some(el) = s.element(row, element) {
                match s.graph.click(&el) {
                    Ok(id) if id >= 0 => jump = s.graph.row_of(id as u32),
                    Ok(_) | Err(false) => {}
                    Err(true) => {
                        s.version += 1;
                        s.width = s.graph.recommended_width();
                    }
                }
            }
            (self.info_of(s), jump)
        })
    }

    pub async fn fold_all(self: &Arc<Self>, collapse: bool) -> Result<LogViewInfo> {
        let this = self.clone();
        blocking(move || {
            this.modify(None, |s| {
                let changed = if collapse { s.graph.collapse_all() } else { s.graph.expand_all() };
                if changed {
                    s.version += 1;
                    s.width = s.graph.recommended_width();
                }
                this.info_of(s)
            })
        })
        .await?
    }

    pub fn adjacent(&self, version: u64, row: u32, parents: bool) -> Result<Vec<u32>> {
        self.read(Some(version), |s| if (row as usize) < s.graph.len() { s.graph.adjacent_rows(row, parents) } else { vec![] })
    }

    /// 定位引用或哈希。
    pub async fn locate(self: &Arc<Self>, eng: &Arc<Engine>, query: &str, root: Option<&Path>) -> Result<Located> {
        let q = query.trim_matches(|c: char| c.is_whitespace() || c == ',' || c == ';');
        if q.is_empty() {
            return Ok(Located::NotFound);
        }
        let project = self.project()?;
        let log = project.state.get::<ProjectLog>();
        let mut pack = self.read(None, |s| s.pack.clone())?;
        loop {
            let hit = self.read(None, |s| find(&pack, Some(s), q, root))?;
            if hit.is_some() || pack.complete {
                return self.read(None, |s| {
                    let Some(id) = hit else { return Located::NotFound };
                    let (r, hash) = pack.hash_of(id as i32);
                    let root = r.to_path_buf();
                    // 等待期间视图可能换了数据，按哈希重新对应。
                    let row = s.pack.root_index(r).and_then(|i| s.pack.find(i, &hash)).and_then(|id| s.graph.row_of(id));
                    match row {
                        Some(row) => Located::Found { row, hash, root },
                        None => Located::FilteredOut { hash, root },
                    }
                });
            }
            log.complete().await?;
            let next = log.current().unwrap_or_else(|| pack.clone());
            if Arc::ptr_eq(&next, &pack) {
                // 后台加载失败，再等也不会有结果。
                return Ok(Located::NotFound);
            }
            // 让视图先换到完整数据，否则命中的提交会被误报为不在视图中。
            if self.rebuild(eng, false).await? {
                self.emit(eng, None);
            }
            pack = next;
        }
    }
}

fn check_version(s: &State, version: Option<u64>) -> Result<()> {
    match version {
        Some(v) if v != s.version => Err(RpcError::new("staleView", format!("View version is {}, requested {v}", s.version))),
        _ => Ok(()),
    }
}

/// 引用名或哈希对应的提交。同一前缀有多个引用时取标签次序最前者；多个哈希时优先当前可见的行。
fn find(pack: &Pack, state: Option<&State>, q: &str, root: Option<&Path>) -> Option<u32> {
    let roots: Vec<usize> = (0..pack.roots.len()).filter(|i| root.is_none_or(|r| r == pack.roots[*i].root)).collect();
    let refs = |exact: bool| {
        roots
            .iter()
            .flat_map(|i| pack.roots[*i].refs.refs.iter().map(move |r| (*i, r)))
            .filter(|(_, r)| if exact { r.name == q || r.full_name() == q } else { r.name.starts_with(q) })
            .filter_map(|(i, r)| Some((r, pack.find(i, &r.hash)?)))
            .min_by(|a, b| a.0.label_cmp(b.0))
            .map(|x| x.1)
    };
    // 先完整匹配：输入 `main` 不应因为当前分支叫 `main-2` 而跳错。
    if let Some(id) = refs(true).or_else(|| refs(false)) {
        return Some(id);
    }
    let h = q.trim_matches(['(', ')', '\'', '"', '`']);
    if !is_hex(h) || !(4..=64).contains(&h.len()) {
        return None;
    }
    let ids: Vec<u32> = roots.iter().flat_map(|i| pack.roots[*i].store.find_prefix(h).into_iter().map(|l| pack.global[*i][l as usize])).collect();
    let visible = |id: &&u32| state.is_some_and(|s| std::ptr::eq(&*s.pack, pack) && s.graph.row_of(**id).is_some());
    ids.iter().find(visible).or(ids.first()).copied()
}

/// `target` 中已进入 `source` 的提交：与 IDEA 相同，除 `git cherry` 标为 `+` 的以外都算。
async fn picked(eng: &Arc<Engine>, pack: &Arc<Pack>, c: &Compare) -> Result<(Arc<Pack>, BitSet)> {
    let not_found = || RpcError::not_found(format!("Unknown reference {}", c.target));
    let root = pack.root_index(&c.root).ok_or_else(not_found)?;
    let target = base::rev_parse(eng, &c.root, &c.target).await?.ok_or_else(not_found)?;
    let out = GitCmd::new(eng, &c.root, "cherry").args([&c.source, &c.target]).silent().run_ok().await?;
    let mut set = pack.graph.reachable(pack.find(root, &target));
    for l in out.lines() {
        if let Some(id) = l.strip_prefix("+ ").and_then(|h| pack.find(root, h.trim())) {
            set.set(id, false);
        }
    }
    Ok((pack.clone(), set))
}

impl State {
    fn element(&self, row: u32, i: usize) -> Option<PrintElement> {
        self.graph.print(row, row.checked_add(1)?).into_iter().next()?.get(i).copied()
    }

    fn row(&self, row: u32, els: &[PrintElement]) -> LogRow {
        let id = self.graph.node_id(row);
        let (log, local) = self.pack.at(id);
        let root = self.pack.order[id as usize].0 as usize;
        let graph = els
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let color = self.graph.color(&e.element, |h| self.pack.head_color(h));
                match (e.kind, e.element) {
                    (ElementKind::Edge { other_pos, up, arrow, terminal }, Element::Edge(edge)) => GraphElement::Edge {
                        id: i,
                        pos: e.pos,
                        other_pos,
                        dir: if up { "up" } else { "down" },
                        style: if matches!(edge.kind, EdgeKind::Usual | EdgeKind::NotLoaded) { "solid" } else { "dashed" },
                        color,
                        arrow,
                        terminal,
                    },
                    _ => GraphElement::Node { id: i, pos: e.pos, color, head: self.pack.is_head(id) },
                }
            })
            .collect();
        LogRow {
            commit: log.store.commit(&log.root, local),
            refs: self.pack.labels(id).map(RefLabel::from).collect(),
            graph,
            in_current_branch: self.pack.in_current_branch(id),
            mine: self.mine[root][log.store.author[local as usize] as usize],
            cherry_picked: self.picked.as_ref().is_some_and(|p| p.get(id)),
        }
    }
}
