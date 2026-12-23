//! 交互式变基对话框的初始条目。提交的取舍与 git 生成 todo 时的规则一致。
use super::check::protected_containing;
use super::support::*;
use super::{todo, RebaseEntry, RebaseOptions};
use crate::base::{self, check_ref};
use crate::engine::Engine;
use crate::error::Result;
use crate::git::GitCmd;
use crate::modules::branch::multi::disambiguate;
use crate::types::LogCommit;
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

#[derive(Serialize)]
pub struct PlanCommit {
    #[serde(flatten)]
    commit: LogCommit,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanResult {
    base: Option<String>,
    commits: Vec<PlanCommit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entries: Option<Vec<RebaseEntry>>,
    pub has_merges: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    protected_branch: Option<String>,
}

impl PlanResult {
    /// 条目里的提交是否仍按初始顺序排列（缺少或多余的提交由 todo 校验报告）。
    pub fn same_order(&self, entries: &[RebaseEntry]) -> bool {
        let position = |h: &str| self.commits.iter().position(|c| c.commit.hash == h);
        entries.iter().filter_map(|e| position(&e.hash)).collect::<Vec<_>>().is_sorted()
    }
}

/// `base..tip` 的提交与父提交，由旧到新。
pub async fn range(eng: &Arc<Engine>, root: &Path, tip: &str, base: Option<&str>) -> Result<Vec<(String, Vec<String>)>> {
    let mut c = GitCmd::new(eng, root, "rev-list").args(["--parents", "--topo-order", "--reverse", tip]);
    if let Some(b) = base {
        c = c.args(["--not", b]);
    }
    let o = c.arg("--").silent().run_ok().await?;
    Ok(o.lines()
        .iter()
        .filter_map(|l| {
            let mut w = l.split_whitespace().map(|s| s.to_string());
            Some((w.next()?, w.collect()))
        })
        .collect())
}

pub async fn plan(eng: &Arc<Engine>, root: &Path, o: &RebaseOptions) -> Result<PlanResult> {
    require_head(eng, root).await?;
    let o = &exact_bases(eng, root, o).await?;
    let tip = resolve(eng, root, &disambiguate(eng, root, check_ref(o.branch.as_deref().unwrap_or("HEAD"))?).await?).await?;
    let onto = match &o.onto {
        Some(r) => Some(resolve(eng, root, check_ref(r)?).await?),
        None => None,
    };
    let upstream = if o.root { onto.clone() } else { Some(resolve(eng, root, check_ref(&o.upstream)?).await?) };
    let format = format!("--format={}%B%x00", base::LOG_FORMAT);
    let mut cmd = GitCmd::new(eng, root, "log").args(["--topo-order", "--reverse", "--no-merges", "--encoding=UTF-8", &format]);
    cmd = match &upstream {
        // 与 git 相同：上游已有等价补丁的提交不再重放。
        Some(u) => cmd.args(["--cherry-pick", "--right-only"]).arg(format!("{u}...{tip}")),
        None => cmd.arg(&tip),
    };
    let out = cmd.arg("--").silent().run_ok().await?.stdout;
    let mut commits = vec![];
    let mut rest = &out[..];
    while let Some(i) = rest.iter().position(|b| *b == 1) {
        let Some((commit, tail)) = base::parse_log_record(root, &rest[i + 1..]) else { break };
        let end = tail.iter().position(|b| *b == 0).unwrap_or(tail.len());
        commits.push(PlanCommit { commit, message: String::from_utf8_lossy(&tail[..end]).trim_end_matches('\n').to_string() });
        rest = &tail[end..];
    }
    let mut merges = GitCmd::new(eng, root, "rev-list").args(["--merges", "--max-count=1", &tip]);
    if let Some(u) = &upstream {
        merges = merges.args(["--not", u]);
    }
    let has_merges = !merges.silent().run_ok().await?.stdout.is_empty();
    let entries = if o.autosquash || config_bool(eng, root, "rebase.autoSquash").await? {
        Some(todo::autosquash(&commits.iter().map(|c| (c.commit.hash.clone(), c.message.clone())).collect::<Vec<_>>()))
    } else {
        None
    };
    let hashes: Vec<String> = commits.iter().map(|c| c.commit.hash.clone()).collect();
    let protected_branch = protected_containing(eng, root, &hashes).await?.0;
    Ok(PlanResult { base: onto.or(upstream), commits, entries, has_merges, protected_branch })
}
