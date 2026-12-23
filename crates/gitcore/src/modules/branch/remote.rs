//! 远程的增改删，以及删除远程分支。
use super::local::{delete_locked, Deleted};
use super::multi::*;
use super::validate_ref_name;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::sync::net;
use crate::types::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBranchArgs {
    roots: Vec<PathBuf>,
    remote_branch: String,
    #[serde(default)]
    delete_tracking: Vec<String>,
}

#[derive(Serialize)]
struct DeletedLocal {
    name: String,
    #[serde(flatten)]
    info: Deleted,
}

pub async fn delete_branch(eng: &Arc<Engine>, a: DeleteBranchArgs) -> Result<Value> {
    base::check_ref(&a.remote_branch)?;
    for t in &a.delete_tracking {
        base::check_ref(t)?;
    }
    let upstream = format!("refs/remotes/{}", a.remote_branch.strip_prefix("refs/remotes/").unwrap_or(&a.remote_branch));
    let mut errors = vec![];
    let mut deleted: Vec<DeletedLocal> = vec![];
    let roots = sort_roots(&a.roots);
    for root in &roots {
        match delete_one(eng, root, &a.remote_branch).await {
            Ok(None) => {}
            Ok(Some(e)) => errors.push(e),
            Err(e) if e.is_canceled() && errors.is_empty() && *root == roots[0] => return Err(e),
            Err(e) => errors.push(from_error(root, &e)),
        }
        eng.notify_repo_changed(root, &[RepoChangeKind::Refs], None);
    }
    // 远程没有全部删掉时保留本地分支，与 IDEA 一致。
    if errors.is_empty() && !a.delete_tracking.is_empty() {
        let _g = match lock_all(eng, &roots).await {
            Ok(g) => g,
            // 远程分支已经删掉，不能只报告“已取消”。
            Err(e) => return Ok(json!({"errors": [from_error(&roots[0], &e)], "deletedLocal": deleted})),
        };
        for name in &a.delete_tracking {
            let mut has = vec![];
            for root in &roots {
                // 名称列表由各仓库合并而来，其他仓库的同名分支可能毫无关系；配置中的上游不随远程分支删除而消失。
                if branch_info(eng, root, name).await?.is_some_and(|i| i.upstream.as_deref() == Some(upstream.as_str())) {
                    has.push(root.clone());
                }
            }
            if has.is_empty() {
                continue;
            }
            let r = delete_locked(eng, &has, name, true).await?;
            errors.extend(r.errors);
            deleted.extend(r.deleted.into_iter().map(|info| DeletedLocal { name: name.clone(), info }));
        }
        for root in &roots {
            eng.notify_repo_changed(root, &[RepoChangeKind::Refs, RepoChangeKind::Config], None);
        }
    }
    Ok(json!({"errors": errors, "deletedLocal": deleted}))
}

async fn delete_one(eng: &Arc<Engine>, root: &Path, full: &str) -> Result<Option<RootError>> {
    let names = remotes(eng, root).await?;
    let Some((remote, branch)) = split_remote_branch(&names, full) else {
        return Ok(Some(RootError::new(root, format!("Could not find remote by name: {full}")).reason("notFound")));
    };
    if base::is_protected(eng, branch) {
        return Ok(Some(RootError::new(root, format!("Branch '{branch}' is protected")).reason("protectedBranch")));
    }
    let spec = format!(":refs/heads/{branch}");
    let o = net::run(eng, root, remote, false, || GitCmd::new(eng, root, "push").args(["--porcelain", "--progress", remote, &spec])).await?;
    if o.ok() {
        return Ok(None);
    }
    if o.all_text().contains("remote ref does not exist") {
        // 远程上早已没有，清理本地残留的跟踪引用即可。
        let p = net::run(eng, root, remote, false, || GitCmd::new(eng, root, "remote").args(["prune", remote])).await?;
        return Ok((!p.ok()).then(|| net::root_error(root, "remote", &p)));
    }
    Ok(Some(net::root_error(root, "push", &o)))
}

#[derive(Deserialize)]
pub struct AddArgs {
    root: PathBuf,
    name: String,
    url: String,
}

async fn check_name(eng: &Arc<Engine>, root: &Path, name: &str) -> Result<()> {
    // git 用同样方式校验：远程名必须能组成合法的跟踪引用。
    if !validate_ref_name(eng, root, "refs/remotes", &format!("{name}/x")).await? {
        return Err(RpcError::invalid(format!("Invalid remote name: {name:?}")));
    }
    Ok(())
}

fn check_url(url: &str) -> Result<&str> {
    let u = url.trim();
    base::check_ref(u)?;
    Ok(u)
}

fn exists_error(mut e: RpcError) -> RpcError {
    if e.message.contains("already exists") {
        e.code = "alreadyExists".into();
    }
    e
}

const KINDS: [RepoChangeKind; 2] = [RepoChangeKind::Config, RepoChangeKind::Refs];

pub async fn add(eng: &Arc<Engine>, a: AddArgs) -> Result<()> {
    check_name(eng, &a.root, &a.name).await?;
    let url = check_url(&a.url)?;
    let _g = eng.write_lock(&a.root).await?;
    let r = GitCmd::new(eng, &a.root, "remote").args(["add", "--", &a.name, url]).run_ok().await;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r.map(|_| ()).map_err(exists_error)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditArgs {
    root: PathBuf,
    old_name: String,
    name: String,
    url: String,
}

pub async fn edit(eng: &Arc<Engine>, a: EditArgs) -> Result<()> {
    let url = check_url(&a.url)?.to_string();
    let _g = eng.write_lock(&a.root).await?;
    check_remote(eng, &a.root, &a.old_name).await?;
    if a.name != a.old_name {
        check_name(eng, &a.root, &a.name).await?;
        if remotes(eng, &a.root).await?.contains(&a.name) {
            return Err(RpcError::new("alreadyExists", format!("Remote '{}' already exists", a.name)));
        }
    }
    let old_url = config_all(eng, &a.root, &format!("remote.{}.url", a.old_name)).await?.into_iter().next();
    // 改名与改 URL 是两条命令，中途取消会留下一半，因此不可取消。
    let r = uncancellable(async {
        if a.name != a.old_name {
            rename(eng, &a.root, &a.old_name, &a.name).await?;
        }
        if old_url.as_deref() != Some(url.as_str()) {
            if let Err(e) = GitCmd::new(eng, &a.root, "remote").args(["set-url", "--", &a.name, &url]).run_ok().await {
                if a.name != a.old_name {
                    rename(eng, &a.root, &a.name, &a.old_name).await?;
                }
                return Err(e);
            }
        }
        Ok(())
    })
    .await;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r
}

async fn rename(eng: &Arc<Engine>, root: &Path, old: &str, new: &str) -> Result<()> {
    let run = |a: String, b: String| async move { GitCmd::new(eng, root, "remote").args(["rename", "--", &a, &b]).run_ok().await.map(|_| ()) };
    // 仅大小写不同时，git 在大小写不敏感的文件系统上会在改完配置后卡在引用锁上，留下损坏状态；
    // 名称互为前缀目录时同样会冲突。经由临时名称两步完成。
    let (lo, ln) = (old.to_lowercase(), new.to_lowercase());
    let nested = lo == ln || lo.starts_with(&format!("{ln}/")) || ln.starts_with(&format!("{lo}/"));
    if !nested {
        return run(old.into(), new.into()).await;
    }
    let tmp = format!("gitloom-tmp-{}", crate::util::random_id());
    run(old.into(), tmp.clone()).await?;
    if let Err(e) = run(tmp.clone(), new.into()).await {
        run(tmp, old.into()).await?;
        return Err(e);
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct RemoveArgs {
    root: PathBuf,
    name: String,
}

pub async fn remove(eng: &Arc<Engine>, a: RemoveArgs) -> Result<()> {
    let _g = eng.write_lock(&a.root).await?;
    check_remote(eng, &a.root, &a.name).await?;
    let r = GitCmd::new(eng, &a.root, "remote").args(["remove", "--", &a.name]).run_ok().await;
    eng.notify_repo_changed(&a.root, &KINDS, None);
    r.map(|_| ())
}

#[derive(Deserialize)]
pub struct CheckArgs {
    root: PathBuf,
    url: String,
}

/// 保存前试连：失败只返回原因，是否仍要保存由用户决定。
pub async fn check(eng: &Arc<Engine>, a: CheckArgs) -> Result<Value> {
    let url = check_url(&a.url)?;
    let o = net::run(eng, &a.root, url, false, || GitCmd::new(eng, &a.root, "ls-remote").args(["--", url])).await?;
    Ok(if o.ok() { json!({"ok": true}) } else { json!({"ok": false, "error": net::error(&o, "ls-remote").message}) })
}
