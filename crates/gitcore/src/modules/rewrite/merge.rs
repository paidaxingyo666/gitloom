//! 合并分支（可跨多个仓库）。
use super::support::*;
use super::saved;
use crate::base::{self, check_ref, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{clean_error, GitCmd};
use crate::modules::branch::multi::disambiguate;
use crate::types::{MultiRootResult, RepoChangeKind, RepoState, RootError, RootFiles};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const OPERATION: &str = "merge";
const OPTIONS: [&str; 6] = ["--no-ff", "--ff-only", "--squash", "--no-commit", "--no-verify", "--allow-unrelated-histories"];
const EXCLUSIVE: [(&str, &str); 3] = [("--no-ff", "--ff-only"), ("--no-ff", "--squash"), ("--ff-only", "--squash")];

#[derive(Deserialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum MergeMode {
    Normal,
    Smart,
}

#[derive(Deserialize)]
pub struct MergeArgs {
    roots: Vec<PathBuf>,
    #[serde(rename = "ref")]
    reference: String,
    #[serde(default)]
    options: Vec<String>,
    message: Option<String>,
    mode: MergeMode,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    #[serde(flatten)]
    base: MultiRootResult,
    up_to_date: Vec<PathBuf>,
    fast_forward: Vec<PathBuf>,
    pending_commit: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    saved_changes: Vec<PathBuf>,
}

fn validate(a: &MergeArgs) -> Result<()> {
    check_ref(&a.reference)?;
    let has = |o: &str| a.options.iter().any(|x| x == o);
    if let Some(bad) = a.options.iter().find(|o| !OPTIONS.contains(&o.as_str())) {
        return Err(RpcError::invalid(format!("Unsupported merge option {bad}")));
    }
    let with_message = a.message.as_deref().is_some_and(|m| !m.trim().is_empty());
    if EXCLUSIVE.iter().any(|(x, y)| has(x) && has(y)) || (with_message && ["--ff-only", "--squash", "--no-commit"].iter().any(|o| has(o))) {
        return Err(RpcError::invalid("Incompatible merge options"));
    }
    Ok(())
}

pub async fn start(eng: &Arc<Engine>, a: MergeArgs) -> Result<MergeResult> {
    validate(&a)?;
    let mut res = MergeResult::default();
    for (i, root) in a.roots.iter().enumerate() {
        let _guard = match eng.write_lock(root).await {
            Ok(g) => g,
            // 前面的仓库已经合并，不能只报告“已取消”。
            Err(e) if i > 0 => {
                res.base.errors.push(RootError::new(root, e.message).reason(&e.code));
                break;
            }
            Err(e) => return Err(e),
        };
        let previous = match base::previous_head(eng, root).await {
            Ok(p) => p,
            Err(e) => {
                res.base.errors.push(RootError::new(root, e.message));
                break;
            }
        };
        res.base.previous.push(previous);
        let r = merge_one(eng, root, &a, &mut res).await;
        use RepoChangeKind::*;
        eng.notify_repo_changed(root, &[Head, Refs, Index, Worktree, State, Stash], None);
        match r {
            Ok(true) => {}
            // 其余仓库不再执行；若因本地改动停下，则顺带预测它们会不会同样受阻，前端只需问一次。
            Ok(false) => {
                if !res.base.local_changes.is_empty() {
                    predict_local_changes(eng, &a.roots[i + 1..], &a.reference, &mut res).await;
                }
                break;
            }
            Err(e) if e.is_canceled() && res.base.succeeded.is_empty() && res.base.conflicts.is_empty() => return Err(e),
            Err(e) => {
                let mut err = RootError::new(root, e.message);
                err.reason = Some(e.code);
                res.base.errors.push(err);
                break;
            }
        }
    }
    Ok(res)
}

/// 返回 false 表示应停止处理后续仓库。
async fn merge_one(eng: &Arc<Engine>, root: &Path, a: &MergeArgs, res: &mut MergeResult) -> Result<bool> {
    let reference = disambiguate(eng, root, &a.reference).await?;
    let before = base::head(eng, root).await?;
    let mut saved_here = false;
    let (out, failure) = loop {
        let mut cmd = GitCmd::new(eng, root, "merge").args(a.options.iter().cloned()).args(sign_arg(eng));
        if let Some(m) = a.message.as_deref().filter(|m| !m.trim().is_empty()) {
            cmd = cmd.arg("-m").arg(m);
        }
        let run = cmd.arg(&reference).run().await;
        let out = match run {
            Ok(o) => o,
            Err(e) => {
                shield(async {
                    if e.is_canceled() && base::repo_state(eng, root).await? == RepoState::Merging {
                        GitCmd::new(eng, root, "merge").arg("--abort").run_ok().await?;
                    }
                    res.base.restore_conflicts.extend(saved::restore(eng, root, OPERATION).await?);
                    Ok::<_, RpcError>(())
                })
                .await?;
                return Err(e);
            }
        };
        let failure = base::classify(&out);
        if !out.ok() && matches!(failure, Failure::LocalChanges(_)) && a.mode == MergeMode::Smart && !saved_here {
            saved_here = saved::save(eng, root, OPERATION).await?;
            if saved_here {
                continue;
            }
        }
        break (out, failure);
    };

    // --no-commit / --squash 的结果还没提交，冲突也没解决；此时把本地改动混进来会污染随后的提交。
    let mut finished = true;
    let mut go_on = true;
    if out.ok() {
        res.base.succeeded.push(root.to_path_buf());
        let after = base::head(eng, root).await?;
        let merging = base::git_dir(root)?.join("MERGE_HEAD").exists();
        if merging || out.all_text().contains("Squash commit -- not updating HEAD") {
            res.pending_commit.push(root.to_path_buf());
            finished = false;
        } else if after == before {
            res.up_to_date.push(root.to_path_buf());
        } else if after == base::rev_parse(eng, root, &reference).await? {
            res.fast_forward.push(root.to_path_buf());
        }
    } else {
        go_on = false;
        match failure {
            Failure::LocalChanges(files) => res.base.local_changes.push(RootFiles { root: root.into(), files }),
            Failure::Untracked(files) => res.base.untracked.push(RootFiles { root: root.into(), files }),
            Failure::Unmerged => res.base.unmerged.push(root.into()),
            _ if !base::unmerged_files(eng, root).await?.is_empty() => {
                res.base.conflicts.push(root.into());
                finished = false;
                go_on = true;
            }
            _ => res.base.errors.push(RootError::new(root, clean_error(&out.all_text()))),
        }
    }
    if saved_here {
        if finished {
            res.base.restore_conflicts.extend(saved::restore(eng, root, OPERATION).await?);
        } else {
            res.saved_changes.push(root.into());
        }
    }
    Ok(go_on)
}

async fn predict_local_changes(eng: &Arc<Engine>, roots: &[PathBuf], reference: &str, res: &mut MergeResult) {
    for root in roots {
        let predicted: Result<Vec<String>> = async {
            let local = changed_files(eng, root).await?;
            let reference = disambiguate(eng, root, reference).await?;
            let o = GitCmd::new(eng, root, "diff").args(["--name-only", "-z", "--no-renames"]).arg(format!("HEAD...{reference}")).arg("--").silent().run_ok().await?;
            let theirs: std::collections::HashSet<String> = base::split_z(&o.stdout).into_iter().collect();
            Ok(local.into_iter().filter(|f| theirs.contains(f)).collect())
        }
        .await;
        if let Ok(files) = predicted {
            if !files.is_empty() {
                res.base.local_changes.push(RootFiles { root: root.clone(), files });
            }
        }
    }
}

pub async fn abort(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    if base::repo_state(eng, root).await? != RepoState::Merging {
        return Err(no_operation());
    }
    GitCmd::new(eng, root, "merge").arg("--abort").run_ok().await?;
    saved::restore_or_fail(eng, root, OPERATION).await
}
