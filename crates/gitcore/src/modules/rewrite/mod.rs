//! merge / rebase / cherry-pick / revert / reset 与提交历史改写。
//!
//! 约定：写锁只在本文件的分发处获取，子模块的函数都假定调用者已持锁。
mod apply;
mod check;
mod edit;
mod editor;
pub(crate) mod memory;
mod merge;
mod pick;
mod plan;
mod rebase;
mod reset;
mod saved;
mod support;
mod todo;

pub use saved::{pending_saved, remember, restore_pending};
pub use support::common_ancestor;

use crate::engine::Engine;
use crate::error::{Result, RpcResult};
use crate::rpc;
use crate::types::{HistoryResult, RepoChangeKind, RestoreConflict};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RebaseAction {
    Pick,
    Reword,
    Edit,
    Squash,
    Fixup,
    Drop,
}

impl RebaseAction {
    fn melds(self) -> bool {
        matches!(self, Self::Squash | Self::Fixup)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RebaseEntry {
    pub action: RebaseAction,
    pub hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl RebaseEntry {
    fn new(action: RebaseAction, hash: &str) -> Self {
        Self { action, hash: hash.into(), message: None }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RebaseOptions {
    pub upstream: String,
    pub onto: Option<String>,
    pub branch: Option<String>,
    pub root: bool,
    pub rebase_merges: bool,
    pub keep_empty: bool,
    pub update_refs: bool,
    pub autosquash: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoToken {
    pub root: PathBuf,
    pub before: String,
    pub after: String,
    /// 改写时所在的分支，游离状态为 None。别的分支可能指向同一提交，只比较哈希会撤销到它头上。
    #[serde(default)]
    pub branch: Option<String>,
    /// 撤销“撤销提交”时改动本来就在工作区，只需移动 HEAD。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub soft: bool,
}

/// HistoryResult 加上各命令的附加字段。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    #[serde(flatten)]
    pub result: HistoryResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo: Option<UndoToken>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applied: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub restore_conflicts: Vec<RestoreConflict>,
    /// 操作停在中途，本地改动仍保存在 "stash" / "shelf"。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_changes: Option<&'static str>,
    /// 改动已写入工作区，但没能归入指定列表的原因。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changelist_error: Option<String>,
}

impl From<HistoryResult> for Outcome {
    fn from(result: HistoryResult) -> Self {
        Self { result, undo: None, applied: None, remaining: None, skipped: vec![], restore_conflicts: vec![], saved_changes: None, changelist_error: None }
    }
}

impl Outcome {
    /// 成功且 HEAD 有变化时附上撤销凭据。
    async fn undoable(mut self, eng: &Arc<Engine>, root: &Path) -> Result<Self> {
        if let HistoryResult::Success { head, previous_head, .. } = &self.result {
            if head != previous_head {
                // 改写已经完成，此时被取消也要返回成功与撤销凭据。
                let branch = support::shield(crate::base::current_branch(eng, root)).await?;
                self.undo = Some(UndoToken { root: root.to_path_buf(), before: previous_head.clone(), after: head.clone(), branch, soft: false });
            }
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
struct RootArg {
    root: PathBuf,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContinueArgs {
    root: PathBuf,
    #[serde(default)]
    stage_all: bool,
    #[serde(default)]
    keep_messages: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RebaseArgs {
    root: PathBuf,
    options: RebaseOptions,
    #[serde(default)]
    save_changes: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InteractiveArgs {
    root: PathBuf,
    options: RebaseOptions,
    entries: Vec<RebaseEntry>,
    #[serde(default)]
    save_changes: bool,
}
#[derive(Deserialize)]
struct CommitsArgs {
    root: PathBuf,
    commits: Vec<String>,
}
#[derive(Deserialize)]
struct SquashArgs {
    root: PathBuf,
    commits: Vec<String>,
    message: String,
}
#[derive(Deserialize)]
struct RewordArgs {
    root: PathBuf,
    commit: String,
    message: String,
}
#[derive(Deserialize)]
struct UndoArgs {
    token: UndoToken,
}

/// 持锁执行一次写操作；无论成败都广播仓库变化。
/// 调用处把 future 装箱：历史改写的调用链很深，内联在一起会撑爆工作线程的栈。
async fn writing<T: Serialize>(eng: &Arc<Engine>, root: &Path, op: impl Future<Output = Result<T>>) -> RpcResult {
    use RepoChangeKind::*;
    let r = {
        let _guard = eng.write_lock(root).await?;
        op.await
    };
    eng.notify_repo_changed(root, &[Head, Refs, Index, Worktree, State, Stash], None);
    rpc::ok(r?)
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "merge.start" => rpc::ok(Box::pin(merge::start(eng, rpc::args(args)?)).await?),
        "merge.abort" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(merge::abort(eng, &a.root))).await
        }
        "rebase.start" => {
            let a: RebaseArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(rebase::start(eng, &a.root, &a.options, todo::Edit::Keep, a.save_changes))).await
        }
        "rebase.plan" => {
            let a: RebaseArgs = rpc::args(args)?;
            rpc::ok(plan::plan(eng, &a.root, &a.options).await?)
        }
        "rebase.runInteractive" => {
            let a: InteractiveArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(rebase::run_interactive(eng, &a.root, &a.options, a.entries, a.save_changes))).await
        }
        "rebase.continue" => {
            let a: ContinueArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(rebase::resume(eng, &a.root, rebase::Mode::Continue, a.stage_all, a.keep_messages))).await
        }
        "rebase.skip" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(rebase::resume(eng, &a.root, rebase::Mode::Skip, false, false))).await
        }
        "rebase.abort" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(rebase::abort(eng, &a.root))).await
        }
        "pick.start" | "revert.start" => {
            let a: pick::StartArgs = rpc::args(args)?;
            let root = a.root.clone();
            let op = if cmd == "pick.start" { pick::Op::Pick } else { pick::Op::Revert };
            writing(eng, &root, Box::pin(pick::start(eng, op, a))).await
        }
        "pick.continue" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(pick::resume(eng, &a.root, false))).await
        }
        "pick.skip" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(pick::resume(eng, &a.root, true))).await
        }
        "pick.abort" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(pick::abort(eng, &a.root))).await
        }
        "rewrite.reset" => rpc::ok(Box::pin(reset::reset(eng, rpc::args(args)?)).await?),
        "rewrite.check" => {
            let a: check::CheckArgs = rpc::args(args)?;
            rpc::ok(check::check(eng, &a.root, &a.commits, a.action).await?.0)
        }
        "rewrite.undoCommit" => {
            let a: reset::UndoCommitArgs = rpc::args(args)?;
            let root = a.root.clone();
            writing(eng, &root, Box::pin(reset::undo_commit(eng, a))).await
        }
        "rewrite.undo" => {
            let a: UndoArgs = rpc::args(args)?;
            writing(eng, &a.token.root, Box::pin(reset::undo(eng, &a.token))).await
        }
        "rewrite.reword" => {
            let a: RewordArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(edit::reword(eng, &a.root, &a.commit, &a.message))).await
        }
        "rewrite.squash" => {
            let a: SquashArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(edit::squash(eng, &a.root, &a.commits, &a.message))).await
        }
        "rewrite.drop" => {
            let a: CommitsArgs = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(edit::drop(eng, &a.root, &a.commits))).await
        }
        "rewrite.splitChanges" => {
            let a: edit::SplitArgs = rpc::args(args)?;
            let root = a.root.clone();
            writing(eng, &root, Box::pin(edit::split_changes(eng, a))).await
        }
        "rewrite.applyChanges" => {
            let a: apply::ApplyArgs = rpc::args(args)?;
            let root = a.root.clone();
            writing(eng, &root, Box::pin(apply::apply_changes(eng, a))).await
        }
        "rewrite.getFromRevision" => {
            let a: apply::GetArgs = rpc::args(args)?;
            let root = a.root.clone();
            writing(eng, &root, Box::pin(apply::get_from_revision(eng, a))).await
        }
        "rewrite.savedChanges" => {
            let a: RootArg = rpc::args(args)?;
            rpc::ok(pending_saved(&a.root)?)
        }
        "rewrite.restoreSaved" => {
            let a: RootArg = rpc::args(args)?;
            writing(eng, &a.root, Box::pin(restore_pending(eng, &a.root))).await
        }
        _ => rpc::unknown(cmd),
    }
}
