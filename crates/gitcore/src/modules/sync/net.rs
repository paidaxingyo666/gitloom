//! 访问远程的命令：同仓库同远程串行、认证失败重试、错误归类。
use crate::askpass::AuthSession;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::types::RootError;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

type Lock = Arc<tokio::sync::Mutex<()>>;
#[derive(Default)]
struct Queues(Mutex<HashMap<(PathBuf, String), Lock>>);

/// IDEA 识别 HTTP 认证失败的关键字（GitHandlerAuthenticationManager）。
fn http_auth_failed(text: &str) -> bool {
    text.to_lowercase().lines().any(|l| {
        l.contains("authentication failed")
            || l.contains("403 forbidden")
            || l.contains("but was used to access one of realms")
            || l.contains("error: 400")
            || (l.contains("fatal: repository") && l.contains("not found"))
            || (l.contains("fatal: unable to access") && l.contains("the requested url returned error: 403"))
            || l.contains("[remote rejected] (permission denied)")
    })
}

fn ssh_auth_failed(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("permission denied (") && !t.contains("[remote rejected]")
}

pub fn auth_failed(o: &GitOutput) -> bool {
    let t = o.all_text();
    !o.ok() && (http_auth_failed(&t) || ssh_auth_failed(&t))
}

/// 运行一次远程命令。`silent` 用于后台检查：只使用本次运行中记住的凭据，任何情况下都不弹出对话框。
pub async fn run(eng: &Arc<Engine>, root: &Path, remote: &str, silent: bool, build: impl Fn() -> GitCmd) -> Result<GitOutput> {
    let key = (base::common_dir(root).unwrap_or_else(|_| root.to_path_buf()), remote.to_string());
    let lock = eng.state.get::<Queues>().0.lock().entry(key).or_default().clone();
    let ctx = crate::task::current();
    let _g = tokio::select! {
        g = lock.lock() => g,
        _ = ctx.cancel.cancelled() => return Err(RpcError::canceled()),
    };
    authenticated(eng, root, silent, build).await
}

/// 接上凭据对话框。认证失败时清掉用过的凭据并自动再问一次；用户取消提问等于取消命令。
pub async fn authenticated(eng: &Arc<Engine>, root: &Path, silent: bool, build: impl Fn() -> GitCmd) -> Result<GitOutput> {
    let batch = eng.secrets.batch(&crate::task::current());
    let mut retry = None;
    loop {
        // 同一批次里已经取消过一次提问，不再继续其余远程。
        if batch.canceled() {
            return Err(RpcError::canceled());
        }
        let s = AuthSession::new(eng, root, silent, &batch, retry.clone());
        let mut c = build().remote(&s.id);
        if silent {
            c = c.env("GCM_INTERACTIVE", "never");
        }
        let r = crate::task::scope(s.ctx.clone(), c.run()).await;
        // 改用凭据助手后重跑，不计入重试次数。
        if s.use_helper() {
            continue;
        }
        if s.canceled() {
            return Err(RpcError::canceled());
        }
        let o = r?;
        if !auth_failed(&o) {
            s.succeeded(eng);
            return Ok(o);
        }
        s.failed(eng);
        let text = o.all_text();
        // 没有询问过时，只有“Authentication failed”值得再试：git 已让凭据助手丢弃旧密码，这次会来询问。
        let worth = http_auth_failed(&text) && (s.asked() || text.to_lowercase().contains("authentication failed"));
        // ssh 自己已重复询问过多次，留给用户下次重试。
        if silent || retry.is_some() || !worth {
            return Ok(o);
        }
        retry = Some(s.username().unwrap_or_default());
    }
}

pub fn error(o: &GitOutput, command: &str) -> RpcError {
    let mut e = o.to_error(command);
    if auth_failed(o) {
        e.code = "authFailed".into();
    }
    e
}

pub fn root_error(root: &Path, command: &str, o: &GitOutput) -> RootError {
    let e = RootError::new(root, o.to_error(command).message);
    if auth_failed(o) { e.reason("authFailed") } else { e }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_auth_failures() {
        assert!(http_auth_failed("fatal: Authentication failed for 'https://x/'"));
        assert!(http_auth_failed("remote: x\nfatal: unable to access 'https://x/': The requested URL returned error: 403"));
        assert!(http_auth_failed("fatal: repository 'https://x/' not found"));
        assert!(!http_auth_failed("fatal: couldn't find remote ref x"));
        // 用户取消对话框不算认证失败。
        assert!(!http_auth_failed("fatal: could not read Username for 'https://x': terminal prompts disabled"));
        assert!(ssh_auth_failed("git@h: Permission denied (publickey)."));
        assert!(!ssh_auth_failed("error: unable to unlink old 'a': Permission denied"));
    }
}
