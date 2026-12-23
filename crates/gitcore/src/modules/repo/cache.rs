//! RepoInfo 的组装与缓存。
//!
//! 只有文件监听正常工作的仓库才缓存，否则外部变化无从得知。
//! 失效不靠后台任务，而是每次读取前先排空变化广播：写操作通知后立刻读取也不会拿到旧数据。
use super::*;
use super::read;
use crate::engine::Project;
use crate::modules::project::watch;
use crate::types::RepoChanged;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio::sync::{broadcast, oneshot, Semaphore};
use tokio::task::JoinSet;

/// 领先/落后数首次同步等待的上限；超出的部分后台算完再通知前端。
const COUNT_WAIT: Duration = Duration::from_millis(1500);
const COUNT_PARALLEL: usize = 6;

/// (本地提交, 上游提交, 浅克隆边界的标记)。结果只取决于提交图，可长期复用。
type Pair = (String, String, u64);

/// 除收藏、计数、显示名外的全部信息。
struct Core {
    common: PathBuf,
    state: RepoState,
    head: Option<String>,
    branch: Option<String>,
    operation_head: Option<String>,
    locals: Vec<(LocalBranch, Option<String>)>,
    remote_branches: Vec<RemoteBranch>,
    tags: Vec<Tag>,
    remotes: Vec<Remote>,
    recent: Vec<String>,
    worktrees: Vec<Worktree>,
    is_submodule: bool,
    shallow: u64,
    stash_count: u32,
}

/// 随暂存区变化的部分，单独失效以免每次 add 都重读引用。
#[derive(Clone)]
struct IndexPart {
    conflicts: usize,
    submodules: Vec<Submodule>,
    rebase: Option<RebaseProgress>,
}

#[derive(Default)]
struct Entry {
    generation: u64,
    core: Option<Arc<Core>>,
    index: Option<IndexPart>,
    counts: HashMap<Pair, (u32, u32)>,
    /// 没算出来的，暂按 0 处理；引用有变化或用户刷新时重算。
    failed: HashSet<Pair>,
    counting: bool,
    /// 有调用者拿到了未算完的结果，算完后需要通知。
    late: bool,
}

#[derive(Default)]
struct Inner {
    rx: Option<broadcast::Receiver<RepoChanged>>,
    roots: HashMap<PathBuf, Entry>,
}

#[derive(Default)]
struct RepoCache(Mutex<Inner>);

impl Inner {
    fn drain(&mut self, eng: &Engine) {
        let Some(rx) = &mut self.rx else {
            self.rx = Some(eng.repo_changes.subscribe());
            return;
        };
        loop {
            match rx.try_recv() {
                Ok(c) => apply(&mut self.roots, &c),
                Err(broadcast::error::TryRecvError::Lagged(_)) => {
                    for e in self.roots.values_mut() {
                        e.generation += 1;
                        e.core = None;
                        e.index = None;
                        e.failed.clear();
                    }
                }
                Err(_) => break,
            }
        }
    }
}

fn apply(roots: &mut HashMap<PathBuf, Entry>, c: &RepoChanged) {
    use RepoChangeKind::*;
    let core = c.kinds.iter().any(|k| matches!(k, Head | Refs | State | Config | Stash));
    let index = core
        || c.kinds.contains(&Index)
        || (c.kinds.contains(&Worktree) && c.paths.as_ref().map(|p| p.iter().any(|x| x == ".gitmodules")).unwrap_or(true));
    if !index {
        return;
    }
    let common = roots.get(&c.root).and_then(|e| e.core.as_ref()).map(|c| c.common.clone());
    for (root, e) in roots.iter_mut() {
        // 工作树之间共享引用，一处变化其余也要重读。
        let sibling = core && common.is_some() && e.core.as_ref().map(|c| &c.common) == common.as_ref();
        if *root == c.root || sibling {
            e.generation += 1;
            e.index = None;
            if core {
                e.core = None;
                e.failed.clear();
            }
        }
    }
}

pub async fn load(eng: &Arc<Engine>, root: &Path, name: String, project: Option<&Project>) -> Result<RepoInfo> {
    let cache = eng.state.get::<RepoCache>();
    let (generation, core, index) = {
        let mut g = cache.0.lock();
        g.drain(eng);
        let e = g.roots.entry(root.to_path_buf()).or_default();
        (e.generation, e.core.clone(), e.index.clone())
    };
    let usable = watch::is_live(eng, root) && root.join(".git").exists();
    let core = match core.filter(|_| usable) {
        // 外部切换分支后，文件监听的通知会晚一点；据旧分支名做的判断可能动到别的分支。
        Some(c) if base::current_branch(eng, root).await? == c.branch => c,
        _ => Arc::new(read_core(eng, root).await?),
    };
    let index = match index.filter(|_| usable) {
        Some(i) => i,
        None => read_index(eng, root, core.state).await?,
    };
    if usable {
        let mut g = cache.0.lock();
        g.drain(eng);
        let e = g.roots.entry(root.to_path_buf()).or_default();
        // 读取期间又有变化时，结果可能是新旧混合，本次可用但不能留下。
        if e.generation == generation {
            e.core = Some(core.clone());
            e.index = Some(index.clone());
        }
    } else if let Some(e) = cache.0.lock().roots.get_mut(root) {
        (e.core, e.index) = (None, None);
    }

    let fav = project.map(|p| favorites::of(p, root)).unwrap_or_default();
    let mut locals: Vec<LocalBranch> = vec![];
    let counts = counts(eng, &cache, root, &core).await?;
    for (b, up) in &core.locals {
        let mut b = b.clone();
        b.favorite = fav.is_favorite(favorites::Kind::Local, &b.name);
        if let (Some(t), Some(up)) = (&mut b.tracking, up) {
            if *up != b.hash {
                match counts.get(&(b.hash.clone(), up.clone(), core.shallow)) {
                    Some((a, d)) => (t.ahead, t.behind) = (*a, *d),
                    None => t.pending = true,
                }
            }
        }
        locals.push(b);
    }
    let mut remote_branches = core.remote_branches.clone();
    for b in &mut remote_branches {
        b.favorite = fav.is_favorite(favorites::Kind::Remote, &b.name);
    }
    let mut tags = core.tags.clone();
    for t in &mut tags {
        t.favorite = fav.is_favorite(favorites::Kind::Tag, &t.name);
    }
    Ok(RepoInfo {
        root: root.to_path_buf(),
        name,
        fresh: core.head.is_none(),
        state: core.state,
        head: core.head.clone(),
        branch: core.branch.clone(),
        rebase: index.rebase,
        operation_head: core.operation_head.clone(),
        local_branches: locals,
        remote_branches,
        tags,
        remotes: core.remotes.clone(),
        recent_branches: core.recent.clone(),
        worktrees: core.worktrees.clone(),
        submodules: index.submodules,
        is_submodule: core.is_submodule,
        shallow: core.shallow != 0,
        conflict_count: index.conflicts,
        stash_count: core.stash_count,
    })
}

async fn read_core(eng: &Arc<Engine>, root: &Path) -> Result<Core> {
    let common = base::common_dir(root)?;
    let branch = base::current_branch(eng, root).await?;
    let (state, rows, remotes, recent, detached_head) = tokio::join!(
        base::repo_state(eng, root),
        read::refs(eng, root),
        read::remotes(eng, root),
        read::recent_branches(eng, root),
        async { if branch.is_none() { base::head(eng, root).await } else { Ok(None) } },
    );
    let (state, rows, remotes, recent) = (state?, rows?, remotes?, recent?);
    let head = match &branch {
        Some(b) => {
            let full = format!("refs/heads/{b}");
            rows.iter().find(|r| r.full == full).map(|r| r.hash.clone())
        }
        None => detached_head?,
    };
    let stash_count = if rows.iter().any(|r| r.full == "refs/stash") { read::stash_count(eng, root).await? } else { 0 };
    let worktrees = read::worktrees(eng, root, head.as_deref(), branch.as_deref()).await?;
    let (locals, remote_branches, tags) = read::split_refs(rows, &remotes, &worktrees);
    let names: HashSet<&str> = locals.iter().map(|(b, _)| b.name.as_str()).collect();
    let recent = recent.into_iter().filter(|n| names.contains(n.as_str())).collect();
    // 浅克隆加深后边界改变，同一对提交的计数也会变。
    let shallow = std::fs::read(common.join("shallow"))
        .ok()
        .filter(|b| !b.is_empty())
        .map(|b| u64::from_str_radix(&crate::util::sha1_hex(&b)[..16], 16).unwrap_or(0).max(1))
        .unwrap_or(0);
    Ok(Core {
        operation_head: read::operation_head(root, state)?,
        is_submodule: read::is_submodule(root),
        common,
        state,
        head,
        branch,
        locals,
        remote_branches,
        tags,
        remotes,
        recent,
        worktrees,
        shallow,
        stash_count,
    })
}

async fn read_index(eng: &Arc<Engine>, root: &Path, state: RepoState) -> Result<IndexPart> {
    let (conflicts, submodules) = tokio::join!(base::unmerged_files(eng, root), read::submodules(eng, root));
    let conflicts = conflicts?.len();
    let rebase = if state == RepoState::Rebasing { read::rebase_progress(eng, root, conflicts > 0).await? } else { None };
    Ok(IndexPart { conflicts, submodules: submodules?, rebase })
}

/// 当前分支的计数必定同步算出；其余分支限时等待，算不完的转后台，完成后让前端重读一次。
async fn counts(eng: &Arc<Engine>, cache: &Arc<RepoCache>, root: &Path, core: &Arc<Core>) -> Result<HashMap<Pair, (u32, u32)>> {
    let mut pairs: Vec<(bool, i64, Pair)> = core
        .locals
        .iter()
        .filter_map(|(b, up)| {
            let up = up.as_ref().filter(|u| **u != b.hash)?;
            Some((Some(&b.name) != core.branch.as_ref(), -b.time, (b.hash.clone(), up.clone(), core.shallow)))
        })
        .collect();
    pairs.sort();
    let wanted: HashSet<Pair> = pairs.iter().map(|p| p.2.clone()).collect();
    let snapshot = |late: bool| {
        let mut g = cache.0.lock();
        let e = g.roots.entry(root.to_path_buf()).or_default();
        if e.counts.len() > wanted.len() * 2 + 1000 {
            e.counts.retain(|k, _| wanted.contains(k));
        }
        let mut have: HashMap<Pair, (u32, u32)> = e.counts.iter().filter(|(k, _)| wanted.contains(*k)).map(|(k, v)| (k.clone(), *v)).collect();
        for k in e.failed.iter().filter(|k| wanted.contains(*k)) {
            // 同一对提交可能被并发地各算一次，成功的优先。
            have.entry(k.clone()).or_insert((0, 0));
        }
        if late && have.len() < wanted.len() && e.counting {
            e.late = true;
        }
        have
    };
    let have = snapshot(false);
    let mut missing: Vec<(bool, Pair)> = pairs.into_iter().filter(|p| !have.contains_key(&p.2)).map(|p| (!p.0, p.2)).collect();
    if missing.is_empty() {
        return Ok(have);
    }
    if missing[0].0 {
        let (_, p) = missing.remove(0);
        compute(eng, cache, root, p).await;
    }
    missing.dedup();
    if missing.is_empty() {
        return Ok(snapshot(false));
    }
    let already = {
        let mut g = cache.0.lock();
        std::mem::replace(&mut g.roots.entry(root.to_path_buf()).or_default().counting, true)
    };
    if already {
        return Ok(snapshot(true));
    }
    let (tx, rx) = oneshot::channel::<()>();
    let (eng2, cache2, root2) = (eng.clone(), cache.clone(), root.to_path_buf());
    // 不继承调用者的任务上下文：调用被取消后计数仍值得算完。
    tokio::spawn(async move {
        let sem = Arc::new(Semaphore::new(COUNT_PARALLEL));
        let mut set = JoinSet::new();
        for (_, p) in missing {
            let (eng, cache, root) = (eng2.clone(), cache2.clone(), root2.clone());
            let permit = sem.clone().acquire_owned().await;
            set.spawn(async move {
                compute(&eng, &cache, &root, p).await;
                drop(permit);
            });
        }
        while set.join_next().await.is_some() {}
        let late = {
            let mut g = cache2.0.lock();
            let e = g.roots.entry(root2.clone()).or_default();
            e.counting = false;
            std::mem::take(&mut e.late)
        };
        if tx.send(()).is_err() || late {
            emit_to_frontend(&eng2, &root2, RepoChangeKind::Refs);
        }
    });
    let _ = tokio::time::timeout(COUNT_WAIT, rx).await;
    Ok(snapshot(true))
}

async fn compute(eng: &Arc<Engine>, cache: &RepoCache, root: &Path, p: Pair) {
    let n = read::ahead_behind(eng, root, &p.0, &p.1).await;
    let mut g = cache.0.lock();
    let e = g.roots.entry(root.to_path_buf()).or_default();
    match n {
        Ok(n) => drop(e.counts.insert(p, n)),
        Err(e) if e.is_canceled() => {}
        // 不能一直算作未完成；也可能只是暂时读不到（进程启动失败、网络盘出错），不能长期留着。
        Err(_) => drop(e.failed.insert(p)),
    }
}
