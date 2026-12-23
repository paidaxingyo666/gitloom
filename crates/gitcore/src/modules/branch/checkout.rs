//! 检出、新建分支与多仓库回滚。对应 IDEA 的 GitCheckoutOperation / GitCreateBranchOperation。
use super::local::{ensure_branch_name, set_upstream_of};
use super::multi::*;
use crate::base::{self, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::changes::rollback::{endangered, Source};
use crate::modules::preserve;
use crate::types::*;
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Normal,
    Smart,
    Force,
}

const KINDS: [RepoChangeKind; 6] =
    [RepoChangeKind::Head, RepoChangeKind::Refs, RepoChangeKind::Index, RepoChangeKind::Worktree, RepoChangeKind::Stash, RepoChangeKind::Config];

fn notify(eng: &Engine, roots: &[PathBuf]) {
    for r in roots {
        eng.notify_repo_changed(r, &KINDS, None);
    }
}

struct Spec {
    /// 缺省为当前 HEAD；空仓库里不能写出 HEAD。
    target: Option<String>,
    new_branch: Option<String>,
    reset: bool,
    no_track: bool,
    upstream: Option<String>,
    /// 普通检出时，没有该引用的仓库只是跳过。
    must_exist: bool,
}

impl Spec {
    async fn run(&self, eng: &Arc<Engine>, root: &Path) -> Result<GitOutput> {
        let mut c = GitCmd::new(eng, root, "checkout").arg("--progress");
        if let Some(n) = &self.new_branch {
            c = c.arg_if(self.no_track, "--no-track").arg(if self.reset { "-B" } else { "-b" }).arg(n);
        }
        match &self.target {
            Some(t) if self.new_branch.is_some() => c = c.arg(disambiguate(eng, root, t).await?),
            Some(t) => c = c.arg(t),
            None => {}
        }
        c.arg("--").run().await
    }
}

#[derive(Default)]
struct Attempt {
    /// 遇到问题，不再处理后面的仓库。
    stop: bool,
    canceled: bool,
}

/// 对所有仓库依次执行。调用者持有写锁。
async fn run_all(eng: &Arc<Engine>, spec: &Spec, roots: &[PathBuf], mode: Mode) -> Result<MultiRootResult> {
    let mut r = MultiRootResult::default();
    for root in roots {
        r.previous.push(base::previous_head(eng, root).await?);
    }
    let mut queue: VecDeque<PathBuf> = roots.iter().cloned().collect();
    let mut st = Attempt::default();
    while let Some(root) = queue.pop_front() {
        let o = match spec.run(eng, &root).await {
            Ok(o) => o,
            Err(e) => {
                record_error(&mut r, &mut st, &root, &e);
                break;
            }
        };
        if !o.ok() && matches!(base::classify(&o), Failure::LocalChanges(_)) && !(mode == Mode::Force && blocked_by_untracked(&o).is_some()) {
            let Failure::LocalChanges(files) = base::classify(&o) else { unreachable!() };
            // 一次性找出其余仓库里同样会冲突的，避免前端反复询问。
            let mut conflicting = vec![RootFiles { root, files }];
            for other in &queue {
                let files = predict(eng, other, spec.target.as_deref()).await;
                if !files.is_empty() {
                    conflicting.push(RootFiles { root: other.clone(), files });
                }
            }
            if mode == Mode::Normal {
                r.local_changes = conflicting;
                break;
            }
            queue.retain(|q| !conflicting.iter().any(|c| c.root == *q));
            if mode == Mode::Smart {
                smart(eng, spec, &conflicting, &mut r, &mut st).await;
            } else {
                for c in conflicting {
                    match force(eng, spec, &c.root, c.files).await {
                        Ok(Forced::Ran(o)) => record(eng, spec, &c.root, &o, &mut r, &mut st).await,
                        Ok(Forced::Untracked(files)) => {
                            r.untracked.push(RootFiles { root: c.root.clone(), files });
                            st.stop = true;
                        }
                        Err(e) => record_error(&mut r, &mut st, &c.root, &e),
                    }
                    if st.stop {
                        break;
                    }
                }
            }
        } else {
            record(eng, spec, &root, &o, &mut r, &mut st).await;
        }
        if st.stop {
            break;
        }
    }
    if st.canceled && r.succeeded.is_empty() && r.restore_conflicts.is_empty() && r.errors.iter().all(|e| e.reason.as_deref() == Some("canceled")) {
        return Err(RpcError::canceled());
    }
    Ok(r)
}

fn record_error(r: &mut MultiRootResult, st: &mut Attempt, root: &Path, e: &RpcError) {
    st.stop = true;
    st.canceled |= e.is_canceled();
    r.errors.push(from_error(root, e));
}

async fn record(eng: &Arc<Engine>, spec: &Spec, root: &Path, o: &GitOutput, r: &mut MultiRootResult, st: &mut Attempt) {
    if o.ok() {
        r.succeeded.push(root.to_path_buf());
        if let (Some(n), Some(u)) = (&spec.new_branch, &spec.upstream) {
            // 分支已经建好，设置上游失败只作为附带错误报告。
            if let Err(e) = set_upstream_of(eng, root, n, Some(u)).await {
                r.errors.push(RootError::new(root, e.message).reason("upstreamFailed"));
            }
        }
        return;
    }
    if let Some(files) = blocked_by_untracked(o) {
        r.untracked.push(RootFiles { root: root.to_path_buf(), files });
    } else {
        match base::classify(o) {
            Failure::LocalChanges(files) => r.local_changes.push(RootFiles { root: root.to_path_buf(), files }),
            Failure::Unmerged => r.unmerged.push(root.to_path_buf()),
            Failure::InvalidRef if !spec.must_exist => {
                r.skipped.push(root.to_path_buf());
                return;
            }
            f => r.errors.push(describe(root, "checkout", o, &f)),
        }
    }
    st.stop = true;
}

fn describe(root: &Path, cmd: &str, o: &GitOutput, f: &Failure) -> RootError {
    let e = from_output(root, cmd, o);
    let t = o.all_text();
    if *f == Failure::InvalidRef {
        e.reason("invalidRef")
    } else if t.contains("already exists") {
        e.reason("alreadyExists")
    } else if t.contains("used by worktree at") || t.contains("already checked out at") || t.contains("checked out at") {
        e.reason("checkedOut")
    } else {
        e
    }
}

/// git 会同时报告两类冲突，这里只取未版本文件那部分。
fn blocked_by_untracked(o: &GitOutput) -> Option<Vec<String>> {
    if o.ok() || !o.all_text().contains("untracked working tree file") {
        return None;
    }
    let mut only = o.clone();
    only.stderr = only.stderr.replace("Your local changes to the following files", "");
    match base::classify(&only) {
        Failure::Untracked(f) => Some(f),
        _ => None,
    }
}

async fn predict(eng: &Arc<Engine>, root: &Path, target: Option<&str>) -> Vec<String> {
    let Some(t) = target else { return vec![] };
    // 预测只用于减少询问，失败时交给真正的检出去报告。
    let (Ok(changed), Ok(diff)) = (changed_files(eng, root).await, diff_names(eng, root, "HEAD", t).await) else { return vec![] };
    let diff: HashSet<String> = diff.into_iter().collect();
    changed.into_iter().filter(|f| diff.contains(f)).collect()
}

async fn smart(eng: &Arc<Engine>, spec: &Spec, conflicting: &[RootFiles], r: &mut MultiRootResult, st: &mut Attempt) {
    let roots: Vec<PathBuf> = conflicting.iter().map(|c| c.root.clone()).collect();
    let saved = match uncancellable(preserve::save(eng, &roots, "checkout")).await {
        Ok(s) => s,
        Err(e) => {
            r.errors.push(RootError::save_failed(&roots[0], &e));
            st.stop = true;
            return;
        }
    };
    for root in &roots {
        match spec.run(eng, root).await {
            Ok(o) => record(eng, spec, root, &o, r, st).await,
            Err(e) => record_error(r, st, root, &e),
        }
        if st.stop {
            break;
        }
    }
    restore_all(eng, saved, &mut r.restore_conflicts, &mut r.errors).await;
}

enum Forced {
    Ran(GitOutput),
    /// 丢弃改动会连带清掉这些未跟踪文件，没有执行。
    Untracked(Vec<String>),
}

/// 只丢弃与目标冲突的那些文件的改动，再检出。`git checkout --force` 会连无关改动与未版本文件一起覆盖。
/// 检出仍失败时把这些文件恢复原样。
async fn force(eng: &Arc<Engine>, spec: &Spec, root: &Path, mut files: Vec<String>) -> Result<Forced> {
    let snap = GitCmd::new(eng, root, "stash").arg("create").silent().run_ok().await?.text().trim().to_string();
    if snap.is_empty() {
        return Err(RpcError::internal("Cannot snapshot local changes"));
    }
    let mut dropped: Vec<String> = vec![];
    let res = async {
        loop {
            // 快照不含未跟踪文件；改动列表也只说到受版本控制的文件，用户并不知道它们会消失。
            let lost = endangered(eng, root, &files, Source::Tree("HEAD"), true).await;
            if !matches!(&lost, Ok(l) if l.is_empty()) {
                // 这些文件还没动过，不能参与下面的恢复：恢复同样会清掉占着位置的内容。
                files.clear();
                return lost.map(Forced::Untracked);
            }
            restore_paths(eng, root, "HEAD", &["--staged", "--worktree"], &files).await?;
            dropped.append(&mut files);
            let o = spec.run(eng, root).await?;
            match base::classify(&o) {
                Failure::LocalChanges(more) if !o.ok() && more.iter().any(|f| !dropped.contains(f)) => files = more,
                _ => return Ok(Forced::Ran(o)),
            }
        }
    }
    .await;
    if !matches!(&res, Ok(Forced::Ran(o)) if o.ok()) {
        dropped.append(&mut files);
        uncancellable(async {
            restore_paths(eng, root, &format!("{snap}^2"), &["--staged"], &dropped).await?;
            restore_paths(eng, root, &snap, &["--worktree"], &dropped).await
        })
        .await?;
    }
    res
}

async fn restore_paths(eng: &Arc<Engine>, root: &Path, source: &str, what: &[&str], files: &[String]) -> Result<()> {
    // 逐个加入 pathspec 可能因某路径在 source 与索引里都不存在而整体失败，先过滤。
    let mut known: HashSet<String> = HashSet::new();
    for args in [vec!["ls-tree", "-r", "--name-only", "-z", source], vec!["ls-files", "-z"]] {
        let o = GitCmd::new(eng, root, args[0]).args(args[1..].iter().copied()).silent().run_ok().await?;
        known.extend(base::split_z(&o.stdout));
    }
    let list: Vec<&str> = files.iter().filter(|f| known.contains(*f)).map(|s| s.as_str()).collect();
    if list.is_empty() {
        return Ok(());
    }
    GitCmd::new(eng, root, "restore")
        .arg(format!("--source={source}"))
        .args(what.iter().copied())
        .args(["--pathspec-from-file=-", "--pathspec-file-nul"])
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(list.join("\0"))
        .run_ok()
        .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutArgs {
    roots: Vec<PathBuf>,
    #[serde(rename = "ref")]
    reference: String,
    #[serde(default)]
    detach: bool,
    mode: Mode,
}

pub async fn checkout(eng: &Arc<Engine>, a: CheckoutArgs) -> Result<MultiRootResult> {
    base::check_ref(&a.reference)?;
    let mut target = a.reference.clone();
    if a.detach {
        target.push_str("^0");
    } else if let Some(b) = target.strip_prefix("refs/heads/") {
        // 用全名检出本地分支会进入游离状态。
        target = b.to_string();
    }
    let roots = sort_roots(&a.roots);
    let _g = lock_all(eng, &roots).await?;
    let spec = Spec { target: Some(target), new_branch: None, reset: false, no_track: false, upstream: None, must_exist: false };
    let r = Box::pin(run_all(eng, &spec, &roots, a.mode)).await;
    notify(eng, &roots);
    r
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TrackArg {
    Name(String),
    Flag(bool),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateArgs {
    roots: Vec<PathBuf>,
    name: String,
    #[serde(default)]
    start: Option<String>,
    checkout: bool,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    track: Option<TrackArg>,
    mode: Mode,
}

#[derive(Clone)]
struct Overwritten {
    hash: String,
    upstream: Option<String>,
}

/// 本次会话里由 branch.create 建立的分支。回滚只处理登记过的，
/// 避免误删原本就存在、导致新建失败的同名分支。
#[derive(Default)]
struct Created(Mutex<HashMap<(PathBuf, String), CreatedBranch>>);

#[derive(Clone)]
struct CreatedBranch {
    /// 建好时的提交；之后分支有了新提交就不能再回滚。
    hash: Option<String>,
    old: Option<Overwritten>,
}

pub async fn create(eng: &Arc<Engine>, a: CreateArgs) -> Result<MultiRootResult> {
    ensure_branch_name(eng, &a.roots, &a.name).await?;
    if let Some(s) = &a.start {
        base::check_ref(s)?;
    }
    let (no_track, upstream) = match a.track {
        None | Some(TrackArg::Flag(true)) => (false, None),
        Some(TrackArg::Flag(false)) => (true, None),
        Some(TrackArg::Name(n)) => {
            base::check_ref(&n)?;
            (true, Some(n))
        }
    };
    let roots = sort_roots(&a.roots);
    let _g = lock_all(eng, &roots).await?;
    let mut old = HashMap::new();
    for root in &roots {
        if let Some(u) = &upstream {
            // 先确认上游存在，避免建好分支后才发现无法设置。
            if base::rev_parse(eng, root, u).await?.is_none() {
                let mut r = MultiRootResult::default();
                r.errors.push(RootError::new(root, format!("Upstream branch not found: {u}")).reason("invalidRef"));
                return Ok(r);
            }
        }
        if let Some(b) = branch_info(eng, root, &a.name).await? {
            old.insert(root.clone(), Overwritten { hash: b.hash, upstream: b.upstream_short });
        }
    }
    let r = create_locked(eng, &a.name, a.start, a.checkout, a.overwrite, no_track, upstream, &roots, a.mode).await;
    if let Ok(r) = &r {
        for s in &r.succeeded {
            // 分支已经建好，读不到位置时留空，回滚会因对不上而拒绝。
            let hash = uncancellable(branch_info(eng, s, &a.name)).await.ok().flatten().map(|b| b.hash);
            let made = CreatedBranch { hash, old: old.get(s).cloned() };
            eng.state.get::<Created>().0.lock().insert((s.clone(), a.name.clone()), made);
        }
    }
    notify(eng, &roots);
    r
}

#[allow(clippy::too_many_arguments)]
async fn create_locked(
    eng: &Arc<Engine>,
    name: &str,
    start: Option<String>,
    checkout: bool,
    overwrite: bool,
    no_track: bool,
    upstream: Option<String>,
    roots: &[PathBuf],
    mode: Mode,
) -> Result<MultiRootResult> {
    let spec = Spec { target: start.clone(), new_branch: Some(name.to_string()), reset: overwrite, no_track, upstream, must_exist: true };
    if checkout {
        return Box::pin(run_all(eng, &spec, roots, mode)).await;
    }
    let mut r = MultiRootResult::default();
    for root in roots {
        r.previous.push(base::previous_head(eng, root).await?);
    }
    for root in roots {
        let current = overwrite && r.previous.iter().any(|p| p.root == *root && p.branch.as_deref() == Some(name));
        if current {
            // `git branch -f` 不能移动当前分支，改用检出方式重置。
            let one = Box::pin(run_all(eng, &spec, std::slice::from_ref(root), mode)).await?;
            let ok = !one.succeeded.is_empty();
            merge(&mut r, one);
            if ok { continue } else { break }
        }
        let from = match &start {
            Some(s) => disambiguate(eng, root, s).await?,
            None => "HEAD".into(),
        };
        let o = GitCmd::new(eng, root, "branch")
            .arg_if(no_track, "--no-track")
            .arg_if(overwrite, "-f")
            .args([name, &from])
            .run()
            .await;
        let mut st = Attempt::default();
        match o {
            Ok(o) => record(eng, &spec, root, &o, &mut r, &mut st).await,
            Err(e) if e.is_canceled() && r.succeeded.is_empty() => return Err(e),
            Err(e) => record_error(&mut r, &mut st, root, &e),
        }
        if st.stop {
            break;
        }
    }
    Ok(r)
}

/// 合并单仓库结果；`previous` 由外层统一记录。
fn merge(r: &mut MultiRootResult, o: MultiRootResult) {
    r.succeeded.extend(o.succeeded);
    r.skipped.extend(o.skipped);
    r.local_changes.extend(o.local_changes);
    r.untracked.extend(o.untracked);
    r.unmerged.extend(o.unmerged);
    r.conflicts.extend(o.conflicts);
    r.errors.extend(o.errors);
    r.restore_conflicts.extend(o.restore_conflicts);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackArgs {
    previous: Vec<PreviousHead>,
    #[serde(default)]
    delete_branch: Option<String>,
}

/// 用 smart 方式检出回去：智能检出可能刚把用户改动恢复到工作区，强制检出会丢掉它们。
pub async fn rollback(eng: &Arc<Engine>, a: RollbackArgs) -> Result<MultiRootResult> {
    for p in &a.previous {
        for s in [&p.branch, &p.hash].into_iter().flatten() {
            base::check_ref(s)?;
        }
    }
    if let Some(n) = &a.delete_branch {
        base::check_ref(n)?;
    }
    let roots: Vec<PathBuf> = a.previous.iter().map(|p| p.root.clone()).collect();
    let _g = lock_all(eng, &roots).await?;
    let mut r = MultiRootResult::default();
    for p in &a.previous {
        match rollback_one(eng, p, a.delete_branch.as_deref(), &mut r).await {
            Ok(()) => {}
            Err(e) => r.errors.push(from_error(&p.root, &e)),
        }
    }
    notify(eng, &roots);
    Ok(r)
}

async fn rollback_one(eng: &Arc<Engine>, p: &PreviousHead, delete: Option<&str>, r: &mut MultiRootResult) -> Result<()> {
    let root = &p.root;
    let now = base::previous_head(eng, root).await?;
    r.previous.push(now.clone());
    let created = delete.and_then(|n| eng.state.get::<Created>().0.lock().get(&(root.clone(), n.to_string())).cloned());
    if let (Some(name), Some(c)) = (delete, &created) {
        // 在签回之前就要确认：删除或移动之后，新提交不再被任何分支引用。
        if branch_info(eng, root, name).await?.is_some_and(|b| Some(b.hash) != c.hash) {
            r.errors.push(RootError::new(root, format!("Branch '{name}' has new commits, it was not rolled back")).reason("branchMoved"));
            return Ok(());
        }
    }
    let go = |target: String, branch: Option<String>| Spec {
        target: Some(target),
        reset: branch.is_some(),
        new_branch: branch,
        no_track: true,
        upstream: None,
        must_exist: true,
    };
    if now.branch != p.branch || (p.branch.is_none() && now.hash != p.hash) {
        match (&p.branch, &p.hash) {
            (Some(b), None) if now.hash.is_none() => {
                GitCmd::new(eng, root, "symbolic-ref").args(["HEAD", &format!("refs/heads/{b}")]).run_ok().await?;
            }
            (b, h) => {
                let Some(t) = b.clone().or_else(|| h.clone()) else { return Err(RpcError::invalid("No previous position")) };
                let one = Box::pin(run_all(eng, &go(t, None), std::slice::from_ref(root), Mode::Smart)).await?;
                let ok = !one.succeeded.is_empty();
                merge(r, one);
                r.succeeded.retain(|s| s != root);
                if !ok {
                    return Ok(());
                }
            }
        }
    }
    if let Some(name) = delete {
        match created {
            None => {
                r.skipped.push(root.clone());
                return Ok(());
            }
            Some(c) => {
                if let Some(old) = c.old {
                    if p.branch.as_deref() == Some(name) {
                        let one = Box::pin(run_all(eng, &go(old.hash.clone(), Some(name.into())), std::slice::from_ref(root), Mode::Smart)).await?;
                        let ok = !one.succeeded.is_empty();
                        merge(r, one);
                        r.succeeded.retain(|s| s != root);
                        if !ok {
                            return Ok(());
                        }
                    } else {
                        GitCmd::new(eng, root, "branch").args(["--no-track", "-f", name, &old.hash]).run_ok().await?;
                    }
                    set_upstream_of(eng, root, name, old.upstream.as_deref()).await?;
                } else if branch_info(eng, root, name).await?.is_some() {
                    GitCmd::new(eng, root, "branch").args(["-D", "--", name]).run_ok().await?;
                }
                eng.state.get::<Created>().0.lock().remove(&(root.clone(), name.to_string()));
            }
        }
    }
    r.succeeded.push(root.clone());
    Ok(())
}
