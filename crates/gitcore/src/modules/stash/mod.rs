//! 贮藏。`stash@{n}` 会随任何增删移位，因此对外一律用提交哈希标识，执行前再定位序号。
use crate::base::{self, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::git::{GitCmd, GitOutput};
use crate::rpc;
use crate::types::{FileChange, Person, RepoChangeKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize)]
struct ProjectArgs {
    project: String,
}
#[derive(Deserialize)]
struct RootArgs {
    root: PathBuf,
}
#[derive(Deserialize)]
struct HashArgs {
    root: PathBuf,
    hash: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushArgs {
    root: PathBuf,
    message: Option<String>,
    #[serde(default)]
    keep_index: bool,
    include_untracked: Option<bool>,
    paths: Option<Vec<String>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyArgs {
    root: PathBuf,
    hash: String,
    pop: bool,
    #[serde(default)]
    reinstate_index: bool,
}
#[derive(Deserialize)]
struct BranchArgs {
    root: PathBuf,
    hash: String,
    branch: String,
}
#[derive(Deserialize)]
struct RestoreArgs {
    root: PathBuf,
    hash: String,
    message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct StashEntry {
    pub root: PathBuf,
    pub index: usize,
    pub hash: String,
    pub message: String,
    pub branch: Option<String>,
    pub time: i64,
    pub author: Person,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyResult {
    conflicts: Vec<String>,
    local_changes: Vec<String>,
    untracked: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StashFiles {
    changes: Vec<FileChange>,
    untracked: Vec<FileChange>,
    index: Vec<FileChange>,
    parent: String,
    index_commit: Option<String>,
    untracked_commit: Option<String>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "stash.list" => {
            let a: ProjectArgs = rpc::args(args)?;
            let roots = eng.project(&a.project)?.roots.read().clone();
            let mut out = vec![];
            for r in roots {
                out.extend(list(eng, &r).await?);
            }
            rpc::ok(out)
        }
        "stash.push" => {
            let a: PushArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = push(eng, &a).await;
            changed(eng, &a.root, false);
            rpc::ok(json!({"created": r?}))
        }
        "stash.apply" => {
            let a: ApplyArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = apply(eng, &a).await;
            changed(eng, &a.root, false);
            rpc::ok(r?)
        }
        "stash.branch" => {
            let a: BranchArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = branch(eng, &a).await;
            changed(eng, &a.root, true);
            rpc::ok(json!({"conflicts": r?}))
        }
        "stash.drop" => {
            let a: HashArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = drop_one(eng, &a.root, &a.hash).await;
            eng.notify_repo_changed(&a.root, &[RepoChangeKind::Stash], None);
            r.map(|_| Value::Null)
        }
        "stash.restore" => {
            let a: RestoreArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = restore(eng, &a).await;
            eng.notify_repo_changed(&a.root, &[RepoChangeKind::Stash], None);
            r.map(|_| Value::Null)
        }
        "stash.clear" => {
            let a: RootArgs = rpc::args(args)?;
            let _g = eng.write_lock(&a.root).await?;
            let r = GitCmd::new(eng, &a.root, "stash").arg("clear").run_ok().await;
            eng.notify_repo_changed(&a.root, &[RepoChangeKind::Stash], None);
            r.map(|_| Value::Null)
        }
        "stash.files" => {
            let a: HashArgs = rpc::args(args)?;
            rpc::ok(files(eng, &a.root, &a.hash).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

fn changed(eng: &Engine, root: &Path, refs: bool) {
    let mut k = vec![RepoChangeKind::Worktree, RepoChangeKind::Index, RepoChangeKind::Stash, RepoChangeKind::State];
    if refs {
        k.extend([RepoChangeKind::Head, RepoChangeKind::Refs]);
    }
    eng.notify_repo_changed(root, &k, None);
}

pub async fn list(eng: &Arc<Engine>, root: &Path) -> Result<Vec<StashEntry>> {
    // 序号按输出顺序得出：%gd 在配置了 log.date 时会变成时间。
    let o = GitCmd::new(eng, root, "stash").args(["list", "-z", "--format=%H%x01%at%x01%an%x01%ae%x01%s"]).silent().run_ok().await?;
    Ok(base::split_z(&o.stdout).iter().enumerate().filter_map(|(i, r)| parse_entry(root, i, r)).collect())
}

fn parse_entry(root: &Path, index: usize, rec: &str) -> Option<StashEntry> {
    let f: Vec<&str> = rec.trim_start_matches('\n').splitn(5, '\u{1}').collect();
    let [hash, time, name, email, subject] = f[..] else { return None };
    let (branch, message) = parse_subject(subject);
    Some(StashEntry {
        root: root.to_path_buf(),
        index,
        hash: hash.into(),
        message,
        branch,
        time: time.parse::<i64>().unwrap_or(0) * 1000,
        author: Person { name: name.into(), email: email.into() },
    })
}

/// `WIP on <branch>: <hash> <subject>` 或 `On <branch>: <message>`；游离状态分支为 `(no branch)`。
fn parse_subject(s: &str) -> (Option<String>, String) {
    let wip = s.starts_with("WIP on ");
    let rest = s.strip_prefix("WIP on ").or_else(|| s.strip_prefix("On "));
    let Some((branch, msg)) = rest.and_then(|r| r.split_once(':')) else { return (None, s.to_string()) };
    let detached = branch == "(no branch)";
    if !detached && branch.contains(' ') {
        return (None, s.to_string());
    }
    let msg = msg.trim();
    let msg = match msg.split_once(' ') {
        Some((h, m)) if wip && h.len() >= 4 && h.chars().all(|c| c.is_ascii_hexdigit()) => m,
        _ => msg,
    };
    ((!detached).then(|| branch.to_string()), msg.to_string())
}

async fn top(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    base::rev_parse(eng, root, "refs/stash").await
}

/// 当前 `stash@{n}` 形式的引用。
pub async fn locate(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<String> {
    base::check_ref(hash)?;
    let l = GitCmd::new(eng, root, "stash").args(["list", "--format=%H"]).silent().run_ok().await?.lines();
    match l.iter().position(|h| h == hash) {
        Some(i) => Ok(format!("stash@{{{i}}}")),
        None => Err(RpcError::not_found(format!("Stash {hash} no longer exists"))),
    }
}

async fn push(eng: &Arc<Engine>, a: &PushArgs) -> Result<bool> {
    let paths = a.paths.as_deref().unwrap_or_default();
    if a.paths.is_some() && paths.is_empty() {
        return Ok(false);
    }
    // 指定文件时 IDEA 总是带 -u，否则选中的未版本文件会导致整个命令失败。
    let untracked = a.include_untracked.unwrap_or(!paths.is_empty());
    if !untracked {
        crate::modules::shelf::check_stashable(eng, &a.root).await?;
    }
    let before = top(eng, &a.root).await?;
    let mut c = GitCmd::new(eng, &a.root, "stash").arg("push").arg_if(a.keep_index, "--keep-index").arg_if(untracked, "--include-untracked");
    if let Some(m) = a.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        c = c.args(["--message", m]);
    }
    if !paths.is_empty() {
        for p in paths {
            crate::util::join_repo_path(&a.root, p)?;
        }
        let data: Vec<u8> = paths.iter().flat_map(|p| p.bytes().chain([0])).collect();
        c = c.args(["--pathspec-from-file=-", "--pathspec-file-nul"]).env("GIT_LITERAL_PATHSPECS", "1").stdin(data);
    }
    c.run_ok().await?;
    let after = top(eng, &a.root).await?;
    Ok(after.is_some() && after != before)
}

async fn check_unmerged(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    let u = base::unmerged_files(eng, root).await?;
    if u.is_empty() {
        return Ok(());
    }
    Err(RpcError::new("unmerged", "There are unresolved conflicts").with(json!({"root": root, "files": u})))
}

/// 贮藏中的未版本文件：(路径, blob)。
async fn stashed_untracked(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Vec<(String, String)>> {
    let Some(u) = base::rev_parse(eng, root, &format!("{hash}^3")).await? else { return Ok(vec![]) };
    let o = GitCmd::new(eng, root, "ls-tree").args(["-r", "-z", &u]).silent().run_ok().await?;
    Ok(base::split_z(&o.stdout).iter().filter_map(|l| l.split_once('\t').map(|(m, p)| (p.to_string(), m.rsplit(' ').next().unwrap_or_default().to_string()))).collect())
}

/// 未版本文件若已存在于工作区，git 会先合并其余改动再报错，留下只应用了一半的状态；因此先行检查。
fn existing(root: &Path, files: &[(String, String)]) -> Vec<String> {
    files.iter().map(|f| &f.0).filter(|p| crate::util::join_repo_path(root, p).is_ok_and(|p| std::fs::symlink_metadata(p).is_ok())).cloned().collect()
}

/// 因本地改动拒绝合并时，git 仍会先放出未版本文件，导致重试必然失败。撤掉这些刚放出且内容未变的文件。
async fn undo_untracked(eng: &Arc<Engine>, root: &Path, files: &[(String, String)]) -> Result<()> {
    for (p, oid) in files {
        let abs = crate::util::join_repo_path(root, p)?;
        // 符号链接的 hash-object 会跟随目标，不做判断，留给用户处理。
        if !std::fs::symlink_metadata(&abs).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let o = GitCmd::new(eng, root, "hash-object").args(["--", p]).silent().run().await?;
        if o.ok() && o.text().trim() == oid {
            std::fs::remove_file(&abs)?;
            let mut d = abs.parent();
            while let Some(x) = d.filter(|x| *x != root && std::fs::remove_dir(x).is_ok()) {
                d = x.parent();
            }
        }
    }
    Ok(())
}

/// 按 IDEA 的顺序判定 unstash 的失败原因。
async fn judge(eng: &Arc<Engine>, root: &Path, o: &GitOutput) -> Result<ApplyResult> {
    let mut r = ApplyResult::default();
    if o.ok() {
        return Ok(r);
    }
    let text = o.all_text().to_lowercase();
    if text.contains("conflicts in index") {
        let e = o.to_error("stash");
        return Err(RpcError { code: "indexConflict".into(), ..e });
    }
    if text.contains("conflict") {
        r.conflicts = base::unmerged_files(eng, root).await?;
        if !r.conflicts.is_empty() {
            return Ok(r);
        }
    }
    match base::classify(o) {
        Failure::Untracked(f) => r.untracked = f,
        Failure::LocalChanges(f) => r.local_changes = f,
        _ => return Err(o.to_error("stash")),
    }
    Ok(r)
}

async fn apply(eng: &Arc<Engine>, a: &ApplyArgs) -> Result<ApplyResult> {
    let at = locate(eng, &a.root, &a.hash).await?;
    check_unmerged(eng, &a.root).await?;
    let stashed = stashed_untracked(eng, &a.root, &a.hash).await?;
    let untracked = existing(&a.root, &stashed);
    if !untracked.is_empty() {
        return Ok(ApplyResult { untracked, ..Default::default() });
    }
    let o = GitCmd::new(eng, &a.root, "stash").arg(if a.pop { "pop" } else { "apply" }).arg_if(a.reinstate_index, "--index").arg(at).run().await?;
    let r = judge(eng, &a.root, &o).await;
    if !matches!(&r, Ok(r) if r.local_changes.is_empty()) {
        undo_untracked(eng, &a.root, &stashed).await?;
    }
    r
}

async fn branch(eng: &Arc<Engine>, a: &BranchArgs) -> Result<Vec<String>> {
    base::check_ref(&a.branch)?;
    let at = locate(eng, &a.root, &a.hash).await?;
    check_unmerged(eng, &a.root).await?;
    let stashed = stashed_untracked(eng, &a.root, &a.hash).await?;
    let untracked = existing(&a.root, &stashed);
    let blocked = |code: &str, files: Vec<String>| Err(RpcError::new(code, "Working tree files would be overwritten").with(json!({"root": a.root, "files": files})));
    if !untracked.is_empty() {
        return blocked("untracked", untracked);
    }
    let o = GitCmd::new(eng, &a.root, "stash").args(["branch", &a.branch, &at]).run().await?;
    let r = judge(eng, &a.root, &o).await?;
    if !r.local_changes.is_empty() {
        undo_untracked(eng, &a.root, &stashed).await?;
        return blocked("localChanges", r.local_changes);
    }
    if !r.untracked.is_empty() {
        return blocked("untracked", r.untracked);
    }
    Ok(r.conflicts)
}

async fn drop_one(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<()> {
    let at = locate(eng, root, hash).await?;
    GitCmd::new(eng, root, "stash").args(["drop", &at]).run_ok().await?;
    Ok(())
}

async fn restore(eng: &Arc<Engine>, a: &RestoreArgs) -> Result<()> {
    match locate(eng, &a.root, &a.hash).await {
        Ok(_) => return Ok(()),
        Err(e) if e.code == "notFound" => {}
        Err(e) => return Err(e),
    }
    // 贮藏提交至少有 HEAD 与 index 两个父提交；普通提交登记进去会破坏列表。
    if base::rev_parse(eng, &a.root, &format!("{}^2", a.hash)).await?.is_none() {
        return Err(RpcError::not_found(format!("Not a stash commit: {}", a.hash)));
    }
    GitCmd::new(eng, &a.root, "stash").args(["store", "--message", &a.message, &a.hash]).run_ok().await?;
    Ok(())
}

async fn files(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<StashFiles> {
    base::check_ref(hash)?;
    let parent = base::rev_parse(eng, root, &format!("{hash}^1")).await?.ok_or_else(|| RpcError::not_found(format!("Unknown stash {hash}")))?;
    let index_commit = base::rev_parse(eng, root, &format!("{hash}^2")).await?;
    let untracked_commit = base::rev_parse(eng, root, &format!("{hash}^3")).await?;
    let diff = |args: Vec<String>| async move {
        let o = GitCmd::new(eng, root, "diff-tree").args(["-r", "-M", "--raw", "--numstat", "-z", "--no-commit-id"]).args(args).silent().run_ok().await?;
        Ok::<_, RpcError>(base::parse_raw_numstat(&o.stdout))
    };
    Ok(StashFiles {
        changes: diff(vec![parent.clone(), hash.to_string()]).await?,
        index: match &index_commit {
            Some(i) => diff(vec![parent.clone(), i.clone()]).await?,
            None => vec![],
        },
        // 该提交没有父提交，--root 与空树比较。
        untracked: match &untracked_commit {
            Some(u) => diff(vec!["--root".into(), u.clone()]).await?,
            None => vec![],
        },
        parent,
        index_commit,
        untracked_commit,
    })
}

#[cfg(test)]
mod tests {
    use super::parse_subject;

    #[test]
    fn subjects() {
        let p = |s: &str| {
            let (b, m) = parse_subject(s);
            (b.unwrap_or_default(), m)
        };
        assert_eq!(p("WIP on main: 1a2b3c4 fix: a b"), ("main".into(), "fix: a b".into()));
        assert_eq!(p("On feature/x: 你好: y"), ("feature/x".into(), "你好: y".into()));
        assert_eq!(p("WIP on (no branch): 1a2b3c4 s"), ("".into(), "s".into()));
        assert_eq!(p("On (no branch): m"), ("".into(), "m".into()));
        assert_eq!(p("fix: something"), ("".into(), "fix: something".into()));
        assert_eq!(p("On second thought: no"), ("".into(), "On second thought: no".into()));
    }
}
