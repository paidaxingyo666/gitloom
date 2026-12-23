//! 唯一的前端入口：`rpc(cmd, args)`。`cmd` 形如 `log.rows`，点号前为模块名。
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::task::{self, TaskCtx};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// 反序列化参数。结构体请加 `#[serde(rename_all = "camelCase")]`。
pub fn args<T: DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|e| RpcError::invalid(e.to_string()))
}
pub fn ok<T: Serialize>(v: T) -> RpcResult {
    serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))
}
pub fn unknown(cmd: &str) -> RpcResult {
    Err(RpcError::new("unknownCommand", format!("Unknown command {cmd}")))
}

/// 执行一次调用。参数里若有 `taskId`，该调用链内的 git 进程会上报 `task.progress` 且可被 `app.cancelTask` 取消。
pub async fn rpc(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    let id = args.get("taskId").filter(|_| cmd != "app.cancelTask").and_then(|v| v.as_str()).map(|s| s.to_string());
    let cancel = match &id {
        Some(id) => eng.begin_task(id),
        None => CancellationToken::new(),
    };
    let r = task::scope(TaskCtx { id: id.clone(), cancel }, Box::pin(crate::modules::route(eng, cmd, args))).await;
    if let Some(id) = id {
        eng.end_task(&id);
    }
    r
}

/// 可选字段区分“没有传”与“传了 null”，配合 `#[serde(default)]` 使用。
pub fn present<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Option<String>>, D::Error> {
    serde::Deserialize::deserialize(d).map(Some)
}
