//! 重置、撤销提交、撤销历史改写。
use super::check::{self, Action};
use super::support::*;
use super::{saved, Outcome, UndoToken};
use crate::base::{self, check_ref, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{clean_error, GitCmd, GitOutput};
use crate::modules::branch::multi::{changed_files, diff_names};
use crate::modules::changes::assign_after_write;
use crate::modules::changes::rollback::{endangered, Source};
use crate::types::{FileId, MultiRootResult, RepoChangeKind, RootError, RootFiles};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const OPERATION: &str = "reset";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    root: PathBuf,
    target: String,
    /// 调用者看到的 HEAD 与分支（null 为游离状态）；不传则不校验。
    #[serde(default)]
    expected_head: Option<String>,
    #[serde(default, deserialize_with = "crate::rpc::present")]
    expected_branch: Option<Option<String>>,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
enum ResetMode {
    Soft,
    Mixed,
    Hard,
    Keep,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetArgs {
    items: Vec<Item>,
    mode: ResetMode,
    #[serde(default)]
    save_changes: bool,
}

async fn run(eng: &Arc<Engine>, root: &Path, mode: ResetMode, target: &str, reason: &str) -> Result<GitOutput> {
    let flag = match mode {
        ResetMode::Soft => "--soft",
        ResetMode::Mixed => "--mixed",
        ResetMode::Hard => "--hard",
        ResetMode::Keep => "--keep",
    };
    // 中途结束会留下暂存区与工作区不一致的状态。
    shield(GitCmd::new(eng, root, "reset").args([flag, target, "--"]).env("GIT_REFLOG_ACTION", reason).run()).await
}

pub async fn reset(eng: &Arc<Engine>, a: ResetArgs) -> Result<MultiRootResult> {
    for i in &a.items {
        check_ref(&i.target)?;
    }
    let mut res = MultiRootResult::default();
    for i in &a.items {
        let r = match eng.write_lock(&i.root).await {
            Ok(_guard) => reset_one(eng, i, a.mode, a.save_changes, &mut res).await,
            Err(e) => Err(e),
        };
        use RepoChangeKind::*;
        eng.notify_repo_changed(&i.root, &[Head, Refs, Index, Worktree, State, Stash], None);
        if let Err(e) = r {
            if e.is_canceled() && res.succeeded.is_empty() {
                return Err(e);
            }
            res.errors.push(RootError::new(&i.root, e.message).reason(&e.code));
        }
    }
    Ok(res)
}

async fn reset_one(eng: &Arc<Engine>, i: &Item, mode: ResetMode, save_changes: bool, res: &mut MultiRootResult) -> Result<()> {
    let (root, target) = (i.root.as_path(), i.target.as_str());
    let now = base::previous_head(eng, root).await?;
    if i.expected_head.as_ref().is_some_and(|h| now.hash.as_ref() != Some(h)) || i.expected_branch.as_ref().is_some_and(|b| *b != now.branch) {
        return Err(RpcError::new("headChanged", "The current branch or its last commit has changed, nothing was reset"));
    }
    let hash = resolve(eng, root, target).await?;
    let unborn = now.hash.is_none();
    res.previous.push(now);
    if mode == ResetMode::Hard {
        // `reset --hard` 会直接覆盖未跟踪、被忽略的文件；用户确认丢弃的只是受版本控制的改动。
        let mut paths = changed_files(eng, root).await?;
        paths.extend(diff_names(eng, root, if unborn { base::EMPTY_TREE } else { "HEAD" }, &hash).await?);
        let files = endangered(eng, root, &paths, Source::Tree(&hash), false).await?;
        if !files.is_empty() {
            res.untracked.push(RootFiles { root: root.into(), files });
            return Ok(());
        }
    }
    let reason = format!("reset to {target} by GitLoom");
    let mut out = run(eng, root, mode, &hash, &reason).await?;
    let mut stored = false;
    if save_changes && mode == ResetMode::Keep && matches!(base::classify(&out), Failure::LocalChanges(_)) && !out.ok() {
        stored = saved::save(eng, root, OPERATION).await?;
        if stored {
            out = run(eng, root, mode, &hash, &reason).await?;
        }
    }
    if stored {
        res.restore_conflicts.extend(saved::restore(eng, root, OPERATION).await?);
    }
    if out.ok() {
        res.succeeded.push(root.into());
        return Ok(());
    }
    match base::classify(&out) {
        Failure::LocalChanges(files) => res.local_changes.push(RootFiles { root: root.into(), files }),
        Failure::Untracked(files) => res.untracked.push(RootFiles { root: root.into(), files }),
        Failure::Unmerged => res.unmerged.push(root.into()),
        _ => res.errors.push(RootError::new(root, clean_error(&out.all_text()))),
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct UndoCommitArgs {
    pub root: PathBuf,
    commit: String,
    changelist: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoCommitResult {
    message: String,
    /// 提交已撤销，但改动没能归入指定列表的原因。
    #[serde(skip_serializing_if = "Option::is_none")]
    changelist_error: Option<String>,
    undo: UndoToken,
}

pub async fn undo_commit(eng: &Arc<Engine>, a: UndoCommitArgs) -> Result<UndoCommitResult> {
    let root = &a.root;
    let head = require_head(eng, root).await?;
    if resolve(eng, root, check_ref(&a.commit)?).await? != head {
        return Err(RpcError::new("notHead", "The commit is not the last in the current branch"));
    }
    let history = check::require(eng, root, &[head.clone()], Action::UndoCommit).await?;
    let parent = history.base().ok_or_else(|| RpcError::internal("No parent"))?.to_string();
    let message = full_message(eng, root, &head).await?;
    let files = GitCmd::new(eng, root, "diff-tree").args(["-r", "-z", "--name-only", "--no-renames", &parent, &head]).silent().run_ok().await?;
    let branch = base::current_branch(eng, root).await?;
    let out = run(eng, root, ResetMode::Soft, &parent, "undo commit by GitLoom").await?;
    if !out.ok() {
        return Err(out.to_error("reset"));
    }
    let mut changelist_error = None;
    if let Some(list) = &a.changelist {
        let files: Vec<FileId> = base::split_z(&files.stdout).into_iter().map(|path| FileId { root: root.clone(), path }).collect();
        changelist_error = shield(assign_after_write(eng, root, &files, list)).await;
    }
    Ok(UndoCommitResult { message, changelist_error, undo: UndoToken { root: root.clone(), before: head, after: parent, branch, soft: true } })
}

pub async fn undo(eng: &Arc<Engine>, t: &UndoToken) -> Result<Outcome> {
    let root = &t.root;
    let head = require_head(eng, root).await?;
    if head != t.after || base::current_branch(eng, root).await? != t.branch {
        return Err(RpcError::new("headMoved", "Repository has already been changed"));
    }
    let before = resolve(eng, root, check_ref(&t.before)?).await?;
    // 改写后产生的提交若已推送到受保护分支，回退会让本地与其分叉。
    let changed = GitCmd::new(eng, root, "rev-list").args(["--topo-order", "--reverse", &t.after, "--not", &before]).silent().run_ok().await?.lines();
    if let (Some(branch), _) = check::protected_containing(eng, root, &changed).await? {
        return Err(RpcError::new("pushedToProtected", "Commits have already been pushed to a protected branch").with(serde_json::json!({"protectedBranch": branch})));
    }
    let mode = if t.soft { ResetMode::Soft } else { ResetMode::Keep };
    let out = run(eng, root, mode, &before, "undo by GitLoom").await?;
    use crate::types::HistoryResult::*;
    Ok(if out.ok() {
        success(&head, &before)
    } else {
        match base::classify(&out) {
            Failure::LocalChanges(files) => LocalChanges { files },
            Failure::Untracked(files) => Untracked { files },
            _ => failed(&out),
        }
    }
    .into())
}
