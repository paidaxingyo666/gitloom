//! 后端推送给前端的事件。`name` 固定，`payload` 为 camelCase JSON。
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent {
    pub name: String,
    pub payload: Value,
}

pub type EventSink = Arc<dyn Fn(AppEvent) + Send + Sync>;
