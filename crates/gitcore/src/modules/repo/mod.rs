//! 仓库信息：引用、远程、工作树、进行中的操作、最近分支、收藏，以及 git config 读写。
pub mod cache;
pub mod favorites;
pub mod read;

use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::git::GitCmd;
use crate::modules::project::roots::{display_names, map_limited};
use crate::rpc::{self, args};
use crate::types::{RepoChangeKind, RepoState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const ALL_KINDS: [RepoChangeKind; 7] = [
    RepoChangeKind::Worktree,
    RepoChangeKind::Index,
    RepoChangeKind::Head,
    RepoChangeKind::Refs,
    RepoChangeKind::State,
    RepoChangeKind::Config,
    RepoChangeKind::Stash,
];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub upstream: String,
    pub remote: String,
    pub remote_branch: String,
    pub ahead: u32,
    pub behind: u32,
    pub gone: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalBranch {
    pub name: String,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracking: Option<TrackInfo>,
    pub favorite: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<PathBuf>,
    pub time: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranch {
    pub name: String,
    pub remote: String,
    pub short_name: String,
    pub hash: String,
    pub favorite: bool,
    pub time: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    pub hash: String,
    pub annotated: bool,
    pub favorite: bool,
    pub time: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub name: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: PathBuf,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_current: bool,
    pub locked: bool,
    pub prunable: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseProgress {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onto: Option<String>,
    pub current: u32,
    pub total: u32,
    pub stopped_for_edit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Submodule {
    pub path: String,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub root: PathBuf,
    pub name: String,
    pub fresh: bool,
    pub state: RepoState,
    pub head: Option<String>,
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebase: Option<RebaseProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_head: Option<String>,
    pub local_branches: Vec<LocalBranch>,
    pub remote_branches: Vec<RemoteBranch>,
    pub tags: Vec<Tag>,
    pub remotes: Vec<Remote>,
    pub recent_branches: Vec<String>,
    pub worktrees: Vec<Worktree>,
    pub submodules: Vec<Submodule>,
    pub is_submodule: bool,
    pub shallow: bool,
    pub conflict_count: usize,
    pub stash_count: u32,
}

#[derive(Deserialize)]
struct RootArg {
    root: PathBuf,
}
#[derive(Deserialize)]
struct ProjectArg {
    project: String,
}
#[derive(Deserialize)]
struct FavoriteArgs {
    root: PathBuf,
    kind: favorites::Kind,
    name: String,
    favorite: bool,
}
#[derive(Deserialize)]
struct ResolveArgs {
    root: PathBuf,
    rev: String,
}
#[derive(Deserialize)]
struct GetConfigArgs {
    root: PathBuf,
    key: String,
}
#[derive(Deserialize)]
struct SetConfigArgs {
    root: PathBuf,
    key: String,
    value: Option<String>,
    #[serde(default)]
    global: bool,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, a: Value) -> RpcResult {
    match cmd {
        "repo.list" => rpc::ok(list(eng, &args::<ProjectArg>(a)?.project).await?),
        "repo.info" => rpc::ok(info(eng, &args::<RootArg>(a)?.root).await?),
        "repo.refresh" => {
            let id = args::<ProjectArg>(a)?.project;
            let roots = eng.project(&id)?.roots.read().clone();
            for r in &roots {
                eng.notify_repo_changed(r, &ALL_KINDS, None);
            }
            rpc::ok(list(eng, &id).await?)
        }
        "repo.setFavorite" => {
            let a: FavoriteArgs = args(a)?;
            favorites::set(eng, &a.root, a.kind, &a.name, a.favorite)?;
            // 只影响显示，不必让后端缓存失效；借 config 类别让其他窗口重读仓库信息。
            emit_to_frontend(eng, &a.root, RepoChangeKind::Config);
            Ok(Value::Null)
        }
        "repo.resolve" => {
            let a: ResolveArgs = args(a)?;
            base::git_dir(&a.root)?;
            if base::check_ref(&a.rev).is_err() {
                return Ok(Value::Null);
            }
            rpc::ok(base::rev_parse(eng, &a.root, &a.rev).await?)
        }
        "repo.getConfig" => {
            let a: GetConfigArgs = args(a)?;
            rpc::ok(get_config(eng, &a.root, &a.key).await?)
        }
        "repo.setConfig" => {
            let a: SetConfigArgs = args(a)?;
            set_config(eng, a).await?;
            Ok(Value::Null)
        }
        _ => rpc::unknown(cmd),
    }
}

/// 只通知前端重读，不触发后端各模块的缓存失效。
pub(crate) fn emit_to_frontend(eng: &Engine, root: &Path, kind: RepoChangeKind) {
    for p in eng.projects_of_root(root) {
        eng.emit("repo.changed", json!({"project": p.id, "root": root, "kinds": [kind]}));
    }
}

/// 项目内全部仓库。个别仓库读取失败（例如刚被删除）时略过它，全部失败才报错。
pub async fn list(eng: &Arc<Engine>, project: &str) -> Result<Vec<RepoInfo>> {
    let p = eng.project(project)?;
    let roots = p.roots.read().clone();
    let names = display_names(&roots);
    let results = map_limited(roots.into_iter().zip(names).collect(), 4, |(root, name)| {
        let (eng, p) = (eng.clone(), p.clone());
        async move { cache::load(&eng, &root, name, Some(&p)).await }
    })
    .await;
    let mut out = vec![];
    let mut first_err = None;
    for r in results {
        match r {
            Ok(i) => out.push(i),
            Err(e) if e.is_canceled() => return Err(e),
            Err(e) => first_err = first_err.or(Some(e)),
        }
    }
    match first_err {
        Some(e) if out.is_empty() => Err(e),
        _ => Ok(out),
    }
}

pub async fn info(eng: &Arc<Engine>, root: &Path) -> Result<RepoInfo> {
    let project = favorites::owner(eng, root);
    let name = project
        .as_ref()
        .and_then(|p| {
            let roots = p.roots.read();
            let i = roots.iter().position(|r| r == root)?;
            display_names(&roots).into_iter().nth(i)
        })
        .unwrap_or_else(|| display_names(&[root.to_path_buf()]).remove(0));
    cache::load(eng, root, name, project.as_deref()).await
}

fn check_key(key: &str) -> Result<()> {
    let bad = key.starts_with('-') || !key.contains('.') || key.contains(['\0', '\n', '\r']);
    if bad { Err(RpcError::invalid(format!("Invalid config key: {key:?}"))) } else { Ok(()) }
}

pub async fn get_config(eng: &Arc<Engine>, root: &Path, key: &str) -> Result<Option<String>> {
    check_key(key)?;
    // GitCmd 固定用 -c 覆盖了这几项，直接读会读到自己传入的值，只能分级查用户配置。
    let overridden = ["core.quotepath", "log.showsignature", "color.ui"].contains(&key.to_lowercase().as_str());
    let scopes: &[&str] = if overridden { &["--local", "--global", "--system"] } else { &[""] };
    for s in scopes {
        let o = GitCmd::new(eng, root, "config").arg_if(!s.is_empty(), *s).args(["--includes", "-z", "--get", key]).silent().run().await?;
        match o.code {
            0 => return Ok(Some(o.text().trim_end_matches('\0').to_string())),
            1 => {}
            // 对应级别的配置文件不存在时，git 以 128 退出。
            _ if overridden => {}
            _ => return Err(o.to_error("config")),
        }
    }
    Ok(None)
}

async fn set_config(eng: &Arc<Engine>, a: SetConfigArgs) -> Result<()> {
    check_key(&a.key)?;
    if a.value.as_deref().unwrap_or("").contains('\0') {
        return Err(RpcError::invalid("Invalid config value"));
    }
    base::git_dir(&a.root)?;
    let _g = if a.global { None } else { Some(eng.write_lock(&a.root).await?) };
    let c = GitCmd::new(eng, &a.root, "config").arg(if a.global { "--global" } else { "--local" });
    let o = match &a.value {
        Some(v) => c.args(["--replace-all", &a.key, v]).run().await?,
        None => c.args(["--unset-all", &a.key]).run().await?,
    };
    // 5 表示要删除的项本来就不存在。
    if !o.ok() && !(a.value.is_none() && o.code == 5) {
        return Err(o.to_error("config"));
    }
    let affected: Vec<PathBuf> = if a.global {
        let mut v: Vec<PathBuf> = eng.projects.read().values().flat_map(|p| p.roots.read().clone()).collect();
        v.push(a.root);
        v.sort();
        v.dedup();
        v
    } else {
        vec![a.root]
    };
    for r in affected {
        eng.notify_repo_changed(&r, &[RepoChangeKind::Config], None);
    }
    Ok(())
}
