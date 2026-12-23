//! Push 对话框的数据：默认目标、待推提交、提交文件。
use super::push::{check_target, Target};
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::branch::multi::*;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// IDEA 对新分支只取前 1000 个；这里对两种情况都截断并另行给出总数。
const LIMIT: usize = 1000;

#[derive(Deserialize)]
pub struct PreviewArgs {
    root: PathBuf,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    target: Option<Target>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    root: PathBuf,
    source: Option<String>,
    target: Option<Target>,
    new_branch: bool,
    protected: bool,
    commits: Vec<LogCommit>,
    total_commits: usize,
    /// 目标就是源分支的上游。
    is_upstream: bool,
    /// 不指定 setUpstream 时推送会顺带设置上游。
    will_set_upstream: bool,
    has_pre_push_hook: bool,
}

pub async fn preview(eng: &Arc<Engine>, a: PreviewArgs) -> Result<Preview> {
    let root = &a.root;
    let mut p = Preview {
        root: root.clone(),
        source: None,
        target: None,
        new_branch: false,
        protected: false,
        commits: vec![],
        total_commits: 0,
        is_upstream: false,
        will_set_upstream: false,
        has_pre_push_hook: false,
    };
    if let Some(t) = &a.target {
        check_target(eng, root, t).await?;
    }
    if base::head(eng, root).await?.is_none() && a.source.is_none() {
        return Ok(p);
    }
    let Some(source) = (match a.source {
        Some(s) => Some(s),
        None => base::current_branch(eng, root).await?,
    }) else {
        return Ok(p);
    };
    base::check_ref(&source)?;
    p.has_pre_push_hook = has_hook(eng, root, "pre-push").await?;
    let branch = branch_info(eng, root, &source).await?;
    let rev = match &branch {
        Some(b) => b.hash.clone(),
        None => base::rev_parse(eng, root, &source).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision: {source}")))?,
    };
    // 推送某个提交时，默认目标取自包含它的分支。
    let owner = match &branch {
        Some(_) => Some(source.clone()),
        None => branch_containing(eng, root, &rev).await?,
    };
    p.source = Some(source);
    let owner_info = match &owner {
        Some(n) => branch_info(eng, root, n).await?,
        None => None,
    };
    let target = match a.target {
        Some(t) => t,
        None => match default_target(eng, root, owner.as_deref(), owner_info.as_ref()).await? {
            Some(t) => t,
            None => return Ok(p),
        },
    };
    let dest = match target.tracking() {
        Some(t) => ref_hash(eng, root, &t).await?,
        None => None,
    };
    p.new_branch = dest.is_none();
    p.protected = base::is_protected(eng, &target.short());
    let up = branch.as_ref().and_then(|b| b.tracked());
    p.is_upstream = up.is_some_and(|(r, b)| r == target.remote && b == target.short());
    p.will_set_upstream = branch.is_some() && p.new_branch && up.is_none();
    let range: Vec<String> = match &dest {
        Some(d) => vec![rev, format!("^{d}")],
        None => vec![rev, "--not".into(), format!("--remotes={}", target.remote)],
    };
    let o = GitCmd::new(eng, root, "log")
        .args([format!("--format={}", base::LOG_FORMAT), format!("--max-count={LIMIT}")])
        .args(range.iter())
        .arg("--")
        .silent()
        .run_ok()
        .await?;
    p.commits = base::parse_log(root, &o.stdout);
    p.total_commits = p.commits.len();
    if p.total_commits == LIMIT {
        p.total_commits = count(eng, root, &range.iter().map(|s| s.as_str()).collect::<Vec<_>>()).await?;
    }
    p.target = Some(target);
    Ok(p)
}

async fn has_hook(eng: &Arc<Engine>, root: &Path, name: &str) -> Result<bool> {
    // --git-path 会考虑 core.hooksPath。
    let o = GitCmd::new(eng, root, "rev-parse").args(["--git-path", &format!("hooks/{name}")]).silent().run_ok().await?;
    let p = root.join(o.text().trim());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
    }
    #[cfg(not(unix))]
    Ok(p.is_file())
}

async fn branch_containing(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<Option<String>> {
    let o = GitCmd::new(eng, root, "for-each-ref").args(["--format=%(refname:lstrip=2)", "--contains", rev, "refs/heads"]).silent().run_ok().await?;
    let names = o.lines();
    let cur = base::current_branch(eng, root).await?;
    Ok(cur.filter(|c| names.contains(c)).or_else(|| names.first().cloned()))
}

/// 顺序：remote.<name>.push 匹配的 refspec → 上游 → origin（或第一个远程）上的同名分支。
async fn default_target(eng: &Arc<Engine>, root: &Path, branch: Option<&str>, info: Option<&BranchInfo>) -> Result<Option<Target>> {
    let names = remotes(eng, root).await?;
    let fallback = names.iter().find(|n| *n == "origin").or_else(|| names.first()).cloned();
    let tracked = info.and_then(|i| i.tracked()).filter(|(r, _)| names.iter().any(|n| n == r));
    let gone = match info.and_then(|i| i.upstream.as_deref()) {
        Some(u) => ref_hash(eng, root, u).await?.is_none(),
        None => false,
    };
    // 上游引用已被删除时 IDEA 视为没有上游。
    let tracked = tracked.filter(|_| !gone);
    let Some(remote) = tracked.map(|t| t.0.to_string()).or(fallback.clone()) else { return Ok(None) };
    if let Some(b) = branch {
        let specs = config_all(eng, root, &format!("remote.{remote}.push")).await?;
        if let Some(t) = match_push_spec(&specs, b) {
            let t = t.strip_prefix("refs/heads/").or_else(|| t.strip_prefix(&format!("refs/remotes/{remote}/"))).unwrap_or(&t).to_string();
            return Ok(Some(Target { remote, branch: t }));
        }
    }
    if let Some((r, b)) = tracked {
        return Ok(Some(Target { remote: r.into(), branch: b.into() }));
    }
    let Some(remote) = fallback else { return Ok(None) };
    let branch = match branch {
        Some(b) => b.to_string(),
        None => match base::current_branch(eng, root).await? {
            Some(b) => b,
            None => {
                // 游离且没有分支包含该提交：给一个不与远程已有分支重名的占位名。
                let mut n = "detached".to_string();
                let mut i = 1;
                while ref_hash(eng, root, &format!("refs/remotes/{remote}/{n}")).await?.is_some() {
                    n = format!("detached{i}");
                    i += 1;
                }
                n
            }
        },
    };
    Ok(Some(Target { remote, branch }))
}

/// 精确匹配优先，其次第一个通配匹配。移植自 GitPushSpecParser。
fn match_push_spec(specs: &[String], branch: &str) -> Option<String> {
    let full = format!("refs/heads/{branch}");
    let mut wild = None;
    for s in specs {
        let Some((src, dst)) = s.split_once(':').filter(|(_, d)| !d.contains(':')) else { continue };
        let (src, dst) = (src.trim().trim_start_matches('+'), dst.trim());
        match (src.find('*'), dst.find('*')) {
            (None, None) => {
                if (src == "HEAD" || src.strip_prefix("refs/heads/").unwrap_or(src) == branch) && !dst.is_empty() {
                    return Some(dst.to_string());
                }
            }
            (Some(i), Some(j)) if i + 1 == src.len() && j + 1 == dst.len() => {
                if let Some(rest) = full.strip_prefix(&src[..i]) {
                    wild = wild.or(Some(format!("{}{rest}", &dst[..j])));
                }
            }
            _ => {}
        }
    }
    wild
}

#[derive(Deserialize)]
pub struct CommitRef {
    root: PathBuf,
    hash: String,
}
#[derive(Deserialize)]
pub struct FilesArgs {
    commits: Vec<CommitRef>,
}
#[derive(Serialize)]
pub struct RootChanges {
    root: PathBuf,
    changes: Vec<FileChange>,
}

/// 选中多个提交时合并展示：同一文件的多次改动压成一条。
pub async fn files(eng: &Arc<Engine>, a: FilesArgs) -> Result<Vec<RootChanges>> {
    let mut by_root: Vec<(PathBuf, Vec<String>)> = vec![];
    for c in a.commits {
        base::check_ref(&c.hash)?;
        match by_root.iter_mut().find(|(r, _)| *r == c.root) {
            Some((_, v)) => v.push(c.hash),
            None => by_root.push((c.root, vec![c.hash])),
        }
    }
    let mut out = vec![];
    for (root, hashes) in by_root {
        let commits = commit_changes(eng, &root, &hashes).await?;
        out.push(RootChanges { root, changes: zip(commits) });
    }
    Ok(out)
}

/// 按从旧到新返回每个提交的改动。
async fn commit_changes(eng: &Arc<Engine>, root: &Path, hashes: &[String]) -> Result<Vec<Vec<FileChange>>> {
    let run = |list: Vec<String>, extra: &'static [&'static str]| {
        GitCmd::new(eng, root, "log")
            .config("log.showRoot=true")
            .args(["--no-walk=unsorted", "--stdin", "-z", "--format=%x01%H%x00%ct%x00%P%x00"])
            .args(extra.iter().copied())
            .stdin(list.join("\n") + "\n")
            .silent()
            .run_ok()
    };
    let o = run(hashes.to_vec(), &["--raw", "--numstat", "-M"]).await?;
    let mut list: Vec<(String, i64, Vec<FileChange>)> = vec![];
    let mut merges = vec![];
    for rec in o.stdout.split(|b| *b == 1).filter(|r| !r.is_empty()) {
        let Some((h, time, parents, rest)) = header(rec) else { continue };
        if parents > 1 {
            merges.push(h.clone());
        }
        list.push((h, time, base::parse_raw_numstat(rest)));
    }
    if !merges.is_empty() {
        // 合并提交只算与所有父提交都不同的文件，即解决冲突时的改动。
        let o = run(merges, &["-c", "--name-status", "--no-renames"]).await?;
        for rec in o.stdout.split(|b| *b == 1).filter(|r| !r.is_empty()) {
            let Some((h, _, _, rest)) = header(rec) else { continue };
            if let Some(e) = list.iter_mut().find(|e| e.0 == h) {
                e.2 = base::parse_name_status(rest);
            }
        }
    }
    // 前端按日志顺序（新 → 旧）传入；时间相同时以此为准。
    list.reverse();
    list.sort_by_key(|e| e.1);
    Ok(list.into_iter().map(|e| e.2).collect())
}

fn header(rec: &[u8]) -> Option<(String, i64, usize, &[u8])> {
    let mut it = rec.splitn(4, |b| *b == 0);
    let mut s = || it.next().map(|b| String::from_utf8_lossy(b).into_owned());
    let (h, t, p) = (s()?, s()?, s()?);
    Some((h, t.parse().unwrap_or(0), p.split_whitespace().count(), it.next().unwrap_or(&[])))
}

fn zip(commits: Vec<Vec<FileChange>>) -> Vec<FileChange> {
    let mut commits = commits.into_iter();
    // 只有一个提交时保留增删行数。
    let mut acc: HashMap<String, FileChange> = HashMap::new();
    for c in commits.next().unwrap_or_default() {
        acc.insert(c.path.clone(), c);
    }
    for next in commits {
        // 同一提交里可能互换文件名，先整体取出旧记录再写回。
        let prev: Vec<Option<FileChange>> = next.iter().map(|c| acc.remove(c.old_path.as_deref().filter(|_| c.status == FileStatus::Renamed).unwrap_or(&c.path))).collect();
        for (c, p) in next.into_iter().zip(prev) {
            if let Some(m) = combine(p, c) {
                acc.insert(m.path.clone(), m);
            }
        }
    }
    let mut v: Vec<FileChange> = acc.into_values().collect();
    v.sort_by(|a, b| a.path.cmp(&b.path));
    v
}

fn combine(prev: Option<FileChange>, next: FileChange) -> Option<FileChange> {
    use FileStatus::*;
    let Some(p) = prev else { return Some(next) };
    // 分别看“最初是否存在”与“最终是否存在”。
    let origin = match p.status {
        Added | Copied => None,
        _ => Some(p.old_path.clone().unwrap_or_else(|| p.path.clone())),
    };
    let gone = next.status == Deleted;
    let mut out = FileChange::new(next.path.clone(), Modified);
    out.submodule = next.submodule || p.submodule;
    match (origin, gone) {
        (None, true) => return None,
        (None, false) => out.status = Added,
        (Some(o), true) => {
            out.path = o;
            out.status = Deleted;
        }
        (Some(o), false) if o != next.path => {
            out.old_path = Some(o);
            out.status = Renamed;
        }
        (Some(_), false) if p.status == TypeChanged || next.status == TypeChanged => out.status = TypeChanged,
        _ => {}
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use FileStatus::*;

    #[test]
    fn push_specs() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(match_push_spec(&s(&["refs/heads/*:refs/heads/me/*", "+refs/heads/x:refs/heads/y"]), "x").as_deref(), Some("refs/heads/y"));
        assert_eq!(match_push_spec(&s(&["refs/heads/*:refs/for/*"]), "a/b").as_deref(), Some("refs/for/a/b"));
        assert_eq!(match_push_spec(&s(&["HEAD:refs/for/main"]), "z").as_deref(), Some("refs/for/main"));
        assert_eq!(match_push_spec(&s(&["bad", "a:b:c", "*x:y*"]), "x"), None);
    }

    #[test]
    fn zips_changes() {
        let c = |p: &str, s| FileChange::new(p, s);
        let r = |o: &str, n: &str| FileChange { old_path: Some(o.into()), ..FileChange::new(n, Renamed) };
        // 新增后删除相互抵消；改名后修改仍是改名；改名回去变为修改。
        let v = zip(vec![vec![c("tmp", Added), r("a", "b"), r("x", "y"), c("d", Deleted)], vec![c("tmp", Deleted), c("b", Modified), r("y", "x"), c("d", Added)]]);
        let got: Vec<_> = v.iter().map(|c| (c.path.as_str(), c.old_path.as_deref(), c.status)).collect();
        assert_eq!(got, [("b", Some("a"), Renamed), ("d", None, Modified), ("x", None, Modified)]);
    }
}
