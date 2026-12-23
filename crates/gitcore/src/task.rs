//! 任务上下文：rpc 参数里带 `taskId` 时，整个调用链里的 git 进程自动支持取消与进度。
//!
//! 注意：上下文存在 tokio task_local 里。需要并发时用 `futures`/`tokio::join!`，
//! 若必须 `tokio::spawn`，请用 [`current`] 取出并用 [`scope`] 重新包裹。
use std::future::Future;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct TaskCtx {
    pub id: Option<String>,
    pub cancel: CancellationToken,
}

tokio::task_local! {
    static CURRENT: TaskCtx;
}

pub fn current() -> TaskCtx {
    CURRENT
        .try_with(|t| t.clone())
        .unwrap_or_else(|_| TaskCtx { id: None, cancel: CancellationToken::new() })
}

pub async fn scope<F: Future>(ctx: TaskCtx, fut: F) -> F::Output {
    CURRENT.scope(ctx, fut).await
}
