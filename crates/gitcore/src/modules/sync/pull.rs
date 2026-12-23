//! Pull 对话框。选了 --rebase 时不执行 git pull，而是走更新流程，从而自动保存与恢复本地改动。
use super::net;
use super::push::{check_target, Target};
use super::update::{self, range_stats, record_failure, Method, Skipped, UpdateResult};
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::branch::multi::*;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize)]
pub struct PullArgs {
    root: PathBuf,
    remote: String,
    branch: String,
    options: Vec<String>,
}

const ALLOWED: [&str; 6] = ["--rebase", "--no-ff", "--ff-only", "--squash", "--no-commit", "--no-verify"];
const EXCLUSIVE: [(&str, &str); 7] = [
    ("--rebase", "--ff-only"),
    ("--rebase", "--no-ff"),
    ("--rebase", "--squash"),
    ("--rebase", "--no-commit"),
    ("--ff-only", "--no-ff"),
    ("--ff-only", "--squash"),
    ("--no-ff", "--squash"),
];

fn check_options(options: &[String]) -> Result<()> {
    let has = |o: &str| options.iter().any(|x| x == o);
    if let Some(bad) = options.iter().find(|o| !ALLOWED.contains(&o.as_str())) {
        return Err(RpcError::invalid(format!("Unsupported pull option: {bad}")));
    }
    if let Some((a, b)) = EXCLUSIVE.iter().find(|(a, b)| has(a) && has(b)) {
        return Err(RpcError::invalid(format!("Options {a} and {b} are mutually exclusive")));
    }
    Ok(())
}

pub async fn pull(eng: &Arc<Engine>, a: PullArgs) -> Result<UpdateResult> {
    check_options(&a.options)?;
    let target = Target { remote: a.remote.clone(), branch: a.branch.clone() };
    check_target(eng, &a.root, &target).await?;
    if a.options.iter().any(|o| o == "--rebase") {
        let req = update::Request {
            roots: vec![a.root.clone()],
            known: vec![a.root.clone()],
            method: Method::Rebase,
            explicit: Some((a.remote.clone(), target.short())),
            branch: None,
        };
        return Box::pin(update::run(eng, req)).await;
    }
    let _g = eng.write_lock(&a.root).await?;
    let r = pull_locked(eng, &a, &target).await;
    eng.notify_repo_changed(&a.root, &update::KINDS, None);
    r
}

async fn pull_locked(eng: &Arc<Engine>, a: &PullArgs, target: &Target) -> Result<UpdateResult> {
    let root = &a.root;
    let mut res = UpdateResult::default();
    if update::blocked(eng, root).await? {
        res.skipped.push(Skipped { root: root.clone(), reason: "operationInProgress" });
        return Ok(res);
    }
    let branch = base::current_branch(eng, root).await?;
    // 新版 git 在分叉且没有任何配置时拒绝执行；用户在对话框里选的是合并，未配置时明确指出。
    let mut configured = !config_all(eng, root, "pull.rebase").await?.is_empty();
    if let Some(b) = &branch {
        configured |= !config_all(eng, root, &format!("branch.{b}.rebase")).await?.is_empty();
    }
    let before = base::head(eng, root).await?;
    let staged_before = staged(eng, root).await?;
    let o = net::run(eng, root, &a.remote, false, || {
        GitCmd::new(eng, root, "pull")
            .arg("--no-stat")
            .args(a.options.iter())
            .arg_if(!configured, "--no-rebase")
            .args(["-v", "--progress", &a.remote, &target.full()])
    })
    .await;
    let o = match o {
        Ok(o) => o,
        Err(e) => {
            if e.is_canceled() && !staged_before {
                // 可能停在合并中途；--merge 只还原合并写入的内容，保留未暂存的改动。
                uncancellable(async {
                    if base::repo_state(eng, root).await.is_ok_and(|s| s == crate::types::RepoState::Merging) {
                        let _ = GitCmd::new(eng, root, "merge").arg("--abort").run().await;
                    }
                })
                .await;
            }
            return Err(e);
        }
    };
    if !o.ok() {
        record_failure(eng, root, "pull", &o, &mut res).await?;
        if !res.conflicts.is_empty() {
            let (from, to) = received(eng, root, before.as_deref()).await?;
            res.conflict_ranges.push(range_stats(eng, root, branch.as_deref().unwrap_or(""), from, to).await?);
        }
        return Ok(res);
    }
    let (from, to) = received(eng, root, before.as_deref()).await?;
    if from == to {
        res.up_to_date.push(root.clone());
        return Ok(res);
    }
    res.updated.push(range_stats(eng, root, branch.as_deref().unwrap_or(""), from, to).await?);
    let merging = base::repo_state(eng, root).await? == crate::types::RepoState::Merging;
    let squashed = a.options.iter().any(|o| o == "--squash") && staged(eng, root).await?;
    if merging || squashed {
        res.pending_commit.push(root.clone());
    }
    Ok(res)
}

/// 本次拉取的区间；before 为拉取前的 HEAD。
async fn received(eng: &Arc<Engine>, root: &Path, before: Option<&str>) -> Result<(String, String)> {
    let to = base::rev_parse(eng, root, "FETCH_HEAD").await?.unwrap_or_default();
    let Some(h) = before else { return Ok((String::new(), to)) };
    let o = GitCmd::new(eng, root, "merge-base").args([h, &to]).silent().run().await?;
    Ok((o.text().trim().to_string(), to))
}

async fn staged(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    Ok(!GitCmd::new(eng, root, "diff").args(["--cached", "--quiet"]).silent().run().await?.ok())
}

#[cfg(test)]
mod tests {
    use super::check_options;

    #[test]
    fn options_are_checked() {
        let v = |o: &[&str]| check_options(&o.iter().map(|s| s.to_string()).collect::<Vec<_>>()).is_ok();
        assert!(v(&["--no-ff", "--no-commit", "--no-verify"]) && v(&[]));
        assert!(!v(&["--rebase", "--squash"]) && !v(&["--upload-pack=x"]));
    }
}
