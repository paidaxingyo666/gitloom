//! 分支、标签、远程、工作树、子模块操作。
mod checkout;
mod local;
pub mod multi;
mod remote;
mod tag;
mod worktree;

use crate::engine::Engine;
use crate::error::RpcResult;
use crate::rpc;
use serde_json::Value;
use std::sync::Arc;

pub(crate) use local::validate_ref_name;
pub(crate) use worktree::update_submodules;

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    // 装箱：否则 dispatch 的 future 要容纳最大的一条分支，调试版会撑爆工作线程的栈。
    macro_rules! run {
        ($f:path) => {
            rpc::ok(Box::pin($f(eng, rpc::args(args)?)).await?)
        };
    }
    match cmd {
        "branch.checkout" => run!(checkout::checkout),
        "branch.create" => run!(checkout::create),
        "branch.rollbackCheckout" => run!(checkout::rollback),
        "branch.rename" => run!(local::rename),
        "branch.delete" => run!(local::delete),
        "branch.restore" => run!(local::restore),
        "branch.deleteRemote" => run!(remote::delete_branch),
        "branch.setUpstream" => run!(local::set_upstream),
        "branch.validateName" => run!(local::validate_name),
        "branch.compare" => run!(local::compare),
        "tag.create" => run!(tag::create),
        "tag.delete" => run!(tag::delete),
        "tag.push" => run!(tag::push),
        "remote.add" => run!(remote::add),
        "remote.edit" => run!(remote::edit),
        "remote.remove" => run!(remote::remove),
        "remote.check" => run!(remote::check),
        "worktree.add" => run!(worktree::add),
        "worktree.remove" => run!(worktree::remove),
        "worktree.prune" => run!(worktree::prune),
        "worktree.lock" => run!(worktree::lock),
        "submodule.update" => run!(worktree::submodule_update),
        _ => rpc::unknown(cmd),
    }
}
