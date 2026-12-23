//! GitLoom 核心库：与界面无关，通过 [`rpc::rpc`] 对外提供全部能力。
pub mod askpass;
pub mod base;
pub mod console;
pub mod engine;
pub mod error;
pub mod events;
pub mod git;
mod gpg;
pub mod helper;
pub mod modules;
pub mod platform;
pub mod rpc;
pub mod selection;
pub mod settings;
pub mod task;
pub mod types;
pub mod util;

pub use engine::{Engine, EngineOptions};
pub use error::{Result, RpcError, RpcResult};
pub use git::{GitCmd, GitOutput};
