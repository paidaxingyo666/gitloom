//! 日志中的历史改写：改消息、压缩、丢弃、拆分改动。
use super::check::{self, Action, History};
use super::support::*;
use super::todo::{self, Edit};
use super::{apply, memory, rebase, Outcome, RebaseAction, RebaseEntry, RebaseOptions};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::types::HistoryResult;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn short(h: &str) -> &str {
    h.get(..8).unwrap_or(h)
}

pub async fn reword(eng: &Arc<Engine>, root: &Path, commit: &str, message: &str) -> Result<Outcome> {
    let history = Box::pin(check::require(eng, root, &[commit.to_string()], Action::Reword)).await?;
    let message = memory::clean_message(eng, root, message).await?;
    let target = history.commits[0].0.clone();
    if full_message(eng, root, &target).await? == message.trim_end() {
        let head = require_head(eng, root).await?;
        return Ok(success(&head, &head).into());
    }
    let label = format!("reword {}", short(&target));
    memory::relink(eng, root, &history.commits, &target, |c| vec![c.with_message(&message)], &label).await?.undoable(eng, root).await
}

fn options(history: &History) -> RebaseOptions {
    RebaseOptions { upstream: history.base().unwrap_or_default().into(), root: history.base().is_none(), rebase_merges: !history.linear, ..Default::default() }
}

/// 先试内存变基，做不到则退回常规交互式变基（会先保存本地改动，冲突时停下由用户解决）。
async fn rewrite(eng: &Arc<Engine>, root: &Path, history: &History, changes: Vec<RebaseEntry>, label: &str) -> Result<Outcome> {
    let edit = if history.linear {
        let mut entries = changes;
        entries.extend(history.commits.iter().filter(|c| !entries.iter().any(|e| e.hash == c.0)).map(|c| RebaseEntry::new(RebaseAction::Pick, &c.0)).collect::<Vec<_>>());
        let plan = memory::Plan::new(history.base().map(Into::into), &todo::normalize(&entries)?);
        if let Some(out) = Box::pin(memory::run(eng, root, plan, label, true)).await? {
            return out.undoable(eng, root).await;
        }
        Edit::Full(entries)
    } else {
        Edit::Patch(changes)
    };
    Box::pin(rebase::start(eng, root, &options(history), edit, true)).await?.undoable(eng, root).await
}

pub async fn squash(eng: &Arc<Engine>, root: &Path, commits: &[String], message: &str) -> Result<Outcome> {
    if message.trim().is_empty() {
        return Err(RpcError::invalid("Empty commit message"));
    }
    let history = Box::pin(check::require(eng, root, commits, Action::Squash)).await?;
    let selected = select(eng, root, &history, commits).await?;
    if selected.len() < 2 {
        return Err(RpcError::invalid("Select at least two commits"));
    }
    let mut changes: Vec<RebaseEntry> = selected.iter().map(|h| RebaseEntry::new(RebaseAction::Fixup, h)).collect();
    changes[0] = RebaseEntry { action: RebaseAction::Reword, hash: selected[0].clone(), message: Some(message.into()) };
    rewrite(eng, root, &history, changes, &format!("squash {} commits", selected.len())).await
}

pub async fn drop(eng: &Arc<Engine>, root: &Path, commits: &[String]) -> Result<Outcome> {
    let history = Box::pin(check::require(eng, root, commits, Action::Drop)).await?;
    let selected = select(eng, root, &history, commits).await?;
    let mut changes: Vec<RebaseEntry> = selected.iter().map(|h| RebaseEntry::new(RebaseAction::Drop, h)).collect();
    if history.linear {
        // 保持历史顺序：drop 不改变其余提交的相对位置。
        changes = history.commits.iter().map(|c| RebaseEntry::new(if selected.contains(&c.0) { RebaseAction::Drop } else { RebaseAction::Pick }, &c.0)).collect();
    }
    rewrite(eng, root, &history, changes, &format!("drop {} commits", selected.len())).await
}

/// 选中的提交，按历史顺序由旧到新。
async fn select(eng: &Arc<Engine>, root: &Path, history: &History, commits: &[String]) -> Result<Vec<String>> {
    let mut wanted = vec![];
    for c in commits {
        wanted.push(resolve(eng, root, c).await?);
    }
    Ok(history.commits.iter().map(|c| c.0.clone()).filter(|h| wanted.contains(h)).collect())
}

#[derive(Deserialize)]
pub struct SplitArgs {
    pub root: PathBuf,
    commit: String,
    paths: Vec<String>,
    extract: bool,
    message: Option<String>,
}

pub async fn split_changes(eng: &Arc<Engine>, a: SplitArgs) -> Result<Outcome> {
    let root = &a.root;
    let history = Box::pin(check::require(eng, root, &[a.commit.clone()], Action::SplitChanges)).await?;
    let target = history.commits[0].0.clone();
    let head = require_head(eng, root).await?;
    let objects = memory::Objects::new(eng, root, &head).await?;
    let mut wanted = vec![target.clone()];
    wanted.extend(history.base().map(|s| s.to_string()));
    let loaded = objects.load(&wanted).await?;
    let commit = loaded[&target].clone();
    let parent_tree = match history.base() {
        Some(p) => loaded[p].tree.clone(),
        None => objects.empty_tree().await?,
    };
    let paths = apply::with_rename_sources(eng, root, &parent_tree, &commit.tree, &a.paths).await?;
    let rest = apply::graft(eng, root, &commit.tree, &parent_tree, &paths).await?;
    if rest == commit.tree {
        return Err(RpcError::invalid("Selected files are not changed by the commit"));
    }
    if rest == parent_tree {
        return Err(RpcError::new("allChangesSelected", "All changes of the commit are selected"));
    }
    let label = |w: &str| format!("{w} changes of {}", short(&target));
    if a.extract {
        let message = memory::clean_message(eng, root, a.message.as_deref().unwrap_or_default()).await?;
        let split = |c: memory::Commit| {
            let second = c.clone().with_message(&message);
            vec![memory::Commit { tree: rest, ..c }, second]
        };
        return memory::relink(eng, root, &history.commits, &target, split, &label("extract")).await?.undoable(eng, root).await;
    }
    let replaced = memory::Commit { tree: rest, ..commit };
    if history.linear {
        let picks: Vec<String> = history.commits[1..].iter().map(|c| c.0.clone()).collect();
        if let Some(out) = Box::pin(memory::run(eng, root, memory::Plan::replay(replaced.clone(), &picks), &label("drop"), true)).await? {
            return out.undoable(eng, root).await;
        }
    } else if target == head {
        return Err(RpcError::internal("Unexpected history"));
    }
    // 后续提交又改过这些文件：把其余提交常规变基到改写后的提交上，由用户解决冲突。
    let mut objects = objects;
    let replaced = objects.write(replaced).await?;
    objects.flush().await?;
    let o = RebaseOptions { upstream: target, onto: Some(replaced.hash), rebase_merges: !history.linear, ..Default::default() };
    let out = Box::pin(rebase::start(eng, root, &o, Edit::Keep, true)).await?;
    // rebase --onto 的 previous 就是原 HEAD，撤销凭据与内存方式相同。
    Ok(match out.result {
        HistoryResult::Success { .. } => out.undoable(eng, root).await?,
        _ => out,
    })
}
