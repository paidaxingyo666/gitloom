//! 自动 fetch：按设置的间隔在后台获取全部远程，失败静默且绝不弹出凭据框。
use super::roots::map_limited;
use crate::base;
use crate::engine::Engine;
use crate::error::Result;
use crate::git::GitCmd;
use crate::modules::sync::net;
use crate::modules::repo::{get_config, read};
use crate::task::{self, TaskCtx};
use crate::types::RepoChangeKind;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const TICK: Duration = Duration::from_secs(15);
/// 网络挂起时不能让后台任务永远占着远程。
const TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
struct State {
    started: AtomicBool,
    running: AtomicBool,
    /// 以公共 git 目录为键：多个工作树共享远程引用，只需获取一次。
    last: Mutex<HashMap<PathBuf, Instant>>,
}

/// 启动定时任务（每个引擎只启动一次）。
pub fn ensure_started(eng: &Arc<Engine>) {
    if eng.state.get::<State>().started.swap(true, Ordering::SeqCst) {
        return;
    }
    let weak = Arc::downgrade(eng);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            let Some(eng) = weak.upgrade() else { return };
            run_due(&eng).await;
        }
    });
}

/// 对到期的仓库各执行一次 fetch，返回实际执行的仓库。未开启时不做任何事。
pub async fn run_due(eng: &Arc<Engine>) -> Vec<PathBuf> {
    let s = eng.settings.get().git;
    let state = eng.state.get::<State>();
    if !s.auto_fetch || state.running.swap(true, Ordering::SeqCst) {
        return vec![];
    }
    let interval = Duration::from_secs(60 * u64::from(s.auto_fetch_interval_minutes.max(1)));
    let mut seen = HashSet::new();
    let due: Vec<PathBuf> = super::opened(eng)
        .iter()
        .flat_map(|p| p.roots.read().clone())
        .filter(|r| {
            let Ok(common) = base::common_dir(r) else { return false };
            seen.insert(common.clone()) && state.last.lock().get(&common).map(|t| t.elapsed() >= interval).unwrap_or(true)
        })
        .collect();
    let eng2 = eng.clone();
    map_limited(due.clone(), 4, move |root| {
        let eng = eng2.clone();
        async move {
            let cancel = CancellationToken::new();
            let ctx = TaskCtx { id: None, cancel: cancel.clone() };
            let guard = tokio::spawn(async move {
                tokio::time::sleep(TIMEOUT).await;
                cancel.cancel();
            });
            let r = task::scope(ctx, fetch_root(&eng, &root)).await;
            guard.abort();
            if let Ok(c) = base::common_dir(&root) {
                eng.state.get::<State>().last.lock().insert(c, Instant::now());
            }
            r
        }
    })
    .await;
    state.running.store(false, Ordering::SeqCst);
    due
}

async fn fetch_root(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    let s = eng.settings.get().git;
    let before = remote_refs(eng, root).await?;
    let ssh = batch_plink(eng, root).await?;
    for r in read::remotes(eng, root).await? {
        let skip = get_config(eng, root, &format!("remote.{}.skipFetchAll", r.name)).await?;
        if r.url.is_empty() || base::check_ref(&r.name).is_err() || skip.as_deref() == Some("true") {
            continue;
        }
        let cmd = || {
            let c = GitCmd::new(eng, root, "fetch")
                .arg("--recurse-submodules=no")
                .arg_if(s.fetch_prune, "--prune")
                .arg_if(matches!(s.fetch_tags_mode.as_str(), "--tags" | "--no-tags" | "--prune-tags"), s.fetch_tags_mode.as_str())
                .arg(&r.name)
                .silent();
            match &ssh {
                Some(cmd) => c.env("GIT_SSH_COMMAND", cmd),
                None => c,
            }
        };
        // 单个远程失败（离线、无凭据）不影响其他远程。
        match net::run(eng, root, &r.name, true, cmd).await {
            Err(e) if e.is_canceled() => return Err(e),
            _ => {}
        }
    }
    if remote_refs(eng, root).await? != before {
        eng.notify_repo_changed(root, &[RepoChangeKind::Refs], Some(vec![]));
    }
    Ok(())
}

/// OpenSSH 的提问由静默的认证会话拒绝；plink 不认 SSH_ASKPASS，只能让它自己不提问。
async fn batch_plink(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    let configured = match std::env::var("GIT_SSH_COMMAND").ok().filter(|s| !s.trim().is_empty()) {
        Some(c) => Some(c),
        None => get_config(eng, root, "core.sshCommand").await?,
    };
    Ok(configured.filter(|c| c.to_lowercase().contains("plink")).map(|c| format!("{c} -batch")))
}

async fn remote_refs(eng: &Arc<Engine>, root: &Path) -> Result<Vec<u8>> {
    let o = GitCmd::new(eng, root, "for-each-ref").args(["--format=%(objectname) %(refname)", "refs/remotes", "refs/tags"]).silent().run_ok().await?;
    Ok(o.stdout)
}
