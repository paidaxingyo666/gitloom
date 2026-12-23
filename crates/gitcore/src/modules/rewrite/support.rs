//! 本模块内部共用的小工具。
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{clean_error, GitCmd, GitOutput};
use crate::modules::branch::multi::disambiguate;
use crate::task::{self, TaskCtx};
use crate::types::{HistoryResult, RepoState};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// 与 rebase 相同的注释字符：避免以 # 开头的提交消息行被删掉。
pub const COMMENT_CHAR: &str = "core.commentChar=\u{1}";

/// 屏蔽取消。保存/恢复本地改动、写回引用、回滚现场中途停下会留下半成品，因此不可取消。
pub async fn shield<F: Future>(f: F) -> F::Output {
    let ctx = TaskCtx { id: task::current().id, cancel: CancellationToken::new() };
    task::scope(ctx, Box::pin(f)).await
}

#[derive(Default)]
struct VersionCache(Mutex<HashMap<PathBuf, (u32, u32)>>);

pub async fn git_version(eng: &Arc<Engine>, root: &Path) -> Result<(u32, u32)> {
    let exe = eng.git_executable();
    let cache = eng.state.get::<VersionCache>();
    if let Some(v) = cache.0.lock().get(&exe) {
        return Ok(*v);
    }
    let text = GitCmd::new(eng, root, "version").silent().run_ok().await?.text();
    let mut nums = text.split_whitespace().nth(2).unwrap_or("").split('.').map(|s| s.parse().unwrap_or(0));
    let v = (nums.next().unwrap_or(0), nums.next().unwrap_or(0));
    cache.0.lock().insert(exe, v);
    Ok(v)
}

pub async fn config_bool(eng: &Arc<Engine>, root: &Path, key: &str) -> Result<bool> {
    let o = GitCmd::new(eng, root, "config").args(["--type=bool", "--get", key]).silent().run().await?;
    Ok(o.ok() && o.text().trim() == "true")
}

pub async fn config_get(eng: &Arc<Engine>, root: &Path, key: &str) -> Result<Option<String>> {
    let o = GitCmd::new(eng, root, "config").args(["--get", key]).silent().run().await?;
    Ok(o.ok().then(|| o.text().trim_end_matches('\n').to_string()))
}

/// 应用设置里开启签名时的参数；未开启时由 git 自己按 commit.gpgSign 决定。
pub fn sign_arg(eng: &Engine) -> Option<String> {
    let c = eng.settings.get().commit;
    c.gpg_sign.then(|| if c.gpg_key.trim().is_empty() { "--gpg-sign".into() } else { format!("--gpg-sign={}", c.gpg_key.trim()) })
}

/// 继续 cherry-pick / revert 时 git 不接受 --gpg-sign，也不记得开始时传过它，改用配置表达同样的设置。
pub fn sign_config(eng: &Engine) -> Vec<String> {
    let c = eng.settings.get().commit;
    if !c.gpg_sign {
        return vec![];
    }
    let mut v = vec!["commit.gpgSign=true".to_string()];
    if !c.gpg_key.trim().is_empty() {
        v.push(format!("user.signingKey={}", c.gpg_key.trim()));
    }
    v
}

/// 全部提交的公共祖先；历史互不相关时为 None。逐批归并，避免 Windows 命令行超长。
pub async fn common_ancestor(eng: &Arc<Engine>, root: &Path, commits: &[String]) -> Result<Option<String>> {
    let mut base: Option<String> = None;
    for chunk in commits.chunks(200) {
        let o = GitCmd::new(eng, root, "merge-base").arg("--octopus").args(base.take()).args(chunk.iter().cloned()).silent().run().await?;
        base = Some(o.text().trim().to_string()).filter(|s| o.ok() && !s.is_empty());
        if base.is_none() {
            break;
        }
    }
    Ok(base)
}

pub async fn require_head(eng: &Arc<Engine>, root: &Path) -> Result<String> {
    base::head(eng, root).await?.ok_or_else(|| RpcError::new("emptyRepository", "Repository has no commits"))
}

pub async fn resolve(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<String> {
    base::rev_parse(eng, root, rev).await?.ok_or_else(|| RpcError::new("invalidRef", format!("Cannot resolve {rev}")).with(json!({"ref": rev})))
}

pub async fn is_ancestor(eng: &Arc<Engine>, root: &Path, a: &str, b: &str) -> Result<bool> {
    Ok(GitCmd::new(eng, root, "merge-base").args(["--is-ancestor", a, b]).silent().run().await?.ok())
}

/// 基底选的是分支，不能被同名标签顶替。`branch` 由 git rebase 自己按分支解析，保持原样。
pub async fn exact_bases(eng: &Arc<Engine>, root: &Path, o: &super::RebaseOptions) -> Result<super::RebaseOptions> {
    let mut o = o.clone();
    if !o.root {
        o.upstream = disambiguate(eng, root, base::check_ref(&o.upstream)?).await?;
    }
    if let Some(onto) = &mut o.onto {
        *onto = disambiguate(eng, root, base::check_ref(onto)?).await?;
    }
    Ok(o)
}

pub fn in_progress_error(state: RepoState) -> RpcError {
    RpcError::new("operationInProgress", "Another operation is in progress").with(json!({"state": state}))
}

/// 开始新操作前要求没有进行中的操作（二分查找不算）。
pub async fn require_idle(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    match base::repo_state(eng, root).await? {
        RepoState::Normal | RepoState::Detached | RepoState::Bisecting => Ok(()),
        s => Err(in_progress_error(s)),
    }
}

pub fn no_operation() -> RpcError {
    RpcError::new("noOperation", "No operation in progress")
}

/// 与 HEAD 不同的已跟踪文件（含暂存区）。
pub async fn changed_files(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "diff").args(["--name-only", "-z", "--no-renames", "--ignore-submodules=dirty", "HEAD"]).silent().run_ok().await?;
    Ok(base::split_z(&o.stdout))
}

pub fn failed(out: &GitOutput) -> HistoryResult {
    let message = clean_error(&out.all_text());
    HistoryResult::Error { message: if message.is_empty() { format!("exit code {}", out.code) } else { message } }
}

pub fn success(previous: &str, head: &str) -> HistoryResult {
    HistoryResult::Success { head: head.into(), previous_head: previous.into(), up_to_date: (previous == head).then_some(true), fast_forward: None, commits: None }
}

/// 提交的完整消息（按 UTF-8 输出）。
pub async fn full_message(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<String> {
    let o = GitCmd::new(eng, root, "log").args(["-1", "--format=%B", "--encoding=UTF-8", rev, "--"]).silent().run_ok().await?;
    Ok(o.text().trim_end_matches('\n').to_string())
}
