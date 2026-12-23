//! 本地分支的重命名、删除与恢复、上游、名称校验、比较。
use super::multi::*;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `prefix` 为 refs/heads 或 refs/tags。以 `-` 开头、HEAD 等 git 允许但会引起歧义的名称也拒绝。
pub(crate) async fn validate_ref_name(eng: &Arc<Engine>, root: &Path, prefix: &str, name: &str) -> Result<bool> {
    if base::check_ref(name).is_err() || name == "HEAD" {
        return Ok(false);
    }
    Ok(GitCmd::new(eng, root, "check-ref-format").arg(format!("{prefix}/{name}")).silent().run().await?.ok())
}

pub async fn ensure_branch_name(eng: &Arc<Engine>, roots: &[PathBuf], name: &str) -> Result<()> {
    let Some(root) = roots.first() else { return Ok(()) };
    if validate_ref_name(eng, root, "refs/heads", name).await? {
        Ok(())
    } else {
        Err(RpcError::invalid(format!("Invalid branch name: {name:?}")))
    }
}

pub async fn set_upstream_of(eng: &Arc<Engine>, root: &Path, branch: &str, upstream: Option<&str>) -> Result<()> {
    base::check_ref(branch)?;
    match upstream {
        Some(u) => {
            base::check_ref(u)?;
            GitCmd::new(eng, root, "branch").arg(format!("--set-upstream-to={u}")).arg(branch).run_ok().await?;
        }
        None => {
            let o = GitCmd::new(eng, root, "branch").args(["--unset-upstream", branch]).run().await?;
            if !o.ok() && !o.all_text().contains("no upstream information") {
                return Err(o.to_error("branch"));
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct UpstreamArgs {
    root: PathBuf,
    branch: String,
    upstream: Option<String>,
}

pub async fn set_upstream(eng: &Arc<Engine>, a: UpstreamArgs) -> Result<()> {
    let _g = eng.write_lock(&a.root).await?;
    let r = set_upstream_of(eng, &a.root, &a.branch, a.upstream.as_deref()).await;
    eng.notify_repo_changed(&a.root, &[RepoChangeKind::Refs, RepoChangeKind::Config], None);
    r
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameArgs {
    roots: Vec<PathBuf>,
    old_name: String,
    new_name: String,
    #[serde(default)]
    unset_upstream: bool,
}

pub async fn rename(eng: &Arc<Engine>, a: RenameArgs) -> Result<MultiRootResult> {
    base::check_ref(&a.old_name)?;
    ensure_branch_name(eng, &a.roots, &a.new_name).await?;
    let roots = sort_roots(&a.roots);
    let _g = lock_all(eng, &roots).await?;
    let mut r = MultiRootResult::default();
    for root in &roots {
        let prev = base::previous_head(eng, root).await?;
        // 空仓库的当前分支没有引用，但可以改名。
        let unborn = prev.hash.is_none() && prev.branch.as_deref() == Some(a.old_name.as_str());
        r.previous.push(prev);
        if !unborn && branch_info(eng, root, &a.old_name).await?.is_none() {
            r.skipped.push(root.clone());
            continue;
        }
        if unborn {
            let o = GitCmd::new(eng, root, "symbolic-ref").args(["HEAD", &format!("refs/heads/{}", a.new_name)]).run().await?;
            if !o.ok() {
                r.errors.push(from_output(root, "symbolic-ref", &o));
                break;
            }
            r.succeeded.push(root.clone());
            continue;
        }
        // 大小写不敏感的文件系统上只改大小写会被误判为重名；确认没有另一个同名分支后才强制。
        let case_only = a.old_name != a.new_name
            && a.old_name.to_lowercase() == a.new_name.to_lowercase()
            && branch_info(eng, root, &a.new_name).await?.is_none();
        let o = GitCmd::new(eng, root, "branch").args([if case_only { "-M" } else { "-m" }, "--", &a.old_name, &a.new_name]).run().await?;
        if !o.ok() {
            let e = from_output(root, "branch", &o);
            r.errors.push(if o.all_text().contains("already exists") { e.reason("alreadyExists") } else { e });
            break;
        }
        r.succeeded.push(root.clone());
        if a.unset_upstream {
            if let Err(e) = set_upstream_of(eng, root, &a.new_name, None).await {
                r.errors.push(RootError::new(root, e.message).reason("unsetUpstreamFailed"));
                break;
            }
        }
    }
    for root in &roots {
        eng.notify_repo_changed(root, &[RepoChangeKind::Head, RepoChangeKind::Refs, RepoChangeKind::Config], None);
    }
    Ok(r)
}

#[derive(Deserialize)]
pub struct DeleteArgs {
    roots: Vec<PathBuf>,
    name: String,
    force: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct Deleted {
    pub root: PathBuf,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub merged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
}

#[derive(Debug, Serialize, Default)]
pub struct DeleteResult {
    pub deleted: Vec<Deleted>,
    pub errors: Vec<RootError>,
}

pub async fn delete(eng: &Arc<Engine>, a: DeleteArgs) -> Result<DeleteResult> {
    base::check_ref(&a.name)?;
    let roots = sort_roots(&a.roots);
    let _g = lock_all(eng, &roots).await?;
    let r = delete_locked(eng, &roots, &a.name, a.force).await;
    for root in &roots {
        eng.notify_repo_changed(root, &[RepoChangeKind::Refs, RepoChangeKind::Config], None);
    }
    r
}

/// 先检查所有仓库再动手：未加 force 时任一仓库未完全合并就什么都不删。
pub async fn delete_locked(eng: &Arc<Engine>, roots: &[PathBuf], name: &str, force: bool) -> Result<DeleteResult> {
    let mut plan = vec![];
    let mut out = DeleteResult::default();
    for root in roots {
        let Some(info) = branch_info(eng, root, name).await? else { continue };
        // 与 git branch -d 相同：有上游就与上游比，否则与 HEAD 比。
        let up = match &info.upstream {
            Some(u) => ref_hash(eng, root, u).await?,
            None => None,
        };
        let (base_name, base_hash) = match up {
            Some(h) => (info.upstream_short.clone().unwrap_or_default(), Some(h)),
            None => (base::current_branch(eng, root).await?.unwrap_or_else(|| "HEAD".into()), base::head(eng, root).await?),
        };
        let commits = match &base_hash {
            Some(h) => count(eng, root, &[&info.hash, &format!("^{h}")]).await?,
            None => count(eng, root, &[&info.hash]).await?,
        };
        if commits > 0 && !force {
            // 当前分支本来就不能删，让 git 报出真正的原因。
            if base::current_branch(eng, root).await?.as_deref() != Some(name) {
                return Err(RpcError::new("notFullyMerged", format!("The branch '{name}' is not fully merged to '{base_name}'"))
                    .with(json!({"root": root, "branch": name, "base": base_name, "commits": commits})));
            }
        }
        let merged = commits == 0;
        plan.push(Deleted { root: root.clone(), hash: info.hash, upstream: info.upstream_short, merged, base: (!merged).then_some(base_name) });
    }
    if plan.is_empty() {
        for root in roots {
            out.errors.push(RootError::new(root, format!("Branch '{name}' not found")).reason("notFound"));
        }
    }
    for d in plan {
        // 是否合并已自行判断；-d 在 HEAD 尚无提交等情况下会误报。
        let o = GitCmd::new(eng, &d.root, "branch").args(["-D", "--", name]).run().await?;
        if o.ok() {
            out.deleted.push(d);
        } else {
            let t = o.all_text();
            let e = from_output(&d.root, "branch", &o);
            out.errors.push(if t.contains("used by worktree at") || t.contains("checked out at") { e.reason("checkedOut") } else { e });
            break;
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
pub struct RestoreItem {
    root: PathBuf,
    name: String,
    hash: String,
    #[serde(default)]
    upstream: Option<String>,
}
#[derive(Deserialize)]
pub struct RestoreArgs {
    items: Vec<RestoreItem>,
}

pub async fn restore(eng: &Arc<Engine>, a: RestoreArgs) -> Result<()> {
    for i in &a.items {
        ensure_branch_name(eng, std::slice::from_ref(&i.root), &i.name).await?;
        base::check_ref(&i.hash)?;
    }
    let roots: Vec<PathBuf> = a.items.iter().map(|i| i.root.clone()).collect();
    let _g = lock_all(eng, &roots).await?;
    let mut errors: Vec<RootError> = vec![];
    for i in &a.items {
        if let Err(e) = restore_one(eng, i).await {
            errors.push(from_error(&i.root, &e));
        }
        eng.notify_repo_changed(&i.root, &[RepoChangeKind::Refs, RepoChangeKind::Config], None);
    }
    if errors.is_empty() {
        return Ok(());
    }
    let msg = errors.iter().map(|e| e.message.clone()).collect::<Vec<_>>().join("\n");
    Err(RpcError::new("git", msg).with(json!({ "errors": errors })))
}

async fn restore_one(eng: &Arc<Engine>, i: &RestoreItem) -> Result<()> {
    GitCmd::new(eng, &i.root, "branch").args(["--no-track", &i.name, &i.hash]).run_ok().await?;
    let Some(u) = &i.upstream else { return Ok(()) };
    let Err(e) = set_upstream_of(eng, &i.root, &i.name, Some(u)).await else { return Ok(()) };
    // 远程分支可能已随之删除，此时 git 拒绝设置，直接写回原配置。
    let names = remotes(eng, &i.root).await?;
    let Some((remote, branch)) = split_remote_branch(&names, u) else { return Err(e) };
    for (k, v) in [("remote", remote.to_string()), ("merge", format!("refs/heads/{branch}"))] {
        GitCmd::new(eng, &i.root, "config").arg(format!("branch.{}.{k}", i.name)).arg(v).run_ok().await?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ValidateArgs {
    roots: Vec<PathBuf>,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    valid: bool,
    exists_local: Vec<PathBuf>,
    exists_remote: Vec<PathBuf>,
    prefix_conflict: Option<String>,
}

pub async fn validate_name(eng: &Arc<Engine>, a: ValidateArgs) -> Result<Validation> {
    let mut v = Validation { valid: false, exists_local: vec![], exists_remote: vec![], prefix_conflict: None };
    let Some(first) = a.roots.first() else { return Ok(v) };
    v.valid = validate_ref_name(eng, first, "refs/heads", &a.name).await?;
    if !v.valid {
        return Ok(v);
    }
    for root in &a.roots {
        let ignore_case = config_all(eng, root, "core.ignorecase").await?.last().is_some_and(|s| s.eq_ignore_ascii_case("true"));
        let fold = |s: &str| if ignore_case { s.to_lowercase() } else { s.to_string() };
        let name = fold(&a.name);
        let refs = GitCmd::new(eng, root, "for-each-ref").args(["--format=%(refname)", "refs/heads", "refs/remotes"]).silent().run_ok().await?;
        for r in refs.lines() {
            if let Some(b) = r.strip_prefix("refs/heads/") {
                let f = fold(b);
                if f == name {
                    v.exists_local.push(root.clone());
                } else if v.prefix_conflict.is_none() && (f.starts_with(&format!("{name}/")) || name.starts_with(&format!("{f}/"))) {
                    v.prefix_conflict = Some(b.to_string());
                }
            } else if r.strip_prefix("refs/remotes/").is_some_and(|b| fold(b) == name) {
                v.exists_remote.push(root.clone());
            }
        }
    }
    Ok(v)
}

#[derive(Deserialize)]
pub struct CompareArgs {
    root: PathBuf,
    a: String,
    b: String,
}

pub async fn compare(eng: &Arc<Engine>, x: CompareArgs) -> Result<Value> {
    let (root, a, b) = (&x.root, base::check_ref(&x.a)?, base::check_ref(&x.b)?);
    let (a, b) = (disambiguate(eng, root, a).await?, disambiguate(eng, root, b).await?);
    let (a, b) = (resolve(eng, root, &a).await?, resolve(eng, root, &b).await?);
    let o = GitCmd::new(eng, &x.root, "rev-list").args(["--left-right", "--count", &format!("{a}...{b}"), "--"]).silent().run_ok().await?;
    let t = o.text();
    let mut n = t.split_whitespace().map(|s| s.parse::<usize>().unwrap_or(0));
    let (l, r) = (n.next().unwrap_or(0), n.next().unwrap_or(0));
    let d = GitCmd::new(eng, &x.root, "diff").args(["--raw", "--numstat", "-z", "-M", &a, &b, "--"]).silent().run_ok().await?;
    Ok(json!({"onlyInA": l, "onlyInB": r, "files": base::parse_raw_numstat(&d.stdout)}))
}

pub async fn resolve(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<String> {
    base::rev_parse(eng, root, rev).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision: {rev}")))
}
