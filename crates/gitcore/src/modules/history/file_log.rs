//! 跟踪重命名的文件历史，移植自 IDEA 的 GitFileHistory。
//!
//! `git log --follow` 会丢掉合并提交，因此自己跟踪：先取当前路径的历史，再对每个“新增”该路径的提交
//! 检查它是否其实是重命名，若是则从父提交以旧路径继续。
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::{FileStatus, LogCommit};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;

pub(super) const LITERAL: &str = "GIT_LITERAL_PATHSPECS";
/// 单个路径最多取多少个版本（IDEA MAXIMUM_HISTORY_ROWS）。
pub(super) const MAX_ROWS: usize = 1000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileRevision {
    #[serde(flatten)]
    pub commit: LogCommit,
    pub path: String,
    pub message: String,
    pub status: FileStatus,
    pub previous_path: Option<String>,
}

pub(super) struct FullHistory {
    pub revisions: Vec<FileRevision>,
    pub truncated: bool,
}

/// 起点提交；空仓库返回 None，指定的版本不存在则报错。
pub(super) async fn resolve_start(eng: &Arc<Engine>, root: &Path, rev: Option<&str>) -> Result<Option<String>> {
    match rev {
        Some(r) => base::rev_parse(eng, root, r).await?.map(Some).ok_or_else(|| RpcError::not_found(format!("Unknown revision {r}"))),
        None => base::head(eng, root).await,
    }
}

/// “All branches”：HEAD 与全部分支、标签。
pub(super) async fn resolve_all(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    let head = base::head(eng, root).await?;
    Ok(Some(head.into_iter().chain(["--branches", "--remotes", "--tags"].map(String::from)).collect::<Vec<_>>().join(" ")))
}

/// 本地改名尚未提交时，历史要从改名前的路径查起（VcsUtil.getLastCommitPath）。
pub(super) async fn last_commit_path(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<String> {
    let exists = GitCmd::new(eng, root, "cat-file").arg("-e").arg(format!("HEAD:{path}")).silent().run().await?.ok();
    if exists {
        return Ok(path.into());
    }
    let o = GitCmd::new(eng, root, "diff").args(["-M", "--diff-filter=R", "--name-status", "-z", "HEAD"]).silent().run().await?;
    let renamed = base::parse_name_status(&o.stdout).into_iter().find(|c| c.path == path).and_then(|c| c.old_path);
    Ok(renamed.unwrap_or_else(|| path.into()))
}

/// 解析 `-z` 的日志：10 个 NUL 结尾的字段，后面跟零或多个 name-status 条目，直到下一条记录。
fn parse(root: &Path, out: &[u8], start_path: &str) -> Vec<FileRevision> {
    let mut v = vec![];
    let mut rest = out;
    while let Some(i) = rest.iter().position(|b| *b == 1) {
        let Some((commit, tail)) = base::parse_log_record(root, &rest[i + 1..]) else { break };
        let Some(end) = tail.iter().position(|b| *b == 0) else { break };
        let message = String::from_utf8_lossy(&tail[..end]).trim_end().to_string();
        rest = &tail[end + 1..];
        let next = rest.iter().enumerate().position(|(i, b)| *b == 1 && (i == 0 || rest[i - 1] == 0)).unwrap_or(rest.len());
        let changes = base::parse_name_status(&rest[..next].iter().copied().skip_while(|b| matches!(b, 0 | b'\n')).collect::<Vec<_>>());
        rest = &rest[next..];
        // 合并提交没有 name-status，路径沿用查询的路径。
        let (path, status) = changes.into_iter().next().map(|c| (c.path, c.status)).unwrap_or_else(|| (start_path.into(), FileStatus::Modified));
        let previous_path = (status != FileStatus::Added).then(|| path.clone());
        v.push(FileRevision { commit, path, message, status, previous_path });
    }
    v
}

/// `start` 可含多个以空格分隔的起点（见 [`resolve_all`]）。
async fn log(eng: &Arc<Engine>, root: &Path, path: &str, dir: bool, start: &str, limit: usize, full: bool) -> Result<Vec<FileRevision>> {
    let mut c = GitCmd::new(eng, root, "log")
        // 用户若开启 log.follow，会让单路径日志自动跟随重命名而打乱结果。
        .config("log.follow=false")
        .env(LITERAL, "1")
        .args(["-z", "--encoding=UTF-8"])
        .arg(format!("--format={}%B%x00", base::LOG_FORMAT))
        .arg(format!("--max-count={limit}"))
        .arg_if(!dir, "--name-status");
    if full {
        c = c.args(["--full-history", "--simplify-merges"]);
    }
    let spec = if path.is_empty() { "." } else { path };
    let o = c.args(start.split(' ')).paths([spec]).silent().run_ok().await?;
    let mut v = parse(root, &o.stdout, path);
    if full && !v.is_empty() {
        real_parents(eng, root, &mut v).await?;
    }
    Ok(v)
}

/// 历史化简会改写 `%P`（指向上一个改动该路径的提交，没有则为空），这里换回真实的父提交。
async fn real_parents(eng: &Arc<Engine>, root: &Path, revisions: &mut [FileRevision]) -> Result<()> {
    let input: String = revisions.iter().map(|r| format!("{}\n", r.commit.hash)).collect();
    let o = GitCmd::new(eng, root, "rev-list").args(["--no-walk=unsorted", "--parents", "--stdin"]).stdin(input).silent().run_ok().await?;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for l in o.lines() {
        let mut f = l.split(' ').map(String::from);
        if let Some(h) = f.next() {
            map.insert(h, f.collect());
        }
    }
    for r in revisions {
        if let Some(p) = map.remove(&r.commit.hash) {
            r.commit.parents = p;
        }
    }
    Ok(())
}

/// 快速首批：不做完整历史化简，也不跟踪重命名。
pub(super) async fn first_batch(eng: &Arc<Engine>, root: &Path, path: &str, dir: bool, start: &str, limit: usize) -> Result<Vec<FileRevision>> {
    log(eng, root, path, dir, start, limit, false).await
}

/// `child` 相对 `parent` 是否由其他路径重命名而来；返回旧路径。复制不算。
async fn rename_source(eng: &Arc<Engine>, root: &Path, parent: &str, child: &str, path: &str) -> Result<Option<String>> {
    let o = GitCmd::new(eng, root, "diff")
        .env(LITERAL, "1")
        .args(["-M", "--diff-filter=R", "--name-status", "-z", "--follow", parent, child])
        .paths([path])
        .silent()
        .run_ok()
        .await?;
    Ok(base::parse_name_status(&o.stdout).into_iter().find(|c| c.path == path).and_then(|c| c.old_path))
}

/// 一次 `git log` 的结果；`after` 是引出它的重命名提交，必须排在其后。
struct Segment {
    after: Option<String>,
    revisions: VecDeque<FileRevision>,
}

pub(super) async fn full(eng: &Arc<Engine>, root: &Path, path: &str, dir: bool, start: &str) -> Result<FullHistory> {
    let mut queue = VecDeque::from([(start.to_string(), path.to_string(), None::<String>)]);
    let mut visited: HashSet<String> = HashSet::new();
    let mut segments = vec![];
    let mut truncated = false;
    while let Some((rev, path, after)) = queue.pop_front() {
        let mut found = log(eng, root, &path, dir, &rev, MAX_ROWS + 1, true).await?;
        if found.len() > MAX_ROWS {
            truncated = true;
            found.truncate(MAX_ROWS);
        }
        found.retain(|r| visited.insert(r.commit.hash.clone()));
        if !dir {
            for r in found.iter_mut().filter(|r| r.status == FileStatus::Added) {
                for (i, parent) in r.commit.parents.iter().enumerate() {
                    let Some(old) = rename_source(eng, root, parent, &r.commit.hash, &path).await? else { continue };
                    r.status = FileStatus::Renamed;
                    if i == 0 {
                        r.previous_path = Some(old.clone());
                    }
                    queue.push_back((parent.clone(), old, Some(r.commit.hash.clone())));
                }
            }
        }
        segments.push(Segment { after, revisions: found.into() });
    }
    let mut revisions = merge(segments);
    if !dir {
        fix_merges(eng, root, &mut revisions).await?;
    }
    Ok(FullHistory { revisions, truncated })
}

/// 把各段按提交时间合并成一个列表，段内顺序不变，且旧路径的段不会排到重命名提交之前。
fn merge(mut segments: Vec<Segment>) -> Vec<FileRevision> {
    let mut out: Vec<FileRevision> = vec![];
    let mut emitted: HashSet<String> = HashSet::new();
    loop {
        let mut best: Option<(usize, i64)> = None;
        for (i, s) in segments.iter().enumerate() {
            let Some(head) = s.revisions.front() else { continue };
            let ready = s.after.as_ref().map(|a| emitted.contains(a)).unwrap_or(true);
            if ready && best.map(|b| head.commit.commit_time > b.1).unwrap_or(true) {
                best = Some((i, head.commit.commit_time));
            }
        }
        let Some((i, _)) = best else { return out };
        let r = segments[i].revisions.pop_front().unwrap();
        emitted.insert(r.commit.hash.clone());
        out.push(r);
    }
}

/// 合并提交没有 name-status，需另外查明第一个父提交里的路径。
async fn fix_merges(eng: &Arc<Engine>, root: &Path, revisions: &mut [FileRevision]) -> Result<()> {
    let merges: Vec<usize> = (0..revisions.len()).filter(|i| revisions[*i].commit.parents.len() > 1 && !revisions[*i].path.contains('\n')).collect();
    if merges.is_empty() {
        return Ok(());
    }
    let input: String = merges.iter().map(|i| format!("{}:{}\n", revisions[*i].commit.parents[0], revisions[*i].path)).collect();
    let o = GitCmd::new(eng, root, "cat-file").arg("--batch-check=%(objectname)").stdin(input).silent().run_ok().await?;
    for (i, line) in merges.into_iter().zip(o.lines()) {
        if line.ends_with(" missing") {
            let r = &mut revisions[i];
            r.previous_path = rename_source(eng, root, &r.commit.parents[0], &r.commit.hash, &r.path).await?;
            r.status = if r.previous_path.is_some() { FileStatus::Renamed } else { FileStatus::Added };
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Person;

    fn rev(h: &str, t: i64) -> FileRevision {
        let p = Person { name: "n".into(), email: "e".into() };
        let commit = LogCommit { root: "/r".into(), hash: h.into(), parents: vec![], subject: h.into(), author: p.clone(), author_time: t, committer: p, commit_time: t };
        FileRevision { commit, path: "f".into(), message: h.into(), status: FileStatus::Modified, previous_path: None }
    }

    #[test]
    fn segments_merge_by_time_after_their_rename() {
        let s = |after: Option<&str>, r: Vec<FileRevision>| Segment { after: after.map(String::from), revisions: r.into() };
        // x 的时间比重命名提交还新（时钟错乱），也必须排在后面。
        let v = merge(vec![s(None, vec![rev("a", 9), rev("ren", 5), rev("b", 3)]), s(Some("ren"), vec![rev("x", 8), rev("y", 1)])]);
        assert_eq!(v.iter().map(|r| r.commit.hash.as_str()).collect::<Vec<_>>(), ["a", "ren", "x", "b", "y"]);
    }

    #[test]
    fn parses_records_with_and_without_status() {
        let rec = |h: &str, tail: &str| format!("\x01{h}\0p1 p2\0A\0a@x\x001\0C\0c@x\x002\0subj\0subj\n\nbody \x01 x\n\0{tail}");
        let out = rec("h1", "\0") + &rec("h2", "\0\nM\0a b\0") + &rec("h3", "\0\nA\0中文\0");
        let v = parse(Path::new("/r"), out.as_bytes(), "start");
        assert_eq!(v.len(), 3);
        assert_eq!((v[0].path.as_str(), v[0].message.as_str()), ("start", "subj\n\nbody \x01 x"));
        assert_eq!((v[1].path.as_str(), v[1].status), ("a b", FileStatus::Modified));
        assert_eq!((v[2].path.as_str(), v[2].previous_path.clone()), ("中文", None));
    }
}
