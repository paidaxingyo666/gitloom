//! 文件历史、选区历史、注解、按版本浏览、文件搜索。
mod blame;
mod browse;
mod file_log;
mod get;
mod selection;

pub use file_log::FileRevision;

use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::rpc;
use crate::task::{self, TaskCtx};
use crate::types::LineRange;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// 首批条数与总上限，与 IDEA 的 CommitCountStage(30) 和 MAXIMUM_HISTORY_ROWS 一致。
const FIRST_BATCH: usize = 30;
/// 完整历史很快就能算完时直接一次返回，避免界面先后刷新两次。
const FULL_WAIT: Duration = Duration::from_millis(200);

/// 后台仍在计算的历史，关闭时取消。
#[derive(Default)]
struct Running(Mutex<HashMap<String, CancellationToken>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenArgs {
    root: PathBuf,
    path: String,
    is_directory: bool,
    #[serde(default)]
    start_rev: Option<String>,
    #[serde(default)]
    all_branches: bool,
}

async fn open(eng: &Arc<Engine>, a: OpenArgs) -> Result<Value> {
    let id = crate::util::random_id();
    let reply = |revisions: Vec<FileRevision>, complete: bool, truncated: bool| json!({"historyId": id, "revisions": revisions, "complete": complete, "truncated": truncated});
    let start = if a.all_branches { file_log::resolve_all(eng, &a.root).await? } else { file_log::resolve_start(eng, &a.root, a.start_rev.as_deref()).await? };
    let Some(start) = start else {
        return Ok(reply(vec![], true, false));
    };
    let path = match a.start_rev {
        None if !a.is_directory => file_log::last_commit_path(eng, &a.root, &a.path).await?,
        _ => a.path.clone(),
    };
    let first = file_log::first_batch(eng, &a.root, &path, a.is_directory, &start, FIRST_BATCH).await?;

    let token = CancellationToken::new();
    let running = eng.state.get::<Running>();
    running.0.lock().insert(id.clone(), token.clone());
    let (tx, mut rx) = oneshot::channel();
    let ctx = TaskCtx { id: None, cancel: token.clone() };
    let (eng2, id2) = (eng.clone(), id.clone());
    tokio::spawn(task::scope(ctx, async move {
        let r = file_log::full(&eng2, &a.root, &path, a.is_directory, &start).await;
        eng2.state.get::<Running>().0.lock().remove(&id2);
        // 接收端已放弃等待，说明首批已经返回，结果改走事件。
        if let Err(r) = tx.send(r) {
            match r {
                Ok(h) => eng2.emit("history.updated", json!({"historyId": id2, "revisions": h.revisions, "complete": true, "truncated": h.truncated})),
                Err(e) if e.is_canceled() => {}
                Err(e) => eng2.emit("history.updated", json!({"historyId": id2, "revisions": [], "complete": true, "error": e})),
            }
        }
    }));
    let ctx = task::current();
    tokio::select! {
        r = &mut rx => {
            let h = r.map_err(|_| RpcError::internal("history task aborted"))??;
            Ok(reply(h.revisions, true, h.truncated))
        }
        _ = ctx.cancel.cancelled() => {
            token.cancel();
            Err(RpcError::canceled())
        }
        _ = tokio::time::sleep(FULL_WAIT) => {
            rx.close();
            // 关闭前一刻可能已经送达，不能丢。
            match rx.try_recv() {
                Ok(h) => h.map(|h| reply(h.revisions, true, h.truncated)),
                Err(_) => Ok(reply(first, false, false)),
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseArgs {
    history_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectionArgs {
    root: PathBuf,
    path: String,
    lines: LineRange,
    #[serde(default)]
    start_rev: Option<String>,
}

#[derive(Deserialize)]
struct TreeArgs {
    root: PathBuf,
    rev: Option<String>,
    path: String,
}

#[derive(Deserialize)]
struct SearchArgs {
    project: String,
    query: String,
    limit: usize,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "history.open" => open(eng, rpc::args(args)?).await,
        "history.close" => {
            let a: CloseArgs = rpc::args(args)?;
            if let Some(t) = eng.state.get::<Running>().0.lock().remove(&a.history_id) {
                t.cancel();
            }
            Ok(Value::Null)
        }
        "history.selection" => {
            let a: SelectionArgs = rpc::args(args)?;
            rpc::ok(selection::history(eng, &a.root, &a.path, a.lines, a.start_rev.as_deref()).await?)
        }
        "history.blame" => rpc::ok(blame::blame(eng, rpc::args(args)?).await?),
        "history.get" => {
            get::get(eng, rpc::args(args)?).await?;
            Ok(Value::Null)
        }
        "history.tree" => {
            let a: TreeArgs = rpc::args(args)?;
            rpc::ok(browse::tree(eng, &a.root, a.rev.as_deref(), &a.path).await?)
        }
        "history.searchFiles" => {
            let a: SearchArgs = rpc::args(args)?;
            rpc::ok(browse::search(eng, &eng.project(&a.project)?, &a.query, a.limit).await?)
        }
        _ => rpc::unknown(cmd),
    }
}
