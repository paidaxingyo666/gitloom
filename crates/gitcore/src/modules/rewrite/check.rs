//! 历史改写的前置条件，顺序与 GitCommitEditingActionBase 一致。
use super::plan::range;
use super::support::*;
use crate::base::{self, check_ref};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::RepoState;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Reword,
    Squash,
    Drop,
    SplitChanges,
    UndoCommit,
    Interactive,
}

#[derive(Deserialize)]
pub struct CheckArgs {
    pub root: PathBuf,
    pub commits: Vec<String>,
    #[serde(default)]
    pub action: Option<Action>,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Blocked {
    OperationInProgress,
    NotInCurrentBranch,
    MergeCommitInRange,
    InitialCommit,
    PushedToProtected,
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub blocked: Option<Blocked>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protected_branch: Option<String>,
    pub pushed: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub initial_commit: bool,
}

/// 从最旧的选中提交（含）到 HEAD 的历史。
#[derive(Debug, Clone, Default)]
pub struct History {
    /// 由旧到新；第一项是最旧的选中提交。
    pub commits: Vec<(String, Vec<String>)>,
    pub linear: bool,
}

impl History {
    /// 最旧提交的第一父提交；根提交为 None。
    pub fn base(&self) -> Option<&str> {
        self.commits.first()?.1.first().map(|s| s.as_str())
    }
}

/// 包含这些提交的远程分支：返回（受保护的分支名，是否已推送到任何远程分支）。
pub async fn protected_containing(eng: &Arc<Engine>, root: &Path, commits: &[String]) -> Result<(Option<String>, bool)> {
    let remotes = GitCmd::new(eng, root, "remote").silent().run_ok().await?.lines();
    let mut pushed = false;
    // 分批避免 Windows 命令行超长。
    for chunk in commits.chunks(200) {
        let o = GitCmd::new(eng, root, "for-each-ref")
            .arg("--format=%(refname)%00%(symref)")
            .args(chunk.iter().flat_map(|c| ["--contains".to_string(), c.clone()]))
            .arg("refs/remotes")
            .silent()
            .run_ok()
            .await?;
        for l in o.lines() {
            let (name, symref) = l.split_once('\0').unwrap_or((&l, ""));
            let Some(name) = name.strip_prefix("refs/remotes/").filter(|_| symref.is_empty()) else { continue };
            pushed = true;
            // 远程名可能含斜杠，取最长匹配。
            let short = remotes.iter().filter_map(|r| name.strip_prefix(r.as_str())?.strip_prefix('/')).min_by_key(|s| s.len()).or_else(|| name.split_once('/').map(|x| x.1)).unwrap_or(name);
            if base::is_protected(eng, short) {
                return Ok((Some(name.to_string()), true));
            }
        }
    }
    Ok((None, pushed))
}

pub async fn check(eng: &Arc<Engine>, root: &Path, commits: &[String], action: Option<Action>) -> Result<(Check, History)> {
    if commits.is_empty() {
        return Err(RpcError::invalid("No commits selected"));
    }
    let mut hashes: Vec<String> = vec![];
    for c in commits {
        let h = resolve(eng, root, check_ref(c)?).await?;
        if !hashes.contains(&h) {
            hashes.push(h);
        }
    }
    let mut out = Check::default();
    let (protected, pushed) = protected_containing(eng, root, &hashes).await?;
    out.pushed = pushed;
    let blocked = |mut c: Check, b: Blocked| {
        c.blocked = Some(b);
        Ok((c, History::default()))
    };
    let head = require_head(eng, root).await?;
    let only_head = hashes == [head.clone()];
    let state = base::repo_state(eng, root).await?;
    match state {
        RepoState::Normal | RepoState::Detached | RepoState::Bisecting => {}
        // 变基停下时可以改写 HEAD 的消息或撤销它，这些都不需要再启动一次变基。
        RepoState::Rebasing if only_head && matches!(action, Some(Action::Reword | Action::UndoCommit)) => {}
        _ => return blocked(out, Blocked::OperationInProgress),
    }
    for h in &hashes {
        if !is_ancestor(eng, root, h, "HEAD").await? {
            return blocked(out, Blocked::NotInCurrentBranch);
        }
    }
    // 线性历史中，全部选中提交的公共祖先就是其中最旧的一个。
    let oldest = if hashes.len() == 1 { hashes[0].clone() } else { common_ancestor(eng, root, &hashes).await?.unwrap_or_default() };
    if !hashes.contains(&oldest) {
        return blocked(out, Blocked::MergeCommitInRange);
    }
    let list = range(eng, root, "HEAD", Some(&format!("{oldest}^@"))).await?;
    let mut history = History { linear: list.iter().all(|c| c.1.len() <= 1), commits: list };
    // 有合并时，先于最旧提交出现的侧分支提交与改写无关，但仍须保证它排在第一位供 base() 使用。
    if let Some(i) = history.commits.iter().position(|c| c.0 == oldest) {
        let c = history.commits.remove(i);
        history.commits.insert(0, c);
    }
    let selected = |c: &&(String, Vec<String>)| hashes.contains(&c.0);
    let selected_merge = history.commits.iter().filter(selected).any(|c| c.1.len() > 1);
    let head_reword = only_head && action == Some(Action::Reword);
    if (selected_merge && !head_reword) || (hashes.len() > 1 && !history.linear) {
        return blocked(out, Blocked::MergeCommitInRange);
    }
    out.initial_commit = history.base().is_none();
    if out.initial_commit && (hashes.len() > 1 || action == Some(Action::UndoCommit)) {
        return blocked(out, Blocked::InitialCommit);
    }
    if protected.is_some() {
        out.protected_branch = protected;
        return blocked(out, Blocked::PushedToProtected);
    }
    Ok((out, history))
}

/// 执行前重新检查一遍；菜单显示与真正执行之间仓库可能已变化。
pub async fn require(eng: &Arc<Engine>, root: &Path, commits: &[String], action: Action) -> Result<History> {
    let (c, h) = check(eng, root, commits, Some(action)).await?;
    match c.blocked {
        None => Ok(h),
        Some(_) => Err(RpcError::new("rewriteBlocked", "Commits cannot be edited").with(serde_json::to_value(c)?)),
    }
}
