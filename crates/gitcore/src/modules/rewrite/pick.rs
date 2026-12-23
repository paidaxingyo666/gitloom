//! cherry-pick 与 revert。逐个提交执行（不用 git 自带的批量序列），这样每个提交可以单独报告、跳过；
//! 中途停下时把剩余提交记在 git 目录里，继续后自动往下执行。
use super::check::protected_containing;
use super::support::*;
use super::todo::Edit;
use super::{editor, saved, Outcome};
use crate::base::{self, check_ref, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::types::HistoryResult;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    Pick,
    Revert,
}

impl Op {
    fn command(self) -> &'static str {
        match self {
            Op::Pick => "cherry-pick",
            Op::Revert => "revert",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartArgs {
    pub root: PathBuf,
    commits: Vec<String>,
    #[serde(default)]
    no_commit: bool,
    mainline: Option<u32>,
    #[serde(default)]
    save_changes: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct Queue {
    op: Op,
    /// 停在这个提交上。
    current: Option<String>,
    rest: Vec<String>,
    applied: Vec<String>,
    skipped: Vec<String>,
    mainline: Option<u32>,
    #[serde(default)]
    no_commit: bool,
    start_head: String,
    /// 停下时的 HEAD：HEAD 变了且操作标记已消失，说明用户已自行提交。
    stop_head: String,
    /// 停下时所在的分支，游离状态为 None。
    #[serde(default)]
    branch: Option<String>,
}

fn queue_file(root: &Path) -> Result<PathBuf> {
    Ok(base::git_dir(root)?.join("gitloom").join("pick-queue.json"))
}
fn load_queue(root: &Path) -> Result<Option<Queue>> {
    let path = queue_file(root)?;
    let Some(b) = crate::util::read_data(&path)? else { return Ok(None) };
    serde_json::from_slice(&b).or_else(|_| {
        // 当作没有队列会悄悄丢掉其余提交。移走后报告一次，用户再次继续时只处理当前提交。
        let bak = path.with_extension("json.bak");
        crate::util::write_atomic(&bak, &b)?;
        crate::util::discard(&path, b"null")?;
        Err(RpcError::new("queueDamaged", format!("The list of remaining commits is damaged and was moved to {}. Repeat the action to finish only the current commit, then apply the others again", bak.display())).with(serde_json::json!({ "path": bak })))
    })
}
fn save_queue(root: &Path, q: &Queue) -> Result<()> {
    crate::util::write_atomic(&queue_file(root)?, &serde_json::to_vec(q)?)
}
fn clear_queue(root: &Path) -> Result<()> {
    crate::util::discard(&queue_file(root)?, b"null")
}

/// 从停下的位置起，用户提交了结果：HEAD 离开 `stop_head` 的那一步必须是提交。
/// 只看 HEAD 前进不够，`cherry-pick --abort` 之后拉取或切换分支同样会前进。
async fn committed_after_stop(eng: &Arc<Engine>, root: &Path, q: &Queue) -> Result<bool> {
    let o = GitCmd::new(eng, root, "log").args(["-g", "-n", "200", "--format=%H %gs", "HEAD", "--"]).silent().run().await?;
    let lines = o.lines();
    // 由新到旧；取最近一次离开 stop_head 的记录。
    let left = lines.windows(2).find(|w| w[1].starts_with(&q.stop_head) && !w[0].starts_with(&q.stop_head));
    let Some((_, action)) = left.and_then(|w| w[0].split_once(' ')) else { return Ok(false) };
    // 提交还原结果时，git 记录的就是普通的 commit。
    Ok(action.starts_with("commit (cherry-pick):") || (q.op == Op::Revert && action.starts_with("commit:")))
}

/// 正在进行的 cherry-pick / revert。变基期间也会有 CHERRY_PICK_HEAD，须先排除。
fn ongoing(root: &Path) -> Result<Option<Op>> {
    let g = base::git_dir(root)?;
    if g.join("rebase-merge").exists() || g.join("rebase-apply").exists() {
        return Ok(None);
    }
    if g.join("CHERRY_PICK_HEAD").exists() {
        return Ok(Some(Op::Pick));
    }
    if g.join("REVERT_HEAD").exists() {
        return Ok(Some(Op::Revert));
    }
    // 命令行发起的批量操作，在用户手工提交当前项之后只剩 sequencer 目录。
    Ok(match std::fs::read_to_string(g.join("sequencer").join("todo")) {
        Ok(t) if t.starts_with("revert") => Some(Op::Revert),
        Ok(t) if t.starts_with("pick") => Some(Op::Pick),
        _ => None,
    })
}

enum Step {
    Done,
    Empty,
    Stop(HistoryResult),
}

async fn files_of(eng: &Arc<Engine>, root: &Path, commit: &str) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "diff-tree").args(["--root", "--no-commit-id", "-r", "-m", "--first-parent", "-z", "--name-only", "--no-renames", commit]).silent().run().await?;
    Ok(base::split_z(&o.stdout))
}

async fn classify(eng: &Arc<Engine>, root: &Path, op: Op, commit: Option<&str>, out: &GitOutput) -> Result<Step> {
    static OVERWRITTEN: Lazy<Regex> = Lazy::new(|| Regex::new(r"local changes would be overwritten by [a-z-]+").unwrap());
    if out.ok() {
        return Ok(Step::Done);
    }
    let unmerged = base::unmerged_files(eng, root).await?;
    if !unmerged.is_empty() {
        return Ok(Step::Stop(HistoryResult::Conflicts { files: unmerged }));
    }
    let mut result = match base::classify(out) {
        Failure::LocalChanges(files) => Some(HistoryResult::LocalChanges { files }),
        Failure::Untracked(files) => Some(HistoryResult::Untracked { files }),
        _ => None,
    };
    if result.is_none() && OVERWRITTEN.is_match(&out.all_text().to_lowercase()) {
        // 这种拒绝没有文件清单（暂存区与 HEAD 不同就会拒绝），优先列出与该提交相交的文件。
        let local = changed_files(eng, root).await?;
        let touched = match commit {
            Some(c) => files_of(eng, root, c).await?,
            None => vec![],
        };
        let both: Vec<String> = local.iter().filter(|f| touched.contains(f)).cloned().collect();
        result = Some(HistoryResult::LocalChanges { files: if both.is_empty() { local } else { both } });
    }
    if ongoing(root)? == Some(op) {
        if result.is_some() {
            // 什么都没应用却留下进行中的标记，清掉以便保存改动后重试。
            GitCmd::new(eng, root, op.command()).arg("--quit").silent().run().await?;
        } else if GitCmd::new(eng, root, "diff").args(["--cached", "--quiet", "HEAD"]).silent().run().await?.ok() {
            return Ok(Step::Empty);
        }
    }
    // revert 结果为空时 git 不留下进行中标记，只有 commit 的提示。
    if result.is_none() && ongoing(root)?.is_none() && ["nothing to commit", "nothing added to commit", "no changes added to commit"].iter().any(|s| out.all_text().contains(s)) {
        return Ok(Step::Empty);
    }
    Ok(Step::Stop(result.unwrap_or_else(|| failed(out))))
}

async fn skip_current(eng: &Arc<Engine>, root: &Path, op: Op) -> Result<GitOutput> {
    if ongoing(root)?.is_none() {
        return Ok(GitOutput { code: 0, stdout: vec![], stderr: String::new() });
    }
    GitCmd::new(eng, root, op.command()).config(COMMENT_CHAR).arg("--skip").run().await
}

async fn is_merge(eng: &Arc<Engine>, root: &Path, commit: &str) -> Result<bool> {
    Ok(base::rev_parse(eng, root, &format!("{commit}^2")).await?.is_some())
}

/// 改动已经暂存、只是提交这一步失败（签名、钩子）时，cherry-pick 会留下 CHERRY_PICK_HEAD，revert 却什么都不留，
/// 既不能继续也不能中止。补上标记，两者就一致了。
async fn mark_reverting(eng: &Arc<Engine>, root: &Path, commit: &str) -> Result<()> {
    if ongoing(root)?.is_none() && !GitCmd::new(eng, root, "diff").args(["--cached", "--quiet", "HEAD"]).silent().run().await?.ok() {
        GitCmd::new(eng, root, "update-ref").args(["REVERT_HEAD", commit]).run_ok().await?;
    }
    Ok(())
}

/// 停在队首的提交上。只要 git 仍处于进行中状态就要记下剩余提交：签名、钩子失败等同样会停在这里，
/// 处理好之后由用户继续。
fn stop_at(root: &Path, q: &mut Queue, r: HistoryResult) -> Result<Option<HistoryResult>> {
    if ongoing(root)?.is_some() {
        q.current = Some(q.rest.remove(0));
        save_queue(root, q)?;
    }
    Ok(Some(r))
}

/// 依次执行队列，直到完成或停下。
async fn run(eng: &Arc<Engine>, root: &Path, q: &mut Queue) -> Result<Option<HistoryResult>> {
    while let Some(commit) = q.rest.first().cloned() {
        q.stop_head = require_head(eng, root).await?;
        q.branch = base::current_branch(eng, root).await?;
        let mut cmd = GitCmd::new(eng, root, q.op.command()).config(COMMENT_CHAR).args(sign_arg(eng).filter(|_| !q.no_commit));
        if q.no_commit {
            cmd = cmd.arg("--no-commit");
        }
        match q.op {
            Op::Pick => {
                let suffix = eng.settings.get().git.cherry_pick_add_suffix && protected_containing(eng, root, &[commit.clone()]).await?.0.is_some();
                cmd = cmd.arg_if(suffix, "-x");
            }
            Op::Revert => cmd = cmd.arg("--no-edit"),
        }
        if let Some(m) = q.mainline {
            // 对非合并提交传 -m 会被 git 拒绝。
            if is_merge(eng, root, &commit).await? {
                cmd = cmd.arg("-m").arg(m.to_string());
            }
        }
        let out = cmd.arg(&commit).run().await?;
        match classify(eng, root, q.op, Some(&commit), &out).await? {
            Step::Done => q.applied.push(commit),
            Step::Empty => {
                let o = skip_current(eng, root, q.op).await?;
                if !o.ok() {
                    return stop_at(root, q, failed(&o));
                }
                q.skipped.push(commit);
            }
            Step::Stop(r) => {
                if q.op == Op::Revert && !q.no_commit && matches!(r, HistoryResult::Error { .. }) {
                    mark_reverting(eng, root, &commit).await?;
                }
                return stop_at(root, q, r);
            }
        }
        q.rest.remove(0);
    }
    Ok(None)
}

async fn message_for(eng: &Arc<Engine>, root: &Path, op: Op, commits: &[String]) -> Result<String> {
    let mut out = vec![];
    for c in commits {
        let m = full_message(eng, root, c).await?;
        out.push(match op {
            Op::Pick => m,
            Op::Revert => format!("Revert \"{}\"\n\nThis reverts commit {c}.", m.lines().next().unwrap_or_default()),
        });
    }
    Ok(out.join("\n\n"))
}

/// 汇总为返回值，并在操作结束时恢复本地改动。
async fn conclude(eng: &Arc<Engine>, root: &Path, q: Queue, stop: Option<HistoryResult>) -> Result<Outcome> {
    let head = require_head(eng, root).await?;
    let conflicted = matches!(stop, Some(HistoryResult::Conflicts { .. }));
    let stopped = ongoing(root)?.is_some();
    if !stopped {
        clear_queue(root)?;
    }
    let result = match stop {
        Some(r) => r,
        None if q.no_commit && !q.applied.is_empty() => HistoryResult::PendingCommit { message: message_for(eng, root, q.op, &q.applied).await? },
        None => match q.skipped.last() {
            Some(c) if q.applied.is_empty() => HistoryResult::Empty { commit: c.clone() },
            _ => HistoryResult::Success { head, previous_head: q.start_head.clone(), up_to_date: None, fast_forward: None, commits: Some(q.applied.len()) },
        },
    };
    let finished = !stopped && !conflicted && !matches!(result, HistoryResult::PendingCommit { .. });
    let mut out = Outcome::from(result);
    saved::settle(eng, root, q.op.command(), finished, &mut out).await?;
    out.applied = Some(q.applied);
    out.remaining = Some(q.current.into_iter().chain(q.rest).collect());
    out.skipped = q.skipped;
    Ok(out)
}

/// revert 必须从新到旧，否则后面的提交会与尚未还原的改动冲突；调用者给的顺序不可靠，按历史重排。
async fn newest_first(eng: &Arc<Engine>, root: &Path, commits: Vec<String>) -> Result<Vec<String>> {
    if commits.len() < 2 {
        return Ok(commits);
    }
    let mut revs = commits.join("\n") + "\n";
    if let Some(base) = common_ancestor(eng, root, &commits).await? {
        revs += &format!("^{base}^@\n");
    }
    let order = GitCmd::new(eng, root, "rev-list").args(["--topo-order", "--stdin"]).stdin(revs).silent().run_ok().await?.lines();
    Ok(order.into_iter().filter(|h| commits.contains(h)).collect())
}

pub async fn start(eng: &Arc<Engine>, op: Op, a: StartArgs) -> Result<Outcome> {
    let root = &a.root;
    if a.commits.is_empty() || a.mainline == Some(0) {
        return Err(RpcError::invalid("No commits selected"));
    }
    require_idle(eng, root).await?;
    let unmerged = base::unmerged_files(eng, root).await?;
    if !unmerged.is_empty() {
        return Err(RpcError::new("unmerged", "There are unresolved conflicts").with(serde_json::json!({"files": unmerged})));
    }
    let head = require_head(eng, root).await?;
    let mut commits = vec![];
    for c in &a.commits {
        let h = resolve(eng, root, check_ref(c)?).await?;
        if !commits.contains(&h) {
            commits.push(h);
        }
    }
    if op == Op::Revert {
        commits = newest_first(eng, root, commits).await?;
    }
    clear_queue(root)?;
    let saved_here = a.save_changes && saved::save(eng, root, op.command()).await?;
    let mut q = Queue { op, current: None, rest: commits, applied: vec![], skipped: vec![], mainline: a.mainline, no_commit: a.no_commit, start_head: head.clone(), stop_head: head, branch: None };
    match run(eng, root, &mut q).await {
        Ok(stop) => {
            let mut out = conclude(eng, root, q, stop).await?;
            if !saved_here {
                out.saved_changes = None;
            }
            Ok(out)
        }
        Err(e) => {
            recover(eng, root, op, saved_here).await?;
            Err(e)
        }
    }
}

/// 被取消或内部出错：撤掉执行到一半的那个提交，已完成的保留。
async fn recover(eng: &Arc<Engine>, root: &Path, op: Op, restore: bool) -> Result<()> {
    shield(async {
        if ongoing(root)? == Some(op) {
            GitCmd::new(eng, root, op.command()).arg("--abort").run_ok().await?;
        }
        clear_queue(root)?;
        if restore {
            saved::restore(eng, root, op.command()).await?;
        }
        Ok(())
    })
    .await
}

pub async fn resume(eng: &Arc<Engine>, root: &Path, skip: bool) -> Result<Outcome> {
    let head = require_head(eng, root).await?;
    let state = ongoing(root)?;
    let stored = load_queue(root)?;
    let Some(op) = state else {
        // 用户在提交界面提交了冲突结果：标记已消失但 HEAD 前进了，接着做剩余的。
        return match stored {
            Some(mut q)
                if q.current.is_some()
                    && head != q.stop_head
                    && q.branch == base::current_branch(eng, root).await?
                    && is_ancestor(eng, root, &q.stop_head, &head).await?
                    && committed_after_stop(eng, root, &q).await? =>
            {
                q.applied.extend(q.current.take());
                proceed(eng, root, q).await
            }
            _ => {
                clear_queue(root)?;
                Err(no_operation())
            }
        };
    };
    let marker = if op == Op::Pick { "CHERRY_PICK_HEAD" } else { "REVERT_HEAD" };
    // 读不到标记若当作没有，会误判为“队列对不上”而丢掉其余待拣选的提交。
    let current = crate::util::read_data(&base::git_dir(root)?.join(marker))?.map(|b| String::from_utf8_lossy(&b).trim().to_string());
    // 队列与现场对不上说明中途用命令行做过别的操作，队列作废。
    let mut q = stored.filter(|q| q.op == op && q.current == current).unwrap_or_else(|| Queue {
        op,
        current: current.clone(),
        rest: vec![],
        applied: vec![],
        skipped: vec![],
        mainline: None,
        no_commit: false,
        start_head: head.clone(),
        stop_head: head.clone(),
        branch: None,
    });
    if skip {
        let o = skip_current(eng, root, op).await?;
        match classify(eng, root, op, None, &o).await? {
            Step::Stop(r) => return conclude(eng, root, q, Some(r)).await,
            _ => q.skipped.extend(q.current.take()),
        }
        return proceed(eng, root, q).await;
    }
    let files = base::unmerged_files(eng, root).await?;
    if !files.is_empty() {
        return conclude(eng, root, q, Some(HistoryResult::Conflicts { files })).await;
    }
    clean_merge_message(root)?;
    let (session, trouble) = editor::open(eng, root, Edit::Keep, false);
    let mut cmd = GitCmd::new(eng, root, op.command()).config(COMMENT_CHAR);
    for kv in sign_config(eng) {
        cmd = cmd.config(kv);
    }
    let out = cmd.arg("--continue").editor_session(session.id()).run().await?;
    if let Some(e) = trouble.take() {
        return Err(e);
    }
    match classify(eng, root, op, current.as_deref(), &out).await? {
        Step::Done => q.applied.extend(q.current.take()),
        Step::Empty => {
            let o = skip_current(eng, root, op).await?;
            if !o.ok() {
                return conclude(eng, root, q, Some(failed(&o))).await;
            }
            q.skipped.extend(q.current.take());
        }
        Step::Stop(r) => return conclude(eng, root, q, Some(r)).await,
    }
    proceed(eng, root, q).await
}

/// 操作若是在命令行里开始的，MERGE_MSG 末尾的冲突列表以 `#` 注释；而继续时用的注释字符是 0x01，
/// 不先删掉就会进入提交消息。
fn clean_merge_message(root: &Path) -> Result<()> {
    let p = base::git_dir(root)?.join("MERGE_MSG");
    if let Ok(text) = std::fs::read_to_string(&p) {
        let clean = editor::strip_generated(&text);
        if clean != text.trim() {
            crate::util::write_atomic(&p, format!("{clean}\n").as_bytes())?;
        }
    }
    Ok(())
}

async fn proceed(eng: &Arc<Engine>, root: &Path, mut q: Queue) -> Result<Outcome> {
    q.current = None;
    clear_queue(root)?;
    let op = q.op;
    match run(eng, root, &mut q).await {
        Ok(stop) => conclude(eng, root, q, stop).await,
        Err(e) => {
            recover(eng, root, op, true).await?;
            Err(e)
        }
    }
}

/// 只撤销停下的那个提交；之前已成功应用的提交保留（IDEA 逐个执行，行为相同）。
pub async fn abort(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    let Some(op) = ongoing(root)? else {
        clear_queue(root)?;
        return Err(no_operation());
    };
    GitCmd::new(eng, root, op.command()).arg("--abort").run_ok().await?;
    clear_queue(root)?;
    saved::restore_or_fail(eng, root, op.command()).await
}
