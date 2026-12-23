//! 变基的执行循环：开始、交互式、继续、跳过、中止。
use super::memory;
use super::support::*;
use super::todo::{self, Edit};
use super::{editor, plan, saved, Outcome, RebaseAction, RebaseEntry, RebaseOptions};
use crate::base::{self, check_ref, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::branch::multi::disambiguate;
use crate::types::{HistoryResult, RepoState};
use std::path::Path;
use std::sync::Arc;

const OPERATION: &str = "rebase";

#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    Start(Vec<String>),
    Continue,
    Skip,
}

fn rebase_dir(root: &Path) -> Result<Option<std::path::PathBuf>> {
    let g = base::git_dir(root)?;
    Ok(["rebase-merge", "rebase-apply"].iter().map(|d| g.join(d)).find(|d| d.is_dir() && !d.join("applying").exists()))
}

fn read_state(root: &Path, name: &str) -> Option<String> {
    let s = std::fs::read_to_string(rebase_dir(root).ok()??.join(name)).ok()?;
    Some(s.trim().to_string()).filter(|s| !s.is_empty())
}

async fn arguments(eng: &Arc<Engine>, root: &Path, o: &RebaseOptions, edit: &Edit) -> Result<Vec<String>> {
    let v = git_version(eng, root).await?;
    let mut a: Vec<String> = vec![];
    // 自行排好顺序的 todo 不能再被 autosquash 重排；2.44 之前非交互式不支持 autosquash。
    let interactive = !matches!(edit, Edit::Keep) || o.autosquash;
    if interactive {
        a.push("--interactive".into());
        a.push(if matches!(edit, Edit::Keep) { "--autosquash" } else { "--no-autosquash" }.into());
    }
    if o.rebase_merges {
        a.push(if v >= (2, 22) { "--rebase-merges" } else { "--preserve-merges" }.into());
    }
    if o.keep_empty {
        a.push("--keep-empty".into());
    }
    if o.update_refs {
        a.push("--update-refs".into());
    }
    a.extend(sign_arg(eng));
    if let Some(onto) = &o.onto {
        a.push("--onto".into());
        a.push(check_ref(onto)?.into());
    }
    a.push(if o.root { "--root".into() } else { check_ref(&o.upstream)?.into() });
    if let Some(b) = &o.branch {
        a.push(check_ref(b)?.into());
    }
    Ok(a)
}

/// 循环执行直到成功或需要用户介入，对应 GitRebaseProcess.rebaseSingleRoot。
async fn drive(eng: &Arc<Engine>, root: &Path, mut mode: Mode, edit: Edit, keep_messages: bool, previous: &str, onto: Option<&str>) -> Result<HistoryResult> {
    let (session, trouble) = editor::open(eng, root, edit, keep_messages);
    let mut can_stage = true;
    loop {
        let cmd = GitCmd::new(eng, root, "rebase").editor_session(session.id());
        let resuming = !matches!(mode, Mode::Start(_));
        let out = match &mode {
            Mode::Start(args) => cmd.args(args.iter().cloned()),
            Mode::Continue => cmd.arg("--continue"),
            Mode::Skip => cmd.arg("--skip"),
        }
        .run()
        .await?;
        let in_progress = rebase_dir(root)?.is_some();
        let trouble = trouble.take();
        if out.ok() && trouble.is_none() {
            if in_progress {
                return Ok(HistoryResult::StoppedForEdit { commit: stopped_at(eng, root).await? });
            }
            return finished(eng, root, previous, onto).await;
        }
        if let Some(e) = trouble {
            // 在提交消息阶段取消：变基停在原地，与“停下编辑”同样处理。
            if in_progress && e.is_canceled() && !crate::task::current().cancel.is_cancelled() {
                return Ok(HistoryResult::StoppedForEdit { commit: stopped_at(eng, root).await? });
            }
            return Err(e);
        }
        let unmerged = base::unmerged_files(eng, root).await?;
        if in_progress && !unmerged.is_empty() {
            return Ok(HistoryResult::Conflicts { files: unmerged });
        }
        let text = out.all_text();
        let lower = text.to_lowercase();
        match base::classify(&out) {
            Failure::LocalChanges(files) => return Ok(HistoryResult::LocalChanges { files }),
            Failure::Untracked(files) => return Ok(HistoryResult::Untracked { files }),
            _ => {}
        }
        if in_progress && !resuming_exec(root) && ["is now empty", "nothing to commit", "no changes - did you forget"].iter().any(|s| lower.contains(s)) {
            // --skip 会丢弃工作区改动，只有确实什么都没有时才能自动跳过。
            if changed_files(eng, root).await?.is_empty() {
                mode = Mode::Skip;
                continue;
            }
        }
        if resuming && in_progress && lower.contains("must edit all merge conflicts") {
            if can_stage && stage_partially_staged(eng, root).await? {
                can_stage = false;
                continue;
            }
            return Ok(HistoryResult::LocalChanges { files: unstaged(eng, root).await? });
        }
        if !in_progress && (lower.contains("you have unstaged changes") || lower.contains("your index contains uncommitted changes")) {
            return Ok(HistoryResult::LocalChanges { files: changed_files(eng, root).await? });
        }
        return Ok(failed(&out));
    }
}

/// 最后执行的是 exec：它的输出里可能有任何文字，不能据此判断“空提交”。
fn resuming_exec(root: &Path) -> bool {
    read_state(root, "done").and_then(|d| d.lines().last().map(|l| l.starts_with("exec ") || l.starts_with("x "))).unwrap_or(false)
}

async fn stopped_at(eng: &Arc<Engine>, root: &Path) -> Result<String> {
    if let Some(s) = read_state(root, "stopped-sha") {
        if let Some(h) = base::rev_parse(eng, root, &s).await? {
            return Ok(h);
        }
    }
    require_head(eng, root).await
}

async fn finished(eng: &Arc<Engine>, root: &Path, previous: &str, onto: Option<&str>) -> Result<HistoryResult> {
    let head = require_head(eng, root).await?;
    let up_to_date = head == previous;
    let mut count = GitCmd::new(eng, root, "rev-list").args(["--count", "--no-merges", &head]);
    if let Some(o) = onto {
        count = count.args(["--not", o]);
    }
    let commits: usize = count.silent().run_ok().await?.text().trim().parse().unwrap_or(0);
    let forward = !up_to_date && is_ancestor(eng, root, previous, &head).await?;
    Ok(HistoryResult::Success {
        head,
        previous_head: previous.into(),
        up_to_date: up_to_date.then_some(true),
        fast_forward: forward.then_some(true),
        commits: (!up_to_date && !forward).then_some(commits),
    })
}

struct Porcelain {
    index: char,
    work: char,
    path: String,
}

async fn tracked_status(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Porcelain>> {
    let o = GitCmd::new(eng, root, "status").args(["--porcelain", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=dirty"]).silent().run_ok().await?;
    Ok(base::split_z(&o.stdout)
        .into_iter()
        .filter_map(|e| {
            let mut c = e.chars();
            let (index, work) = (c.next()?, c.next()?);
            Some(Porcelain { index, work, path: e.get(3..)?.to_string() })
        })
        .collect())
}

async fn unstaged(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    Ok(tracked_status(eng, root).await?.into_iter().filter(|p| p.work != ' ').map(|p| p.path).collect())
}

/// 冲突解决并暂存后又被编辑过的文件：全部未暂存改动都落在已有暂存内容的文件上时，替用户补暂存。
async fn stage_partially_staged(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let all = tracked_status(eng, root).await?;
    let conflicted = |p: &Porcelain| p.index == 'U' || p.work == 'U' || (p.index == p.work && matches!(p.index, 'A' | 'D'));
    if all.is_empty() || all.iter().any(|p| conflicted(p) || p.index == ' ' || !matches!(p.work, ' ' | 'M' | 'D')) {
        return Ok(false);
    }
    stage_tracked(eng, root).await?;
    Ok(true)
}

async fn stage_tracked(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    GitCmd::new(eng, root, "add").args(["-u", "--", ":/"]).run_ok().await.map(|_| ())
}

/// 启动变基。前置检查、保存本地改动、失败时恢复现场都在这里。
pub async fn start(eng: &Arc<Engine>, root: &Path, o: &RebaseOptions, edit: Edit, save_changes: bool) -> Result<Outcome> {
    require_idle(eng, root).await?;
    let head = require_head(eng, root).await?;
    let o = &exact_bases(eng, root, o).await?;
    let previous = match &o.branch {
        Some(b) => resolve(eng, root, &disambiguate(eng, root, b).await?).await?,
        None => head,
    };
    let args = arguments(eng, root, o, &edit).await?;
    // 解析失败留给 git 报告，这里只用于统计。
    let onto = match o.onto.as_deref().or((!o.root).then_some(o.upstream.as_str())) {
        Some(r) => base::rev_parse(eng, root, r).await?,
        None => None,
    };
    if save_changes && base::has_local_changes(eng, root).await? {
        // 与变基本身的失败区分：此时什么都还没开始。
        saved::save(eng, root, OPERATION).await.map_err(|e| if e.is_canceled() { e } else { RpcError { code: "saveFailed".into(), ..e } })?;
    }
    let result = Box::pin(drive(eng, root, Mode::Start(args), edit, false, &previous, onto.as_deref())).await;
    let saved_now = saved::is_saved(root, OPERATION).filter(|_| save_changes);
    match result {
        Ok(result) => {
            let mut out = Outcome::from(result);
            if saved_now.is_some() {
                saved::settle(eng, root, OPERATION, rebase_dir(root)?.is_none(), &mut out).await?;
            }
            Ok(out)
        }
        Err(e) => {
            shield(async {
                if rebase_dir(root)?.is_some() {
                    GitCmd::new(eng, root, "rebase").arg("--abort").run_ok().await?;
                }
                if saved_now.is_some() {
                    saved::restore(eng, root, OPERATION).await?;
                }
                Ok::<_, RpcError>(())
            })
            .await?;
            Err(e)
        }
    }
}

pub async fn run_interactive(eng: &Arc<Engine>, root: &Path, o: &RebaseOptions, entries: Vec<RebaseEntry>, save_changes: bool) -> Result<Outcome> {
    require_idle(eng, root).await?;
    require_head(eng, root).await?;
    let normalized = todo::normalize(&entries)?;
    let o = &exact_bases(eng, root, o).await?;
    if let Some(steps) = memory_steps(eng, root, o, &normalized).await? {
        if let Some(out) = Box::pin(memory::run(eng, root, steps, "interactive rebase", save_changes)).await? {
            return out.undoable(eng, root).await;
        }
    }
    if o.rebase_merges {
        let p = Box::pin(plan::plan(eng, root, o)).await?;
        if p.has_merges && !p.same_order(&entries) {
            return Err(todo::reordered());
        }
    }
    let same_branch = o.branch.is_none();
    let out = Box::pin(start(eng, root, o, Edit::Full(entries), save_changes)).await?;
    // 切换过分支时 reset --keep 会移动错误的分支，不提供撤销。
    if same_branch { out.undoable(eng, root).await } else { Ok(out) }
}

/// 能否走内存变基：基底是 HEAD 的祖先、历史线性、没有停下编辑、所有消息已给出。
async fn memory_steps(eng: &Arc<Engine>, root: &Path, o: &RebaseOptions, n: &todo::Normalized) -> Result<Option<memory::Plan>> {
    if o.branch.is_some() || o.onto.is_some() || o.update_refs || n.entries.is_empty() || config_bool(eng, root, "rebase.updateRefs").await? {
        return Ok(None);
    }
    if n.entries.iter().any(|e| matches!(e.action, RebaseAction::Edit | RebaseAction::Squash) || (e.action == RebaseAction::Reword && !n.messages.iter().any(|m| m.0 == e.hash))) {
        return Ok(None);
    }
    let base = if o.root {
        None
    } else {
        let b = resolve(eng, root, check_ref(&o.upstream)?).await?;
        if !is_ancestor(eng, root, &b, "HEAD").await? {
            return Ok(None);
        }
        Some(b)
    };
    let range = plan::range(eng, root, "HEAD", base.as_deref()).await?;
    if range.iter().any(|(_, p)| p.len() > 1) {
        return Ok(None);
    }
    let set: std::collections::HashSet<&str> = range.iter().map(|c| c.0.as_str()).collect();
    if set.len() != n.entries.len() || !n.entries.iter().all(|e| set.contains(e.hash.as_str())) {
        return Ok(None);
    }
    Ok(Some(memory::Plan::new(base, n)))
}

pub async fn resume(eng: &Arc<Engine>, root: &Path, mode: Mode, stage_all: bool, keep_messages: bool) -> Result<Outcome> {
    if base::repo_state(eng, root).await? != RepoState::Rebasing {
        return Err(no_operation());
    }
    let previous = match read_state(root, "orig-head") {
        Some(h) => h,
        None => require_head(eng, root).await?,
    };
    let onto = read_state(root, "onto");
    if mode == Mode::Continue {
        let files = base::unmerged_files(eng, root).await?;
        if !files.is_empty() {
            let mut out = Outcome::from(HistoryResult::Conflicts { files });
            out.saved_changes = saved::is_saved(root, OPERATION);
            return Ok(out);
        }
        if stage_all {
            stage_tracked(eng, root).await?;
        }
    }
    let mut out = Outcome::from(Box::pin(drive(eng, root, mode, Edit::Keep, keep_messages, &previous, onto.as_deref())).await?);
    saved::settle(eng, root, OPERATION, rebase_dir(root)?.is_none(), &mut out).await?;
    Ok(out)
}

pub async fn abort(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    if base::repo_state(eng, root).await? != RepoState::Rebasing {
        return Err(no_operation());
    }
    GitCmd::new(eng, root, "rebase").arg("--abort").run_ok().await?;
    saved::restore_or_fail(eng, root, OPERATION).await
}
