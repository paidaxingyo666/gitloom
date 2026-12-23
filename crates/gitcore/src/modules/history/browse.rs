//! 按版本浏览目录、按名称搜索文件。
use super::file_log::LITERAL;
use crate::base::{self, split_z};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::FileId;
use crate::util;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub(super) enum EntryKind {
    Directory,
    Submodule,
    File,
    Symlink,
}

#[derive(Debug, Serialize, PartialEq)]
pub(super) struct TreeEntry {
    name: String,
    path: String,
    kind: EntryKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

fn kind_of(mode: &str) -> EntryKind {
    match mode {
        "160000" => EntryKind::Submodule,
        "120000" => EntryKind::Symlink,
        "040000" => EntryKind::Directory,
        _ => EntryKind::File,
    }
}

/// 目录（含子模块）在前，各自按名称不区分大小写排序。
fn sorted(mut v: Vec<TreeEntry>) -> Vec<TreeEntry> {
    v.sort_by_cached_key(|e| (e.kind >= EntryKind::File, e.name.to_lowercase(), e.name.clone()));
    v
}

pub(super) async fn tree(eng: &Arc<Engine>, root: &Path, rev: Option<&str>, path: &str) -> Result<Vec<TreeEntry>> {
    let dir = path.trim_matches('/');
    let abs = util::join_repo_path(root, dir)?;
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    match rev {
        Some(r) => at_revision(eng, root, r, &prefix).await,
        None if !abs.is_dir() => Err(RpcError::not_found(format!("No such directory: {dir}"))),
        None => worktree(eng, root, &prefix).await,
    }
    .map(sorted)
}

async fn at_revision(eng: &Arc<Engine>, root: &Path, rev: &str, prefix: &str) -> Result<Vec<TreeEntry>> {
    let hash = base::rev_parse(eng, root, rev).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision {rev}")))?;
    let c = GitCmd::new(eng, root, "ls-tree").args(["-z", "-l", "--full-tree"]).arg(hash);
    let o = if prefix.is_empty() { c } else { c.paths([prefix]) }.silent().run_ok().await?;
    let mut v = vec![];
    for rec in split_z(&o.stdout) {
        let Some((meta, path)) = rec.split_once('\t') else { continue };
        let mut f = meta.split_whitespace();
        let (mode, size) = (f.next().unwrap_or_default(), f.nth(2).and_then(|s| s.parse().ok()));
        v.push(TreeEntry { name: path[prefix.len().min(path.len())..].to_string(), path: path.to_string(), kind: kind_of(mode), size });
    }
    if v.is_empty() && !prefix.is_empty() {
        return Err(RpcError::not_found(format!("No such directory in {rev}: {prefix}")));
    }
    Ok(v)
}

async fn worktree(eng: &Arc<Engine>, root: &Path, prefix: &str) -> Result<Vec<TreeEntry>> {
    let run = |args: &[&'static str]| {
        let c = GitCmd::new(eng, root, "ls-files").env(LITERAL, "1").arg("-z").args(args.iter().copied()).silent();
        if prefix.is_empty() { c } else { c.paths([prefix]) }.run_ok()
    };
    let mut kinds: BTreeMap<String, EntryKind> = BTreeMap::new();
    let mut put = |path: &str, kind: EntryKind| {
        let Some(rel) = path.strip_prefix(prefix).filter(|r| !r.is_empty()) else { return };
        match rel.split_once('/') {
            Some((d, _)) => kinds.insert(d.to_string(), EntryKind::Directory),
            None => kinds.insert(rel.to_string(), kind),
        };
    };
    for rec in split_z(&run(&["-s"]).await?.stdout) {
        if let Some((meta, path)) = rec.split_once('\t') {
            put(path, kind_of(meta.split(' ').next().unwrap_or_default()));
        }
    }
    // 根目录下把整个未跟踪目录折叠成一项；子目录里折叠会只剩目录自身，因此逐个列出。
    let others: &[&'static str] =
        if prefix.is_empty() { &["-o", "--exclude-standard", "--directory", "--no-empty-directory"] } else { &["-o", "--exclude-standard"] };
    for path in split_z(&run(others).await?.stdout) {
        put(&path, EntryKind::File);
    }
    let mut v = vec![];
    for (name, mut kind) in kinds {
        let path = format!("{prefix}{name}");
        // 已从磁盘删除但仍在暂存区的不属于工作区。
        let Ok(meta) = std::fs::symlink_metadata(util::join_repo_path(root, &path)?) else { continue };
        if meta.file_type().is_symlink() {
            kind = EntryKind::Symlink;
        } else if meta.is_dir() && kind != EntryKind::Submodule {
            kind = EntryKind::Directory;
        }
        let size = (kind == EntryKind::File).then_some(meta.len());
        v.push(TreeEntry { name, path, kind, size });
    }
    Ok(v)
}

/// 匹配得分，越大越好；None 表示不匹配。依次偏好：整名相同、前缀、单词边界子串、子串、驼峰/子序列。
fn score(path: &str, query: &str) -> Option<i64> {
    let name = path.rsplit('/').next().unwrap_or(path);
    // 查询含 `/` 时按路径匹配，否则先匹配文件名，再退回整个路径。
    let target = if query.contains('/') { path } else { name };
    let short = |base: i64, t: &str| base * 10_000 - t.chars().count() as i64 * 4 - path.chars().count() as i64;
    if let Some(s) = match_one(target, query) {
        return Some(short(s, target));
    }
    (target != path).then(|| match_one(path, query)).flatten().map(|s| short(s.min(30), path) - 300_000)
}

fn match_one(target: &str, query: &str) -> Option<i64> {
    let t: Vec<char> = target.chars().collect();
    let low: Vec<char> = t.iter().map(|c| lower(*c)).collect();
    let q: Vec<char> = query.chars().map(lower).collect();
    if low == q {
        return Some(100);
    }
    let boundary = |i: usize| i == 0 || !t[i - 1].is_alphanumeric() || (t[i].is_uppercase() && !t[i - 1].is_uppercase());
    let hits: Vec<usize> = if q.len() <= low.len() { (0..=low.len() - q.len()).filter(|i| low[*i..*i + q.len()] == q[..]).collect() } else { vec![] };
    if let Some(first) = hits.first() {
        return Some(if *first == 0 { 90 } else if hits.iter().any(|i| boundary(*i)) { 80 } else { 60 });
    }
    let at_boundary = subsequence(&low, &q, |i, run| run || boundary(i));
    if at_boundary {
        return Some(50);
    }
    subsequence(&low, &q, |_, _| true).then_some(10)
}

fn lower(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// 贪婪子序列匹配；`ok(i, contiguous)` 决定某位置能否承接下一个查询字符。
fn subsequence(t: &[char], q: &[char], ok: impl Fn(usize, bool) -> bool) -> bool {
    let (mut j, mut prev) = (0, None);
    for i in 0..t.len() {
        if j < q.len() && t[i] == q[j] && ok(i, i > 0 && prev == Some(i - 1)) {
            j += 1;
            prev = Some(i);
        }
    }
    j == q.len()
}

pub(super) async fn search(eng: &Arc<Engine>, project: &Arc<Project>, query: &str, limit: usize) -> Result<Vec<FileId>> {
    let query = query.trim().replace('\\', "/");
    if query.is_empty() || limit == 0 {
        return Ok(vec![]);
    }
    let roots = project.roots.read().clone();
    let mut found: Vec<(i64, String, usize)> = vec![];
    for (i, root) in roots.iter().enumerate() {
        let o = GitCmd::new(eng, root, "ls-files").arg("-z").silent().run_ok().await?;
        let mut last = String::new();
        for p in split_z(&o.stdout) {
            // 未合并的文件会按 stage 重复出现。
            if p == last {
                continue;
            }
            if let Some(s) = score(&p, &query) {
                found.push((s, p.clone(), i));
            }
            last = p;
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| (&a.1, a.2).cmp(&(&b.1, b.2))));
    found.truncate(limit);
    Ok(found.into_iter().map(|(_, path, i)| FileId { root: roots[i].clone(), path }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranking() {
        let order = |q: &str, mut v: Vec<&'static str>| {
            v.retain(|p| score(p, q).is_some());
            v.sort_by_key(|p| -score(p, q).unwrap());
            v
        };
        let files = vec!["src/remain.rs", "main.rs", "src/domain/x.rs", "a/main", "src/mainWindow.rs", "zzz"];
        assert_eq!(order("main", files), ["a/main", "main.rs", "src/mainWindow.rs", "src/remain.rs", "src/domain/x.rs"]);
        assert!(score("src/GitMergeProvider.java", "gmp").unwrap() > score("src/augmented_palp.rs", "gmp").unwrap());
        assert!(score("src/api/client.ts", "api/cl").is_some());
        assert!(score("文档/说明 书.md", "说明").is_some());
        assert_eq!(score("abc", "abcd"), None);
    }
}
