//! 功能模块。每个模块只通过自己的 `dispatch` 对外，模块间可调用彼此的公开函数。
pub mod app;
pub mod branch;
pub mod changes;
pub mod commit;
pub mod conflict;
pub mod content;
pub mod diff;
pub mod history;
pub mod log;
pub mod patch;
pub mod preserve;
pub mod project;
pub mod repo;
pub mod rewrite;
pub mod shelf;
pub mod stage;
pub mod stash;
pub mod sync;

use crate::engine::Engine;
use crate::error::RpcResult;
use serde_json::Value;
use std::sync::Arc;

/// 按命令前缀分发。`cmd` 以完整形式（如 `branch.checkout`）传给模块。
pub async fn route(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd.split('.').next().unwrap_or_default() {
        "app" => Box::pin(app::dispatch(eng, cmd, args)).await,
        "project" => Box::pin(project::dispatch(eng, cmd, args)).await,
        "repo" => Box::pin(repo::dispatch(eng, cmd, args)).await,
        "changes" => Box::pin(changes::dispatch(eng, cmd, args)).await,
        "commit" => Box::pin(commit::dispatch(eng, cmd, args)).await,
        "stage" => Box::pin(stage::dispatch(eng, cmd, args)).await,
        "content" => Box::pin(content::dispatch(eng, cmd, args)).await,
        "log" => Box::pin(log::dispatch(eng, cmd, args)).await,
        "diff" => Box::pin(diff::dispatch(eng, cmd, args)).await,
        "patch" => Box::pin(patch::dispatch(eng, cmd, args)).await,
        "branch" | "tag" | "remote" | "worktree" | "submodule" => Box::pin(branch::dispatch(eng, cmd, args)).await,
        "sync" => Box::pin(sync::dispatch(eng, cmd, args)).await,
        "merge" | "rebase" | "pick" | "revert" | "rewrite" => Box::pin(rewrite::dispatch(eng, cmd, args)).await,
        "conflict" => Box::pin(conflict::dispatch(eng, cmd, args)).await,
        "shelf" => Box::pin(shelf::dispatch(eng, cmd, args)).await,
        "stash" => Box::pin(stash::dispatch(eng, cmd, args)).await,
        "history" => Box::pin(history::dispatch(eng, cmd, args)).await,
        _ => crate::rpc::unknown(cmd),
    }
}
