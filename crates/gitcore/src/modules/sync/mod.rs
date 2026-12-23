//! fetch / pull / push / update。
mod fetch;
pub mod net;
mod preview;
pub(crate) mod push;
mod pull;
mod update;

use crate::engine::Engine;
use crate::error::RpcResult;
use crate::rpc;
use serde_json::Value;
use std::sync::Arc;

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    // 装箱：否则 dispatch 的 future 要容纳最大的一条分支，调试版会撑爆工作线程的栈。
    macro_rules! run {
        ($f:path) => {
            rpc::ok(Box::pin($f(eng, rpc::args(args)?)).await?)
        };
    }
    match cmd {
        "sync.fetch" => run!(fetch::fetch),
        "sync.checkIncoming" => run!(fetch::check_incoming),
        "sync.pushPreview" => run!(preview::preview),
        "sync.pushFiles" => run!(preview::files),
        "sync.push" => run!(push::push),
        "sync.update" => run!(update::update_project),
        "sync.updateBranch" => run!(update::update_branch),
        "sync.rebaseCheck" => run!(update::rebase_check),
        "sync.pull" => run!(pull::pull),
        _ => rpc::unknown(cmd),
    }
}
