//! 提交详情、变更文件、签名与包含分支。
use super::data::{Pack, ProjectLog};
use super::refs::{natural_cmp, RefInfo, RefKind, RefsSnapshot};
use super::store::is_hex;
use super::view::RefLabel;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::task::{self, TaskCtx};
use crate::types::{FileChange, FileStatus, LogCommit};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize, Clone, PartialEq, Eq, Hash)]
pub struct CommitRef {
    pub root: PathBuf,
    pub hash: String,
}

#[derive(Serialize, Clone)]
pub struct Signature {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    signer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    #[serde(flatten)]
    commit: LogCommit,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    signature: Option<Signature>,
    refs: Vec<RefLabel>,
}

#[derive(Serialize)]
pub struct FileGroup {
    parent: Option<String>,
    changes: Vec<FileChange>,
}

#[derive(Serialize)]
pub struct CommitFiles {
    root: PathBuf,
    hash: String,
    groups: Vec<FileGroup>,
}

/// 包含该仓库的已加载日志数据。
fn pack_of(eng: &Engine, root: &Path) -> Option<(Arc<Pack>, usize)> {
    eng.projects_of_root(root).iter().find_map(|p| {
        let pack = p.state.get::<ProjectLog>().current()?;
        let i = pack.root_index(root)?;
        Some((pack, i))
    })
}

/// 按仓库分组并去重；哈希来自前端，确认为纯十六进制后才写入 git 的 stdin。
fn by_root(commits: &[CommitRef]) -> Result<Vec<(PathBuf, Vec<String>)>> {
    let mut out: Vec<(PathBuf, Vec<String>)> = vec![];
    for c in commits {
        if !is_hex(&c.hash) || !(4..=64).contains(&c.hash.len()) {
            return Err(RpcError::invalid(format!("Invalid commit hash: {:?}", c.hash)));
        }
        let hash = c.hash.to_ascii_lowercase();
        match out.iter_mut().find(|x| x.0 == c.root) {
            Some(x) if x.1.contains(&hash) => {}
            Some(x) => x.1.push(hash),
            None => out.push((c.root.clone(), vec![hash])),
        }
    }
    Ok(out)
}

/// 在结果中找到请求的（可为短）哈希。
fn pick<'a, T>(map: &'a HashMap<String, T>, hash: &str) -> Option<(&'a String, &'a T)> {
    let h = hash.to_ascii_lowercase();
    map.get_key_value(&h).or_else(|| map.iter().find(|(k, _)| k.starts_with(&h)))
}

fn missing(hash: &str) -> RpcError {
    RpcError::not_found(format!("Unknown commit {hash}"))
}

/// 读取提交的基本字段与完整消息。
async fn read(eng: &Arc<Engine>, root: &Path, hashes: &[String]) -> Result<HashMap<String, (LogCommit, String)>> {
    let stdin: String = hashes.iter().flat_map(|h| [h.as_str(), "\n"]).collect();
    let out = GitCmd::new(eng, root, "log")
        .args(["--no-walk=unsorted", "-z", "--encoding=UTF-8", &format!("--format={}%B", base::LOG_FORMAT), "--stdin"])
        .stdin(stdin)
        .silent()
        .run()
        .await?;
    if !out.ok() {
        let e = out.to_error("log");
        let unknown = ["bad object", "bad revision", "ambiguous argument", "unknown revision"].iter().any(|m| out.stderr.contains(m));
        return Err(if unknown { RpcError::not_found(e.message) } else { e });
    }
    let mut map = HashMap::new();
    let mut rest = &out.stdout[..];
    while let Some(r) = rest.strip_prefix(b"\x01") {
        let Some((c, tail)) = base::parse_log_record(root, r) else { break };
        let end = tail.iter().position(|b| *b == 0).unwrap_or(tail.len());
        let message = String::from_utf8_lossy(&tail[..end]).trim_end().to_string();
        map.insert(c.hash.clone(), (c, message));
        rest = tail.get(end + 1..).unwrap_or(&[]);
    }
    Ok(map)
}

pub async fn details(eng: &Arc<Engine>, commits: Vec<CommitRef>, with_signature: bool) -> Result<Vec<CommitDetails>> {
    let mut found = HashMap::new();
    let mut labels: HashMap<PathBuf, HashMap<String, Vec<RefInfo>>> = HashMap::new();
    let mut signatures = HashMap::new();
    for (root, hashes) in by_root(&commits)? {
        let map = read(eng, &root, &hashes).await?;
        if with_signature {
            let full: Vec<String> = map.keys().cloned().collect();
            signatures.insert(root.clone(), read_signatures(eng, &root, full).await);
        }
        let refs = match pack_of(eng, &root) {
            Some((p, i)) => p.roots[i].refs.refs.clone(),
            None => RefsSnapshot::read(eng, &root).await?.refs,
        };
        let mut at: HashMap<String, Vec<RefInfo>> = HashMap::new();
        refs.into_iter().filter(|r| map.contains_key(&r.hash)).for_each(|r| at.entry(r.hash.clone()).or_default().push(r));
        at.values_mut().for_each(|v| v.sort_by(|a, b| a.label_cmp(b)));
        labels.insert(root.clone(), at);
        found.insert(root, map);
    }
    commits
        .iter()
        .map(|c| {
            let (hash, (commit, message)) = found.get(&c.root).and_then(|m| pick(m, &c.hash)).ok_or_else(|| missing(&c.hash))?;
            Ok(CommitDetails {
                commit: commit.clone(),
                message: message.clone(),
                signature: signatures.get(&c.root).and_then(|m: &HashMap<String, Signature>| m.get(hash)).cloned(),
                refs: labels[&c.root].get(hash).into_iter().flatten().map(RefLabel::from).collect(),
            })
        })
        .collect()
}

const SIGNATURE_TTL: Duration = Duration::from_secs(60);
const SIGNATURE_MAX: usize = 1000;

#[derive(Default)]
struct Signatures {
    cache: Mutex<HashMap<(PathBuf, String), (Instant, Signature)>>,
    /// gpg 并发启动容易互相争用代理，逐个执行。
    gate: tokio::sync::Mutex<()>,
}

async fn read_signatures(eng: &Arc<Engine>, root: &Path, hashes: Vec<String>) -> HashMap<String, Signature> {
    let st = eng.state.get::<Signatures>();
    let _gate = st.gate.lock().await;
    let mut out = HashMap::new();
    let mut want = vec![];
    {
        let mut cache = st.cache.lock();
        cache.retain(|_, v| v.0.elapsed() < SIGNATURE_TTL);
        for h in hashes {
            match cache.get(&(root.to_path_buf(), h.clone())) {
                Some(s) => {
                    out.insert(h, s.1.clone());
                }
                None => want.push(h),
            }
        }
    }
    if want.is_empty() {
        return out;
    }
    let cmd = GitCmd::new(eng, root, "log")
        .args(["--no-walk=unsorted", "-z", "--encoding=UTF-8", "--format=%H%x00%G?%x00%GS%x00%GF", "--stdin"])
        .stdin(want.iter().flat_map(|h| [h.as_str(), "\n"]).collect::<String>())
        .silent();
    // 中途杀掉 git 会留下孤立的 gpg 进程，因此不随任务取消。
    let run = task::scope(TaskCtx { id: None, cancel: CancellationToken::new() }, cmd.run()).await;
    let text = run.map(|o| o.text()).unwrap_or_default();
    let f: Vec<&str> = text.split('\0').collect();
    for r in f.chunks_exact(4) {
        let status = match r[1] {
            "G" => "good",
            "B" => "bad",
            "U" => "unknown",
            "X" => "expired",
            "Y" => "expiredKey",
            "R" => "revoked",
            "N" => "none",
            _ => "cannotCheck",
        };
        let opt = |s: &str| (!s.is_empty()).then(|| s.to_string());
        out.insert(r[0].to_string(), Signature { status, signer: opt(r[2]), fingerprint: opt(r[3]) });
    }
    let mut cache = st.cache.lock();
    if cache.len() + want.len() > SIGNATURE_MAX {
        cache.clear();
    }
    for h in want {
        // 没有输出说明 git 本身失败，视为无法验证。
        let s = out.entry(h.clone()).or_insert(Signature { status: "cannotCheck", signer: None, fingerprint: None });
        cache.insert((root.to_path_buf(), h), (Instant::now(), s.clone()));
    }
    out
}

pub async fn files(eng: &Arc<Engine>, commits: Vec<CommitRef>) -> Result<Vec<CommitFiles>> {
    let mut found: HashMap<PathBuf, HashMap<String, Vec<FileGroup>>> = HashMap::new();
    for (root, hashes) in by_root(&commits)? {
        let parents = parents_of(eng, &root, &hashes).await?;
        let shallow: HashSet<String> = std::fs::read_to_string(base::common_dir(&root)?.join("shallow")).unwrap_or_default().lines().map(|l| l.trim().to_string()).collect();
        let mut stdin = String::new();
        let mut plan: Vec<(&String, Option<&String>)> = vec![];
        for (h, ps) in &parents {
            // 浅克隆边界的父不可得，若按根提交处理会把整棵树显示为新增。
            if shallow.contains(h) {
                continue;
            }
            if ps.is_empty() {
                stdin.extend([h.as_str(), "\n"]);
                plan.push((h, None));
            }
            for p in ps {
                stdin.extend([h.as_str(), " ", p.as_str(), "\n"]);
                plan.push((h, Some(p)));
            }
        }
        let mut lists = vec![];
        if !plan.is_empty() {
            let out = GitCmd::new(eng, &root, "diff-tree").args(["--stdin", "--root", "-r", "-M", "--raw", "-z", "--always"]).stdin(stdin).silent().run_ok().await?;
            lists = split_diff_tree(&out.stdout);
            if lists.len() != plan.len() {
                return Err(RpcError::internal("Unexpected git diff-tree output"));
            }
        }
        let mut map: HashMap<String, Vec<FileGroup>> = HashMap::new();
        for ((h, p), changes) in plan.into_iter().zip(lists) {
            map.entry(h.clone()).or_default().push(FileGroup { parent: p.cloned(), changes });
        }
        for h in parents.keys() {
            let g = map.entry(h.clone()).or_default();
            if g.is_empty() {
                g.push(FileGroup { parent: None, changes: vec![] });
            } else if g.len() > 1 {
                let merged = merge_changes(g);
                g.insert(0, FileGroup { parent: None, changes: merged });
            }
        }
        found.insert(root, map);
    }
    commits
        .into_iter()
        .map(|c| {
            let m = found.get(&c.root).ok_or_else(|| missing(&c.hash))?;
            let (hash, g) = pick(m, &c.hash).ok_or_else(|| missing(&c.hash))?;
            let groups = g.iter().map(|g| FileGroup { parent: g.parent.clone(), changes: g.changes.clone() }).collect();
            Ok(CommitFiles { root: c.root, hash: hash.clone(), groups })
        })
        .collect()
}

async fn parents_of(eng: &Arc<Engine>, root: &Path, hashes: &[String]) -> Result<HashMap<String, Vec<String>>> {
    let mut out = HashMap::new();
    let mut rest = vec![];
    let pack = pack_of(eng, root);
    for h in hashes {
        match pack.as_ref().and_then(|(p, i)| Some((&p.roots[*i], p.roots[*i].store.find(h)?))) {
            Some((r, l)) => {
                let c = r.store.commit(root, l);
                out.insert(c.hash, c.parents);
            }
            None => rest.push(h.clone()),
        }
    }
    if !rest.is_empty() {
        out.extend(read(eng, root, &rest).await?.into_values().map(|(c, _)| (c.hash, c.parents)));
    }
    Ok(out)
}

/// 切分 `diff-tree --stdin --raw -z --always` 的输出：每个输入行对应一个哈希头，后跟若干条目。
fn split_diff_tree(out: &[u8]) -> Vec<Vec<FileChange>> {
    let mut lists = vec![];
    let mut pos = 0;
    let end_of = |from: usize| out[from..].iter().position(|b| *b == 0).map_or(out.len(), |i| from + i);
    while pos < out.len() {
        let start = (end_of(pos) + 1).min(out.len());
        pos = start;
        while pos < out.len() && out[pos] == b':' {
            let end = end_of(pos);
            let status = out[pos..end].rsplit(|b| *b == b' ').next().and_then(|s| s.first()).copied();
            // 重命名与复制带两个路径。
            for _ in 0..if matches!(status, Some(b'R' | b'C')) { 3 } else { 2 } {
                pos = (end_of(pos) + 1).min(out.len());
            }
        }
        lists.push(base::parse_raw_numstat(&out[start..pos]));
    }
    lists
}

/// 相对所有父都有变化的文件，状态合并规则取自 IDEA 的 VcsStatusMerger。
fn merge_changes(groups: &[FileGroup]) -> Vec<FileChange> {
    let rest: Vec<HashMap<&str, &FileChange>> = groups[1..].iter().map(|g| g.changes.iter().map(|c| (c.path.as_str(), c)).collect()).collect();
    groups[0]
        .changes
        .iter()
        .filter_map(|c| {
            let others: Vec<&FileChange> = rest.iter().map(|m| m.get(c.path.as_str()).copied()).collect::<Option<_>>()?;
            let mut m = c.clone();
            if others.iter().any(|o| o.status != c.status || o.old_path != c.old_path) {
                let deleted = c.status == FileStatus::Deleted || others.iter().any(|o| o.status == FileStatus::Deleted);
                m.status = if deleted { FileStatus::Deleted } else { FileStatus::Modified };
                m.old_path = None;
            }
            Some(m)
        })
        .collect()
}

#[derive(Serialize, Default)]
pub struct Containing {
    local: Vec<String>,
    remote: Vec<String>,
    tags: Vec<String>,
}

pub async fn containing(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Containing> {
    if !is_hex(hash) || !(4..=64).contains(&hash.len()) {
        return Err(RpcError::invalid(format!("Invalid commit hash: {hash:?}")));
    }
    let mut names: Vec<(RefKind, String)> = vec![];
    let loaded = pack_of(eng, root).filter(|(p, i)| p.roots[*i].complete).and_then(|(p, i)| Some((p.find(i, hash)?, p)));
    if let Some((id, pack)) = loaded {
        pack.graph.walk_up(id, |n| names.extend(pack.labels(n).map(|r| (r.kind, r.name.clone()))));
    } else {
        // 未加载完整历史，或提交不在任何引用的历史中。
        if base::rev_parse(eng, root, hash).await?.is_none() {
            return Err(missing(hash));
        }
        let out = GitCmd::new(eng, root, "for-each-ref")
            .args(["--format=%(refname)%00%(symref)", "--contains", hash, "refs/heads", "refs/remotes", "refs/tags"])
            .silent()
            .run_ok()
            .await?;
        for l in out.lines() {
            let Some((r, "")) = l.split_once('\0') else { continue };
            for (prefix, kind) in [("refs/heads/", RefKind::Local), ("refs/remotes/", RefKind::Remote), ("refs/tags/", RefKind::Tag)] {
                if let Some(n) = r.strip_prefix(prefix) {
                    names.push((kind, n.to_string()));
                }
            }
        }
    }
    names.sort_by(|a, b| natural_cmp(&a.1, &b.1));
    let of = |k: RefKind| names.iter().filter(|n| n.0 == k).map(|n| n.1.clone()).collect();
    Ok(Containing { local: of(RefKind::Local), remote: of(RefKind::Remote), tags: of(RefKind::Tag) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_diff_tree() {
        let out = b"aa\0:100644 100644 1 2 M\0:x\0:100644 100644 1 2 R090\0old\0new \xe4\xb8\xad\0bb\0cc\0:100644 000000 1 0 D\0z\0";
        let v = split_diff_tree(out);
        assert_eq!(v.len(), 3);
        assert_eq!((v[0][0].path.as_str(), v[0][1].path.as_str(), v[0][1].old_path.as_deref()), (":x", "new 中", Some("old")));
        assert!(v[1].is_empty());
        assert_eq!(v[2][0].status, FileStatus::Deleted);
        assert!(split_diff_tree(b"").is_empty());
    }

    /// 期望值取自 IDEA 的 VcsStatusMergerTest。
    #[test]
    fn merges_statuses() {
        use FileStatus::*;
        let c = |p: &str, s, old: Option<&str>| {
            let mut c = FileChange::new(p, s);
            c.old_path = old.map(|s| s.into());
            c
        };
        let g = |v: Vec<FileChange>| FileGroup { parent: None, changes: v };
        let m = merge_changes(&[
            g(vec![c("a", Modified, None), c("b", Added, None), c("c", Renamed, Some("x")), c("d", Renamed, Some("x")), c("e", Deleted, None), c("only", Modified, None)]),
            g(vec![c("a", Modified, None), c("b", Modified, None), c("c", Renamed, Some("x")), c("d", Renamed, Some("y")), c("e", Deleted, None)]),
        ]);
        let v: Vec<_> = m.iter().map(|c| (c.path.as_str(), c.status, c.old_path.as_deref())).collect();
        assert_eq!(v, [("a", Modified, None), ("b", Modified, None), ("c", Renamed, Some("x")), ("d", Modified, None), ("e", Deleted, None)]);
    }
}
