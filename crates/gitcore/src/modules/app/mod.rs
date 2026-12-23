//! 应用级：设置、最近项目、控制台、任务取消、交互应答、外部程序。
pub mod git_info;
pub mod launch;
pub mod recent;

use crate::engine::Engine;
use crate::error::RpcResult;
use crate::rpc::{self, args};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize)]
struct PathArg {
    path: PathBuf,
    line: Option<u32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskIdArg {
    task_id: String,
}
#[derive(Deserialize)]
struct RespondArgs {
    id: String,
    #[serde(default)]
    value: Value,
}
#[derive(Deserialize)]
struct PatchArgs {
    patch: Value,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, a: Value) -> RpcResult {
    match cmd {
        "app.info" => rpc::ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" },
            "dataDir": eng.data_dir,
            "git": git_info::current(eng).await,
        })),
        "app.testGit" => {
            let p: PathArg = args(a)?;
            // 留空表示测试自动探测到的 git。
            let exe = if p.path.as_os_str().is_empty() { crate::platform::detect_git() } else { p.path };
            rpc::ok(git_info::probe(&exe).await)
        }
        "app.settings" => rpc::ok(eng.settings.read()?),
        "app.patchSettings" => {
            let next = eng.settings.patch(args::<PatchArgs>(a)?.patch)?;
            let v = serde_json::to_value(next)?;
            eng.emit("settings.changed", v.clone());
            Ok(v)
        }
        "app.recent" => rpc::ok(recent::list(eng).await?),
        "app.removeRecent" => {
            recent::remove(eng, &args::<PathArg>(a)?.path)?;
            Ok(Value::Null)
        }
        "app.cancelTask" => rpc::ok(eng.cancel_task(&args::<TaskIdArg>(a)?.task_id)),
        "app.interactions" => rpc::ok(eng.pending_interactions()),
        "app.respond" => {
            let a: RespondArgs = args(a)?;
            rpc::ok(eng.respond(&a.id, a.value))
        }
        "app.console" => rpc::ok(eng.console.snapshot()),
        "app.clearConsole" => {
            eng.console.clear();
            Ok(Value::Null)
        }
        "app.openInEditor" => {
            let a: PathArg = args(a)?;
            launch::open_in_editor(eng, &a.path, a.line).await?;
            Ok(Value::Null)
        }
        "app.revealInFileManager" => {
            launch::reveal(&args::<PathArg>(a)?.path).await?;
            Ok(Value::Null)
        }
        "app.openTerminal" => {
            launch::terminal(&args::<PathArg>(a)?.path).await?;
            Ok(Value::Null)
        }
        "app.installCommandLineTools" => {
            launch::install_command_line_tools().await?;
            Ok(Value::Null)
        }
        _ => rpc::unknown(cmd),
    }
}
