//! 工作树与子模块。
use super::multi::*;
use super::validate_ref_name;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::sync::net;
use crate::types::RepoChangeKind;
use serde::Deserialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddArgs {
    root: PathBuf,
    path: String,
    #[serde(rename = "ref")]
    reference: String,
    #[serde(default)]
    new_branch: Option<String>,
}

/// 只接受绝对路径：相对路径含义不明，且可能被当成选项。
fn check_path(p: &str) -> Result<&Path> {
    let path = Path::new(p);
    if !path.is_absolute() || p.contains('\0') {
        return Err(RpcError::invalid(format!("Worktree path must be absolute: {p:?}")));
    }
    Ok(path)
}

const KINDS: [RepoChangeKind; 2] = [RepoChangeKind::Refs, RepoChangeKind::Config];

pub async fn add(eng: &Arc<Engine>, a: AddArgs) -> Result<()> {
    base::check_ref(&a.reference)?;
    let path = check_path(&a.path)?;
    if path.is_file() || std::fs::read_dir(path).is_ok_and(|mut d| d.next().is_some()) {
        return Err(RpcError::new("alreadyExists", format!("'{}' already exists", a.path)).with(json!({"path": a.path})));
    }
    let _g = eng.write_lock(&a.root).await?;
    let mut branch = a.new_branch.filter(|b| !b.is_empty());
    let mut reference = a.reference.clone();
    if let Some(b) = reference.strip_prefix("refs/heads/") {
        reference = b.to_string();
    }
    if branch.is_none() && branch_info(eng, &a.root, &reference).await?.is_none() {
        // 远程分支默认在新工作树里建立同名本地分支。
        let names = remotes(eng, &a.root).await?;
        if let Some((r, b)) = split_remote_branch(&names, &reference) {
            if ref_hash(eng, &a.root, &format!("refs/remotes/{r}/{b}")).await?.is_some() {
                branch = Some(b.to_string());
            }
        }
    }
    if let Some(b) = &branch {
        if !validate_ref_name(eng, &a.root, "refs/heads", b).await? {
            return Err(RpcError::invalid(format!("Invalid branch name: {b:?}")));
        }
        if branch_info(eng, &a.root, b).await?.is_some() {
            return Err(RpcError::new("alreadyExists", format!("A branch named '{b}' already exists")).with(json!({"branch": b})));
        }
    }
    let mut c = GitCmd::new(eng, &a.root, "worktree").arg("add");
    if let Some(b) = &branch {
        c = c.args(["-b", b]);
    }
    let r = c.args(["--", &a.path, &reference]).run_ok().await;
    if r.is_err() {
        if let Some(b) = &branch {
            // git 先建分支再检出，失败时会留下刚建的分支。
            uncancellable(async {
                if let Ok(Some(_)) = branch_info(eng, &a.root, b).await {
                    let _ = GitCmd::new(eng, &a.root, "branch").args(["-D", "--", b]).run().await;
                }
            })
            .await;
        }
    }
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r.map(|_| ()).map_err(worktree_error)
}

fn worktree_error(mut e: RpcError) -> RpcError {
    let m = &e.message;
    let code = if m.contains("contains modified or untracked files") || m.contains("containing submodules cannot") {
        "worktreeDirty"
    } else if m.contains("cannot remove a locked working tree") {
        "worktreeLocked"
    } else if m.contains("already used by worktree") || m.contains("already checked out at") {
        "checkedOut"
    } else {
        return e;
    };
    e.code = code.into();
    e
}

#[derive(Deserialize)]
pub struct RemoveArgs {
    root: PathBuf,
    path: String,
    force: bool,
}

pub async fn remove(eng: &Arc<Engine>, a: RemoveArgs) -> Result<()> {
    let path = check_path(&a.path)?;
    // 以被删目录为工作目录时，Windows 会因目录占用而失败。
    if same_path(path, &a.root) {
        return Err(RpcError::invalid("Cannot remove the current worktree"));
    }
    let _g = eng.write_lock(&a.root).await?;
    let r = GitCmd::new(eng, &a.root, "worktree").arg("remove").arg_if(a.force, "--force").args(["--", &a.path]).run_ok().await;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r.map(|_| ()).map_err(worktree_error)
}

#[derive(Deserialize)]
pub struct RootArg {
    root: PathBuf,
}

pub async fn prune(eng: &Arc<Engine>, a: RootArg) -> Result<()> {
    let _g = eng.write_lock(&a.root).await?;
    let r = GitCmd::new(eng, &a.root, "worktree").arg("prune").run_ok().await;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r.map(|_| ())
}

#[derive(Deserialize)]
pub struct LockArgs {
    root: PathBuf,
    path: String,
    lock: bool,
}

pub async fn lock(eng: &Arc<Engine>, a: LockArgs) -> Result<()> {
    check_path(&a.path)?;
    let _g = eng.write_lock(&a.root).await?;
    let o = GitCmd::new(eng, &a.root, "worktree").args([if a.lock { "lock" } else { "unlock" }, "--", &a.path]).run().await?;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    let t = o.all_text();
    // 已处于目标状态视为成功。
    if o.ok() || t.contains(if a.lock { "is already locked" } else { "is not locked" }) { Ok(()) } else { Err(o.to_error("worktree")) }
}

#[derive(Deserialize)]
pub struct SubmoduleArgs {
    root: PathBuf,
    init: bool,
    recursive: bool,
}

pub async fn submodule_update(eng: &Arc<Engine>, a: SubmoduleArgs) -> Result<()> {
    let _g = eng.write_lock(&a.root).await?;
    let r = update_submodules(eng, &a.root, a.init, a.recursive, &[]).await;
    eng.notify_repo_changed(&a.root, &[RepoChangeKind::Worktree, RepoChangeKind::Index, RepoChangeKind::Config], None);
    let o = r?;
    if o.ok() { Ok(()) } else { Err(net::error(&o, "submodule")) }
}

/// `git submodule update`；`paths` 为空时更新全部。调用者持有写锁。
pub(crate) async fn update_submodules(eng: &Arc<Engine>, root: &Path, init: bool, recursive: bool, paths: &[String]) -> Result<GitOutput> {
    net::run(eng, root, "submodules", false, || {
        let c = GitCmd::new(eng, root, "submodule")
            .args(["update", "--progress"])
            .arg_if(init, "--init")
            .arg_if(recursive, "--recursive")
            .env("GIT_LITERAL_PATHSPECS", "1");
        if paths.is_empty() { c } else { c.paths(paths.iter().cloned()) }
    })
    .await
}
