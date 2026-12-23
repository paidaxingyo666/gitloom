//! 多仓库操作的公共部件：排序、加锁、不可取消段、保存与恢复、错误转换。
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::preserve::{self, Saved};
use crate::task::{self, TaskCtx};
use crate::types::*;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

/// 去重并让嵌套在内层的仓库（子模块）排在外层之前，与 IDEA 的 sortByDependency 一致。
pub fn sort_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = vec![];
    for r in roots {
        if !v.contains(r) {
            v.push(r.clone());
        }
    }
    let depth = |r: &PathBuf| roots.iter().filter(|p| *p != r && r.starts_with(p)).count();
    v.sort_by_key(|r| std::cmp::Reverse(depth(r)));
    v
}

/// 按固定顺序取所有仓库的写锁，避免两个多仓库操作互相等待。
pub async fn lock_all(eng: &Arc<Engine>, roots: &[PathBuf]) -> Result<Vec<OwnedMutexGuard<()>>> {
    let mut v = roots.to_vec();
    v.sort();
    v.dedup();
    let mut guards = vec![];
    for r in &v {
        guards.push(eng.write_lock(r).await?);
    }
    Ok(guards)
}

/// 保存、恢复与清理现场不可被用户取消，否则改动会停留在半途。
pub async fn uncancellable<F: Future>(fut: F) -> F::Output {
    let ctx = TaskCtx { id: task::current().id, cancel: CancellationToken::new() };
    // 保存与恢复的 future 很大，装箱避免层层嵌入调用者。
    task::scope(ctx, Box::pin(fut)).await
}

pub fn from_output(root: &Path, command: &str, o: &GitOutput) -> RootError {
    RootError::new(root, o.to_error(command).message)
}

pub fn from_error(root: &Path, e: &RpcError) -> RootError {
    let r = RootError::new(root, e.message.clone());
    if e.is_canceled() { r.reason("canceled") } else { r }
}

/// 恢复各份保存的改动。其中一份失败不影响其余。
pub async fn restore_all(eng: &Arc<Engine>, saved: Vec<Saved>, conflicts: &mut Vec<RestoreConflict>, errors: &mut Vec<RootError>) {
    for s in saved {
        let root = saved_roots(&s).first().cloned().unwrap_or_default();
        match uncancellable(preserve::restore(eng, vec![s])).await {
            Ok(c) => conflicts.extend(c),
            Err(e) => errors.push(RootError::new(&root, e.message).reason("restoreFailed")),
        }
    }
}

pub fn saved_roots(s: &Saved) -> Vec<PathBuf> {
    match s {
        Saved::Stash { root, .. } => vec![root.clone()],
        Saved::Shelf { roots, .. } => roots.clone(),
    }
}

pub fn saved_as(s: &Saved) -> &'static str {
    match s {
        Saved::Stash { .. } => "stash",
        Saved::Shelf { .. } => "shelf",
    }
}

/// 有未提交改动的已跟踪文件（含暂存区）。
pub async fn changed_files(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "status")
        .args(["--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty", "--no-renames"])
        .silent()
        .run_ok()
        .await?;
    Ok(base::split_z(&o.stdout).into_iter().filter_map(|l| l.get(3..).map(str::to_string)).collect())
}

/// 两个版本之间有差异的文件。
pub async fn diff_names(eng: &Arc<Engine>, root: &Path, a: &str, b: &str) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "diff").args(["--name-only", "--no-renames", "-z", a, b, "--"]).silent().run_ok().await?;
    Ok(base::split_z(&o.stdout))
}

pub async fn config_all(eng: &Arc<Engine>, root: &Path, key: &str) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "config").args(["-z", "--get-all", key]).silent().run().await?;
    // 退出码 1 表示没有该项。
    if o.ok() { Ok(base::split_z(&o.stdout)) } else { Ok(vec![]) }
}

pub async fn remotes(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    Ok(GitCmd::new(eng, root, "remote").silent().run_ok().await?.lines())
}

/// 前端给出的远程名必须是已配置的远程，不能是任意 URL。
pub async fn check_remote(eng: &Arc<Engine>, root: &Path, name: &str) -> Result<()> {
    base::check_ref(name)?;
    if remotes(eng, root).await?.iter().any(|r| r == name) {
        Ok(())
    } else {
        Err(RpcError::not_found(format!("No such remote: {name}")))
    }
}

/// 把 `origin/feature/x` 拆成远程与分支。远程名可含 `/`，按已知远程最长匹配。
pub fn split_remote_branch<'a>(remotes: &'a [String], full: &'a str) -> Option<(&'a str, &'a str)> {
    let full = full.strip_prefix("refs/remotes/").unwrap_or(full);
    remotes
        .iter()
        .filter_map(|r| full.strip_prefix(r.as_str()).and_then(|b| b.strip_prefix('/')).filter(|b| !b.is_empty()).map(|b| (r.as_str(), b)))
        .max_by_key(|(r, _)| r.len())
}

/// 比较真实路径：git 输出的分隔符、盘符大小写可能与应用内的写法不同。
pub fn same_path(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[derive(Debug, Clone, Default)]
pub struct BranchInfo {
    pub hash: String,
    /// 完整引用名，例如 refs/remotes/origin/main；引用本身可能已被删除。
    pub upstream: Option<String>,
    pub upstream_short: Option<String>,
    /// 上游所在远程；上游是本地分支时为 "."。
    pub remote: Option<String>,
    /// 上游在远程上的完整引用名。
    pub remote_ref: Option<String>,
}

impl BranchInfo {
    /// 跟踪远程分支时返回 (远程, 远程上的分支短名)。
    pub fn tracked(&self) -> Option<(&str, &str)> {
        let r = self.remote.as_deref().filter(|r| *r != ".")?;
        self.upstream.as_ref()?;
        Some((r, self.remote_ref.as_deref()?.trim_start_matches("refs/heads/")))
    }
}

const BRANCH_FORMAT: &str = "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00";

pub async fn branches(eng: &Arc<Engine>, root: &Path, pattern: &str) -> Result<Vec<(String, BranchInfo)>> {
    let o = GitCmd::new(eng, root, "for-each-ref").args([BRANCH_FORMAT, pattern]).silent().run_ok().await?;
    Ok(o.lines()
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\0').collect();
            let opt = |i: usize| f.get(i).filter(|s| !s.is_empty()).map(|s| s.to_string());
            Some((
                f.first()?.strip_prefix("refs/heads/")?.to_string(),
                BranchInfo { hash: opt(1)?, upstream: opt(2), upstream_short: opt(3), remote: opt(4), remote_ref: opt(5) },
            ))
        })
        .collect())
}

/// 按精确名称查找；大小写不敏感的文件系统上 `foo` 不会命中 `Foo`。
pub async fn branch_info(eng: &Arc<Engine>, root: &Path, name: &str) -> Result<Option<BranchInfo>> {
    base::check_ref(name)?;
    Ok(branches(eng, root, &format!("refs/heads/{name}")).await?.into_iter().find(|(n, _)| n == name).map(|x| x.1))
}

pub async fn ref_hash(eng: &Arc<Engine>, root: &Path, full: &str) -> Result<Option<String>> {
    base::check_ref(full)?;
    let o = GitCmd::new(eng, root, "rev-parse").args(["--verify", "--quiet", "--end-of-options", full]).silent().run().await?;
    Ok(Some(o.text().trim().to_string()).filter(|s| o.ok() && !s.is_empty()))
}

/// 分支与标签同名时 git 优先取标签。各入口用短名表示的是分支（标签传全名），重名时换成分支的全名。
pub async fn disambiguate(eng: &Arc<Engine>, root: &Path, r: &str) -> Result<String> {
    let [tag, local, remote] = ["tags", "heads", "remotes"].map(|k| format!("refs/{k}/{r}"));
    let o = GitCmd::new(eng, root, "for-each-ref").arg("--format=%(refname)").args([&tag, &local, &remote]).silent().run().await?;
    let found = o.lines();
    let branch = [local, remote].into_iter().find(|b| found.contains(b));
    Ok(branch.filter(|_| found.contains(&tag)).unwrap_or_else(|| r.to_string()))
}

pub async fn count(eng: &Arc<Engine>, root: &Path, revs: &[&str]) -> Result<usize> {
    let o = GitCmd::new(eng, root, "rev-list").arg("--count").args(revs.iter().copied()).arg("--").silent().run_ok().await?;
    Ok(o.text().trim().parse().unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_roots_come_first() {
        let p = |s: &str| PathBuf::from(s);
        assert_eq!(sort_roots(&[p("/a"), p("/b"), p("/b/sub"), p("/a")]), vec![p("/b/sub"), p("/a"), p("/b")]);
        // 只是名称前缀相同，不算嵌套。
        assert_eq!(sort_roots(&[p("/a"), p("/ab")]), vec![p("/a"), p("/ab")]);
    }

    #[test]
    fn remote_names_with_slash() {
        let r = vec!["up".to_string(), "up/stream".to_string()];
        assert_eq!(split_remote_branch(&r, "up/stream/feature/x"), Some(("up/stream", "feature/x")));
        assert_eq!(split_remote_branch(&r, "refs/remotes/up/x"), Some(("up", "x")));
        assert_eq!(split_remote_branch(&r, "other/x"), None);
        assert_eq!(split_remote_branch(&r, "up/"), None);
    }
}
