//! 更新项目与更新单个分支。对应 IDEA 的 GitUpdateProcess / GitMergeUpdater / GitRebaseUpdater。
use super::fetch::{run_jobs, Job};
use super::net;
use crate::base::{self, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::branch::{multi::*, update_submodules};
use crate::modules::preserve::{self, Saved};
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Method {
    Merge,
    Rebase,
}

#[derive(Debug, Serialize)]
pub struct Updated {
    pub root: PathBuf,
    pub branch: String,
    pub from: String,
    pub to: String,
    pub commits: usize,
    pub files: usize,
}
#[derive(Debug, Serialize)]
pub struct Skipped {
    pub root: PathBuf,
    pub reason: &'static str,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotRestored {
    pub root: PathBuf,
    pub saved_as: &'static str,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub updated: Vec<Updated>,
    pub up_to_date: Vec<PathBuf>,
    pub skipped: Vec<Skipped>,
    pub conflicts: Vec<PathBuf>,
    pub errors: Vec<RootError>,
    pub restore_conflicts: Vec<RestoreConflict>,
    /// 更新停在冲突处，保存的本地改动暂不恢复。
    pub not_restored: Vec<NotRestored>,
    pub pending_commit: Vec<PathBuf>,
    /// 停在冲突处的仓库将收到的提交区间，解决后由前端并入结果。
    pub conflict_ranges: Vec<Updated>,
}

pub const KINDS: [RepoChangeKind; 6] =
    [RepoChangeKind::Head, RepoChangeKind::Refs, RepoChangeKind::Index, RepoChangeKind::Worktree, RepoChangeKind::State, RepoChangeKind::Stash];

/// 不能开始更新的原因：有进行中的操作或未合并文件。
pub async fn blocked(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let st = base::repo_state(eng, root).await?;
    let busy = !matches!(st, RepoState::Normal | RepoState::Detached | RepoState::Bisecting);
    Ok(busy || !base::unmerged_files(eng, root).await?.is_empty())
}

#[derive(Debug, Clone)]
struct Tracked {
    root: PathBuf,
    branch: String,
    remote: String,
    /// refs/remotes/origin/main
    upstream: String,
}

enum Resolved {
    Ready(Tracked),
    Skip(&'static str),
    /// 游离的子模块，由父仓库更新：(父仓库, 父仓库内的路径)。
    Submodule(PathBuf, String),
}

async fn resolve(eng: &Arc<Engine>, root: &Path, known: &[PathBuf], explicit: Option<&(String, String)>) -> Result<Resolved> {
    let Some(branch) = base::current_branch(eng, root).await? else {
        if explicit.is_none() {
            if let Some((parent, path)) = superproject(eng, root).await? {
                if let Some(p) = known.iter().find(|k| same_path(k, &parent)) {
                    return Ok(Resolved::Submodule(p.clone(), path));
                }
            }
        }
        return Ok(Resolved::Skip("detached"));
    };
    if let Some((remote, b)) = explicit {
        return Ok(Resolved::Ready(Tracked { root: root.into(), branch, remote: remote.clone(), upstream: format!("refs/remotes/{remote}/{b}") }));
    }
    let info = match branch_info(eng, root, &branch).await? {
        Some(i) => i,
        None => unborn_info(eng, root, &branch).await?,
    };
    // 上游是本地分支时 IDEA 视为没有跟踪分支。
    let Some((remote, _)) = info.tracked() else { return Ok(Resolved::Skip("noUpstream")) };
    let remote = remote.to_string();
    let Some(upstream) = info.upstream else { return Ok(Resolved::Skip("noUpstream")) };
    Ok(Resolved::Ready(Tracked { root: root.into(), branch, remote, upstream }))
}

/// 空仓库的当前分支还没有引用，for-each-ref 看不到，上游只能从配置读。
async fn unborn_info(eng: &Arc<Engine>, root: &Path, branch: &str) -> Result<BranchInfo> {
    let get = |k: &'static str| async move { config_all(eng, root, &format!("branch.{branch}.{k}")).await.map(|v| v.into_iter().last()) };
    let (Some(remote), Some(merge)) = (get("remote").await?, get("merge").await?) else { return Ok(BranchInfo::default()) };
    let upstream = merge.strip_prefix("refs/heads/").map(|b| format!("refs/remotes/{remote}/{b}"));
    Ok(BranchInfo { upstream, remote: Some(remote), remote_ref: Some(merge), ..Default::default() })
}

async fn superproject(eng: &Arc<Engine>, root: &Path) -> Result<Option<(PathBuf, String)>> {
    let o = GitCmd::new(eng, root, "rev-parse").arg("--show-superproject-working-tree").silent().run().await?;
    let t = o.text();
    let t = t.trim_end_matches(['\n', '\r']);
    if !o.ok() || t.is_empty() {
        return Ok(None);
    }
    let parent = PathBuf::from(t);
    let (Ok(p), Ok(r)) = (std::fs::canonicalize(&parent), std::fs::canonicalize(root)) else { return Ok(None) };
    let Ok(rel) = r.strip_prefix(&p) else { return Ok(None) };
    let rel = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
    Ok(Some((parent, rel)))
}

pub struct Request {
    pub roots: Vec<PathBuf>,
    /// 项目中的全部仓库，用来寻找游离子模块的父仓库。
    pub known: Vec<PathBuf>,
    pub method: Method,
    /// Pull 对话框指定的 (远程, 分支)，替代上游。
    pub explicit: Option<(String, String)>,
    /// 只更新这个分支；抓取期间切到别的分支就不再继续。
    pub branch: Option<String>,
}

/// 流程：检查 → fetch（不持锁）→ 重新解析 → 保存 → 逐仓库更新 → 恢复。
pub async fn run(eng: &Arc<Engine>, req: Request) -> Result<UpdateResult> {
    let mut res = UpdateResult::default();
    let roots = sort_roots(&req.roots);
    for root in &roots {
        if blocked(eng, root).await? {
            res.skipped.push(Skipped { root: root.clone(), reason: "operationInProgress" });
        }
    }
    // 任一仓库有未完成的操作时整个更新都不开始，避免仓库间不同步。
    if !res.skipped.is_empty() {
        return Ok(res);
    }
    // 指定了远程分支时，它只是为当时所在的分支选的。
    let mut started: HashMap<PathBuf, Option<String>> = HashMap::new();
    if req.branch.is_some() || req.explicit.is_some() {
        for root in &roots {
            let b = match &req.branch {
                Some(b) => Some(b.clone()),
                None => base::current_branch(eng, root).await?,
            };
            started.insert(root.clone(), b);
        }
    }
    let mut jobs: Vec<Job> = vec![];
    for root in &roots {
        if let Resolved::Ready(t) = resolve(eng, root, &req.known, req.explicit.as_ref()).await? {
            // 选中的分支可能不在远程配置的抓取范围内（single-branch 克隆等），须明确指出。
            let refspec = req.explicit.as_ref().map(|(_, b)| format!("+refs/heads/{b}:{}", t.upstream));
            jobs.push(Job { refspec, ..Job::new(root, &t.remote) });
        }
    }
    let fetched = run_jobs(eng, &jobs, false).await;
    for j in &jobs {
        eng.notify_repo_changed(&j.root, &[RepoChangeKind::Refs], None);
    }
    for (j, r) in jobs.iter().zip(fetched?) {
        match r {
            Ok(o) if o.ok() => {}
            Ok(o) => {
                let e = net::root_error(&j.root, "fetch", &o);
                res.errors.push(if o.all_text().contains("couldn't find remote ref") { e.reason("invalidRef") } else { e });
            }
            Err(e) => res.errors.push(from_error(&j.root, &e)),
        }
    }
    if !res.errors.is_empty() {
        return Ok(res);
    }

    // 子模块更新在父仓库里执行，父仓库即使不在更新范围内也要加锁。
    let mut locked = roots.clone();
    for root in &roots {
        if let Resolved::Submodule(p, _) = resolve(eng, root, &req.known, req.explicit.as_ref()).await? {
            locked.push(p);
        }
    }
    let _g = lock_all(eng, &locked).await?;
    let r = Box::pin(apply(eng, &req, &roots, &started, &mut res)).await;
    for root in locked.iter().collect::<HashSet<_>>() {
        eng.notify_repo_changed(root, &KINDS, None);
    }
    match r {
        Err(e) if e.is_canceled() && (!res.updated.is_empty() || !res.restore_conflicts.is_empty() || !res.not_restored.is_empty() || !res.errors.is_empty()) => {
            // 已有仓库完成更新，不能只报告“已取消”。
            res.errors.push(from_error(&roots[0], &e));
            Ok(res)
        }
        Err(e) => Err(e),
        Ok(()) => Ok(res),
    }
}

async fn apply(eng: &Arc<Engine>, req: &Request, roots: &[PathBuf], started: &HashMap<PathBuf, Option<String>>, res: &mut UpdateResult) -> Result<()> {
    let mut plan = vec![];
    let mut subs = vec![];
    for root in roots {
        // fetch 期间用户可能切换了分支、开始了合并，或远程分支已被清理。
        if blocked(eng, root).await? {
            res.skipped.push(Skipped { root: root.clone(), reason: "operationInProgress" });
            continue;
        }
        if let Some(b) = started.get(root) {
            if base::current_branch(eng, root).await? != *b {
                res.skipped.push(Skipped { root: root.clone(), reason: "branchChanged" });
                continue;
            }
        }
        match resolve(eng, root, &req.known, req.explicit.as_ref()).await? {
            Resolved::Skip(reason) => res.skipped.push(Skipped { root: root.clone(), reason }),
            Resolved::Submodule(p, path) => subs.push((root.clone(), p, path)),
            Resolved::Ready(t) => {
                if ref_hash(eng, root, &t.upstream).await?.is_none() {
                    if req.explicit.is_some() {
                        res.errors.push(RootError::new(root, format!("Remote branch not found: {}", t.upstream)).reason("invalidRef"));
                    } else {
                        res.skipped.push(Skipped { root: root.clone(), reason: "upstreamGone" });
                    }
                    continue;
                }
                let has_head = base::head(eng, root).await?.is_some();
                if has_head && count(eng, root, &["-1", &t.upstream, "^HEAD"]).await? == 0 {
                    res.up_to_date.push(root.clone());
                    continue;
                }
                plan.push(t);
            }
        }
    }

    let mut todo = vec![];
    for t in plan {
        let from = merge_base(eng, &t).await?;
        // 有本地改动又要变基时先试快进：成功就不必保存改动。
        if req.method == Method::Rebase && base::has_local_changes(eng, &t.root).await? {
            let up = merge_name(eng, &t).await?;
            if GitCmd::new(eng, &t.root, "merge").args(["--ff-only", "--no-stat", &up]).run().await?.ok() {
                record_updated(eng, &t, from, res).await?;
                continue;
            }
        }
        todo.push((t, from));
    }

    // 逐仓库分别保存，这样个别仓库停在冲突时其余仓库仍可恢复。
    let mut saved: Vec<(PathBuf, Vec<Saved>)> = vec![];
    let mut to_save = vec![];
    for (t, _) in &todo {
        if save_needed(eng, t, req.method).await {
            to_save.push(t.root.clone());
        }
    }
    for (root, _, _) in &subs {
        if base::has_local_changes(eng, root).await? {
            to_save.push(root.clone());
        }
    }
    for root in to_save {
        match uncancellable(preserve::save(eng, std::slice::from_ref(&root), "update")).await {
            Ok(s) => saved.push((root, s)),
            Err(e) => {
                res.errors.push(RootError::save_failed(&root, &e));
                for (_, s) in saved {
                    restore_all(eng, s, &mut res.restore_conflicts, &mut res.errors).await;
                }
                return Ok(());
            }
        }
    }

    let mut outcome = Ok(());
    for (t, from) in todo {
        if let Err(e) = Box::pin(update_one(eng, &t, from, req.method, res)).await {
            if e.is_canceled() {
                outcome = Err(e);
                break;
            }
            res.errors.push(from_error(&t.root, &e));
        }
    }
    if outcome.is_ok() {
        for (root, parent, path) in &subs {
            // 父模块自己也是游离子模块时，会由更上层递归更新。
            if subs.iter().any(|s| s.0 == *parent) {
                continue;
            }
            if let Err(e) = Box::pin(update_submodule(eng, root, parent, path, res)).await {
                if e.is_canceled() {
                    outcome = Err(e);
                    break;
                }
                res.errors.push(from_error(root, &e));
            }
        }
    }

    for (root, s) in saved {
        if uncancellable(blocked(eng, &root)).await.unwrap_or(true) {
            res.not_restored.extend(s.iter().map(|x| NotRestored { root: root.clone(), saved_as: saved_as(x) }));
            // 冲突解决后由 rebase.continue / rewrite.restoreSaved 恢复。记不下来不影响结果：
            // 改动仍在 stash/shelf 中，且已列入 not_restored。
            let _ = crate::modules::rewrite::remember(&root, if req.method == Method::Rebase { "rebase" } else { "merge" }, s);
        } else {
            restore_all(eng, s, &mut res.restore_conflicts, &mut res.errors).await;
        }
    }
    outcome
}

/// 变基只要有改动就保存；合并仅在有暂存改动或改动与传入文件重叠时保存。检查出错按需要保存处理。
async fn save_needed(eng: &Arc<Engine>, t: &Tracked, method: Method) -> bool {
    let check = async {
        let changed = changed_files(eng, &t.root).await?;
        if changed.is_empty() {
            return Ok(false);
        }
        if method == Method::Rebase {
            return Ok(true);
        }
        let staged = GitCmd::new(eng, &t.root, "diff").args(["--cached", "--quiet", "--ignore-submodules=dirty"]).silent().run().await?;
        if !staged.ok() {
            return Ok(true);
        }
        let incoming: HashSet<String> = diff_names(eng, &t.root, "HEAD", &t.upstream).await?.into_iter().collect();
        Ok::<_, RpcError>(changed.iter().any(|f| incoming.contains(f)))
    };
    check.await.unwrap_or(true)
}

/// 尚无共同祖先（空仓库）时为空串。
async fn merge_base(eng: &Arc<Engine>, t: &Tracked) -> Result<String> {
    let o = GitCmd::new(eng, &t.root, "merge-base").args(["HEAD", &t.upstream]).silent().run().await?;
    Ok(if o.ok() { o.text().trim().to_string() } else { String::new() })
}

/// 合并提交的默认消息取自这里给出的名称，优先用 origin/main；有同名本地分支或标签时才用全名。
async fn merge_name(eng: &Arc<Engine>, t: &Tracked) -> Result<String> {
    let short = t.upstream.strip_prefix("refs/remotes/").unwrap_or(&t.upstream);
    for p in ["refs/heads/", "refs/tags/"] {
        if ref_hash(eng, &t.root, &format!("{p}{short}")).await?.is_some() {
            return Ok(t.upstream.clone());
        }
    }
    Ok(short.to_string())
}

async fn record_updated(eng: &Arc<Engine>, t: &Tracked, from: String, res: &mut UpdateResult) -> Result<()> {
    let to = merge_base(eng, t).await?;
    let u = range_stats(eng, &t.root, &t.branch, from, to).await?;
    res.updated.push(u);
    Ok(())
}

pub async fn range_stats(eng: &Arc<Engine>, root: &Path, branch: &str, from: String, to: String) -> Result<Updated> {
    let (commits, files) = if from.is_empty() {
        (count(eng, root, &[&to]).await?, diff_names(eng, root, base::EMPTY_TREE, &to).await?.len())
    } else {
        (count(eng, root, &[&to, &format!("^{from}")]).await?, diff_names(eng, root, &from, &to).await?.len())
    };
    Ok(Updated { root: root.into(), branch: branch.into(), from, to, commits, files })
}

async fn update_one(eng: &Arc<Engine>, t: &Tracked, from: String, method: Method, res: &mut UpdateResult) -> Result<()> {
    let up = merge_name(eng, t).await?;
    // 空仓库没有可变基的提交，直接快进到上游。
    let method = if base::head(eng, &t.root).await?.is_none() { Method::Merge } else { method };
    let (cmd, args): (&str, &[&str]) = match method {
        Method::Merge => ("merge", &["--no-stat", "-v"]),
        Method::Rebase => ("rebase", &[]),
    };
    let o = match GitCmd::new(eng, &t.root, cmd).args(args.iter().copied()).arg(&up).run().await {
        Ok(o) => o,
        Err(e) => {
            if e.is_canceled() {
                uncancellable(abort(eng, &t.root, method)).await;
            }
            return Err(e);
        }
    };
    if o.ok() {
        return record_updated(eng, t, from, res).await;
    }
    record_failure(eng, &t.root, cmd, &o, res).await?;
    if res.conflicts.last() == Some(&t.root) {
        let to = ref_hash(eng, &t.root, &t.upstream).await?.unwrap_or_default();
        res.conflict_ranges.push(range_stats(eng, &t.root, &t.branch, from, to).await?);
    }
    Ok(())
}

/// 归类合并/变基/拉取失败的原因。
pub async fn record_failure(eng: &Arc<Engine>, root: &Path, cmd: &str, o: &GitOutput, res: &mut UpdateResult) -> Result<()> {
    if !base::unmerged_files(eng, root).await?.is_empty() {
        res.conflicts.push(root.to_path_buf());
        return Ok(());
    }
    let mut e = net::root_error(root, cmd, o);
    match base::classify(o) {
        Failure::LocalChanges(f) => {
            e = e.reason("localChanges");
            e.files = Some(f);
        }
        Failure::Untracked(f) => {
            e = e.reason("untracked");
            e.files = Some(f);
        }
        _ => {}
    }
    res.errors.push(e);
    Ok(())
}

/// 取消后恢复到更新前的状态。
async fn abort(eng: &Arc<Engine>, root: &Path, method: Method) {
    let st = base::repo_state(eng, root).await;
    let c = match method {
        Method::Merge => GitCmd::new(eng, root, "reset").arg("--merge"),
        Method::Rebase if matches!(st, Ok(RepoState::Rebasing)) => GitCmd::new(eng, root, "rebase").arg("--abort"),
        Method::Rebase => return,
    };
    let _ = c.run().await;
}

async fn update_submodule(eng: &Arc<Engine>, root: &Path, parent: &Path, path: &str, res: &mut UpdateResult) -> Result<()> {
    let from = base::head(eng, root).await?.unwrap_or_default();
    let o = update_submodules(eng, parent, false, true, &[path.to_string()]).await?;
    if !o.ok() {
        return record_failure(eng, root, "submodule", &o, res).await;
    }
    let to = base::head(eng, root).await?.unwrap_or_default();
    if from == to {
        res.up_to_date.push(root.into());
    } else {
        let u = range_stats(eng, root, "", from, to).await?;
        res.updated.push(u);
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct UpdateArgs {
    project: String,
    #[serde(default)]
    roots: Option<Vec<PathBuf>>,
    method: Method,
}

pub async fn update_project(eng: &Arc<Engine>, a: UpdateArgs) -> Result<UpdateResult> {
    let known = eng.project(&a.project)?.roots.read().clone();
    Box::pin(run(eng, Request { roots: a.roots.unwrap_or_else(|| known.clone()), known, method: a.method, explicit: None, branch: None })).await
}

#[derive(Deserialize)]
pub struct UpdateBranchArgs {
    root: PathBuf,
    branch: String,
}

/// 当前分支走完整更新流程；其他分支只允许快进。
pub async fn update_branch(eng: &Arc<Engine>, a: UpdateBranchArgs) -> Result<UpdateResult> {
    let root = &a.root;
    base::check_ref(&a.branch)?;
    if base::current_branch(eng, root).await?.as_deref() == Some(a.branch.as_str()) {
        let method = if eng.settings.get().git.update_method == "rebase" { Method::Rebase } else { Method::Merge };
        return Box::pin(run(eng, Request { roots: vec![root.clone()], known: vec![root.clone()], method, explicit: None, branch: Some(a.branch.clone()) })).await;
    }
    let mut res = UpdateResult::default();
    let info = branch_info(eng, root, &a.branch).await?.ok_or_else(|| RpcError::not_found(format!("Branch '{}' not found", a.branch)))?;
    let (Some((remote, _)), Some(remote_ref)) = (info.tracked(), &info.remote_ref) else {
        res.skipped.push(Skipped { root: root.clone(), reason: "noUpstream" });
        return Ok(res);
    };
    let job = Job { refspec: Some(format!("{remote_ref}:refs/heads/{}", a.branch)), ..Job::new(root, remote) };
    let r = run_jobs(eng, &[job], false).await;
    eng.notify_repo_changed(root, &[RepoChangeKind::Refs], None);
    let o = r?.remove(0)?;
    if !o.ok() {
        let t = o.all_text();
        if t.contains("couldn't find remote ref") {
            res.skipped.push(Skipped { root: root.clone(), reason: "upstreamGone" });
            return Ok(res);
        }
        let e = net::root_error(root, "fetch", &o);
        res.errors.push(if t.contains("non-fast-forward") {
            e.reason("rejectedNoFf")
        } else if t.contains("refusing to fetch into") {
            e.reason("checkedOut")
        } else {
            e
        });
        return Ok(res);
    }
    let to = branch_info(eng, root, &a.branch).await?.map(|b| b.hash).unwrap_or_default();
    if to == info.hash {
        res.up_to_date.push(root.clone());
    } else {
        res.updated.push(range_stats(eng, root, &a.branch, info.hash, to).await?);
    }
    Ok(res)
}

#[derive(Deserialize)]
pub struct RebaseCheckArgs {
    roots: Vec<PathBuf>,
}
#[derive(Serialize)]
pub struct Published {
    root: PathBuf,
    /// 受保护的远程分支，例如 origin/main。
    branch: String,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RebaseCheck {
    merge_commits: Vec<PathBuf>,
    published: Vec<Published>,
}

/// 变基方式更新前的两项风险：会重做解决过冲突的合并提交；会改写已推送到受保护分支的提交。
pub async fn rebase_check(eng: &Arc<Engine>, a: RebaseCheckArgs) -> Result<RebaseCheck> {
    let mut out = RebaseCheck::default();
    for root in sort_roots(&a.roots) {
        let Some(b) = base::current_branch(eng, &root).await? else { continue };
        let Some(info) = branch_info(eng, &root, &b).await? else { continue };
        let Some(up) = info.upstream.clone().filter(|_| info.tracked().is_some()) else { continue };
        if ref_hash(eng, &root, &up).await?.is_none() {
            continue;
        }
        let not_up = format!("^{up}");
        let total = count(eng, &root, &["HEAD", &not_up]).await?;
        if total == 0 {
            continue;
        }
        let o = GitCmd::new(eng, &root, "log").args(["--merges", "-c", "--name-only", "--format=", "HEAD", &not_up, "--"]).silent().run_ok().await?;
        if !o.text().trim().is_empty() {
            out.merge_commits.push(root.clone());
        }
        let names = remotes(eng, &root).await?;
        let refs = GitCmd::new(eng, &root, "for-each-ref").args(["--format=%(refname:lstrip=2)", "refs/remotes"]).silent().run_ok().await?;
        for full in refs.lines() {
            let Some((_, short)) = split_remote_branch(&names, &full) else { continue };
            if short == "HEAD" || !base::is_protected(eng, short) {
                continue;
            }
            if count(eng, &root, &["HEAD", &not_up, &format!("^refs/remotes/{full}")]).await? < total {
                out.published.push(Published { root: root.clone(), branch: full });
                break;
            }
        }
    }
    Ok(out)
}
