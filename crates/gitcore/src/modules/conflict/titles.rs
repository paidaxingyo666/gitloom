//! 三方合并窗口左右两侧的标题数据，规则取自 GitDefaultMergeDialogCustomizer。
use super::reversed_or_detect;
use crate::base;
use crate::engine::Engine;
use crate::error::Result;
use crate::git::GitCmd;
use crate::types::{LogCommit, Person, RepoState};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CommitRange {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SideTitle {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<Person>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<CommitRange>,
}

impl SideTitle {
    fn kind(kind: &'static str) -> Self {
        Self { kind, ..Default::default() }
    }
    fn commit(kind: &'static str, c: Option<(LogCommit, String)>, hash: String) -> Self {
        let mut t = Self { kind, hash: Some(hash), ..Default::default() };
        if let Some((c, message)) = c {
            t.subject = Some(c.subject);
            t.author = Some(c.author);
            t.time = Some(c.author_time);
            t.message = Some(message);
        }
        t
    }
    fn range(mut self, from: Option<String>, to: &str) -> Self {
        self.range = from.map(|from| CommitRange { from, to: to.into() });
        self
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SideTitles {
    pub left: SideTitle,
    pub right: SideTitle,
    pub state: RepoState,
    pub reversed: bool,
}

async fn commit_info(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Option<(LogCommit, String)>> {
    let o = GitCmd::new(eng, root, "log").args(["-1", "--encoding=UTF-8"]).arg(format!("--format={}%B", base::LOG_FORMAT)).arg(hash).arg("--").silent().run().await?;
    let rec = o.stdout.strip_prefix(b"\x01").and_then(|r| base::parse_log_record(root, r));
    Ok(rec.map(|(c, rest)| (c, String::from_utf8_lossy(rest).trim_end().to_string())))
}

/// 哈希恰好对应唯一一个本地分支（没有本地分支则看远程）时返回其短名。
async fn branch_of(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Option<String>> {
    for prefix in ["refs/heads/", "refs/remotes/"] {
        let o = GitCmd::new(eng, root, "for-each-ref").arg(format!("--points-at={hash}")).arg("--format=%(refname)%09%(symref)").arg(prefix).silent().run_ok().await?;
        let names: Vec<String> = o.lines().iter().filter_map(|l| l.strip_suffix('\t')).filter_map(|r| r.strip_prefix(prefix)).map(String::from).collect();
        match names.len() {
            0 => continue,
            1 => return Ok(names.into_iter().next()),
            _ => return Ok(None),
        }
    }
    Ok(None)
}

pub(super) async fn merge_base(eng: &Arc<Engine>, root: &Path, a: &str, b: &str) -> Result<Option<String>> {
    let o = GitCmd::new(eng, root, "merge-base").args([a, b]).silent().run().await?;
    Ok(o.lines().into_iter().next().filter(|_| o.ok()))
}

fn state_file(root: &Path, name: &str) -> Option<String> {
    let s = std::fs::read_to_string(base::git_dir(root).ok()?.join(name)).ok()?;
    Some(s.trim().to_string()).filter(|s| !s.is_empty())
}

async fn from_files(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    for f in ["rebase-apply/original-commit", "rebase-merge/stopped-sha"] {
        if let Some(h) = state_file(root, f) {
            if let Some(h) = base::rev_parse(eng, root, &h).await? {
                return Ok(Some(h));
            }
        }
    }
    Ok(None)
}

/// 对方提交：GitMergeUtil.resolveMergeHead 的查找顺序。
pub(super) async fn merge_head(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    for r in ["MERGE_HEAD", "CHERRY_PICK_HEAD"] {
        if let Some(h) = base::rev_parse(eng, root, r).await? {
            return Ok(Some(h));
        }
    }
    from_files(eng, root).await
}

/// 正在变基的分支名；变基期间 HEAD 是游离的，名字记在 head-name 里。
fn rebasing_branch(root: &Path) -> Option<String> {
    ["rebase-merge/head-name", "rebase-apply/head-name"].iter().find_map(|f| state_file(root, f)?.strip_prefix("refs/heads/").map(String::from))
}

/// 分支名已知时用 branch，否则退化为只有哈希的 commit。
fn branch_title(branch: Option<String>, hash: &str) -> SideTitle {
    SideTitle { kind: if branch.is_some() { "branch" } else { "commit" }, branch, hash: Some(hash.into()), ..Default::default() }
}

pub async fn side_titles(eng: &Arc<Engine>, root: &Path, reversed: Option<bool>) -> Result<SideTitles> {
    let state = base::repo_state(eng, root).await?;
    let reversed = reversed_or_detect(eng, root, reversed).await?;
    let current = base::current_branch(eng, root).await?;
    // 下面按各状态的默认方向给出左右；调用方显式指定了相反方向时对调，保证标题与内容一致。
    let natural = matches!(state, RepoState::Rebasing | RepoState::Applying);
    let done = |left, right| {
        let (left, right) = if natural == reversed { (left, right) } else { (right, left) };
        Ok(SideTitles { left, right, state, reversed })
    };
    let Some(head) = base::head(eng, root).await? else {
        let left = SideTitle { branch: current, ..SideTitle::kind("local") };
        return Ok(SideTitles { left, right: SideTitle::kind("unknown"), state, reversed });
    };
    match state {
        RepoState::Merging => {
            if let Some(other) = base::rev_parse(eng, root, "MERGE_HEAD").await? {
                let mb = merge_base(eng, root, &head, &other).await?;
                let theirs = branch_title(branch_of(eng, root, &other).await?, &other).range(mb.clone(), &other);
                return done(branch_title(current, &head).range(mb, &head), theirs);
            }
        }
        RepoState::Rebasing => {
            let picked = match base::rev_parse(eng, root, "REBASE_HEAD").await? {
                Some(h) => Some(h),
                None => from_files(eng, root).await?,
            };
            if let Some(h) = picked {
                let mut left = SideTitle::commit("rebaseCommit", commit_info(eng, root, &h).await?, h.clone());
                left.branch = rebasing_branch(root);
                let onto = state_file(root, "rebase-merge/onto").or_else(|| state_file(root, "rebase-apply/onto"));
                let mut right = SideTitle::kind("rebaseOnto");
                if let Some(o) = onto {
                    right.branch = branch_of(eng, root, &o).await?;
                    right = right.range(merge_base(eng, root, &h, &o).await?, &head);
                    right.hash = Some(o);
                }
                return done(left, right);
            }
        }
        RepoState::Applying => {
            // git am：左侧是补丁，提交消息在 final-commit 中。
            let message = state_file(root, "rebase-apply/final-commit");
            let left = SideTitle { subject: message.as_deref().and_then(|m| m.lines().next()).map(String::from), message, ..SideTitle::kind("patch") };
            return done(left, branch_title(current, &head));
        }
        RepoState::CherryPicking | RepoState::Reverting => {
            let (name, kind) = if state == RepoState::CherryPicking { ("CHERRY_PICK_HEAD", "cherryPick") } else { ("REVERT_HEAD", "revert") };
            if let Some(h) = base::rev_parse(eng, root, name).await? {
                let mut left = SideTitle { branch: current, hash: Some(head.clone()), ..SideTitle::kind("local") };
                if kind == "cherryPick" {
                    left = left.range(merge_base(eng, root, &h, &head).await?, &head);
                }
                let info = commit_info(eng, root, &h).await?;
                return done(left, SideTitle::commit(kind, info, h));
            }
        }
        _ => {}
    }
    if reversed {
        // 恢复自动保存的改动：左边是保存的改动，右边是操作之后的分支。
        return Ok(SideTitles { left: SideTitle::kind("stash"), right: branch_title(current, &head), state, reversed });
    }
    let left = SideTitle { branch: current, hash: Some(head), ..SideTitle::kind("local") };
    Ok(SideTitles { left, right: SideTitle::kind("unknown"), state, reversed })
}
