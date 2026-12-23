//! 把历史提交中部分文件的改动搬到工作区，以及按路径拼接树对象。
use super::memory::Scratch;
use super::support::*;
use super::Outcome;
use crate::base::{self, check_ref, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::assign_after_write;
use crate::modules::changes::rollback::{endangered, would_overwrite, Source};
use crate::modules::changes::status::{run_batched, run_on_paths};
use crate::types::{FileChange, FileId, FileStatus, HistoryResult};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct TreeEntry {
    path: String,
    mode: String,
    oid: String,
}

/// 树中这些路径上的文件；不存在或是目录的路径不返回。
async fn entries(eng: &Arc<Engine>, root: &Path, tree: &str, paths: &[String]) -> Result<Vec<TreeEntry>> {
    let mut out = vec![];
    for o in run_on_paths(eng, root, "ls-tree", &["-z", "--full-tree", tree], paths, true).await? {
        if !o.ok() {
            return Err(o.to_error("ls-tree"));
        }
        for e in base::split_z(&o.stdout) {
            let Some((meta, path)) = e.split_once('\t') else { continue };
            let f: Vec<&str> = meta.split(' ').collect();
            if let [mode, kind, oid] = f[..] {
                if kind != "tree" {
                    out.push(TreeEntry { path: path.into(), mode: mode.into(), oid: oid.into() });
                }
            }
        }
    }
    Ok(out)
}

/// 选中的文件若是重命名的结果，把原路径一并算上，否则拆分后会丢失或重复文件。
pub async fn with_rename_sources(eng: &Arc<Engine>, root: &Path, from: &str, to: &str, paths: &[String]) -> Result<Vec<String>> {
    if paths.is_empty() {
        return Err(RpcError::invalid("No files selected"));
    }
    let o = GitCmd::new(eng, root, "diff-tree").args(["-r", "-M", "-z", "--name-status", from, to]).silent().run_ok().await?;
    let mut set: BTreeSet<String> = paths.iter().cloned().collect();
    for c in base::parse_name_status(&o.stdout) {
        if let (FileStatus::Renamed, Some(old)) = (c.status, c.old_path) {
            if set.contains(&c.path) || set.contains(&old) {
                set.insert(old);
                set.insert(c.path);
            }
        }
    }
    Ok(set.into_iter().collect())
}

/// `target` 树，但其中 `paths` 取自 `source` 树（`source` 中没有的则删除）。
pub async fn graft(eng: &Arc<Engine>, root: &Path, target: &str, source: &str, paths: &[String]) -> Result<String> {
    let dir = Scratch::new(root)?;
    let index = dir.path().join("index");
    let git = |c: &str| GitCmd::new(eng, root, c).env("GIT_INDEX_FILE", &index).silent();
    git("read-tree").arg(target).run_ok().await?;
    let zero = "0".repeat(target.len());
    // 先全部删除再加入，允许文件与目录互换位置。
    let mut info: Vec<u8> = vec![];
    for p in paths {
        info.extend_from_slice(format!("0 {zero}\t{p}\0").as_bytes());
    }
    for e in entries(eng, root, source, paths).await? {
        info.extend_from_slice(format!("{} {}\t{}\0", e.mode, e.oid, e.path).as_bytes());
    }
    let o = git("update-index").args(["-z", "--index-info"]).stdin(info).run().await?;
    if !o.ok() {
        // 选中部分与未选中部分在同一路径上一个是文件一个是目录，无法拆开。
        return Err(RpcError::new("unsupportedSplit", o.all_text()));
    }
    Ok(git("write-tree").run_ok().await?.text().trim().to_string())
}

#[derive(Deserialize)]
pub struct ApplyArgs {
    pub root: PathBuf,
    commit: String,
    parent: Option<String>,
    paths: Vec<String>,
    reverse: bool,
    changelist: Option<String>,
}

pub async fn apply_changes(eng: &Arc<Engine>, a: ApplyArgs) -> Result<Outcome> {
    let root = &a.root;
    let head = require_head(eng, root).await?;
    let unmerged = base::unmerged_files(eng, root).await?;
    if a.paths.iter().any(|p| unmerged.contains(p)) {
        return Err(RpcError::new("unmerged", "There are unresolved conflicts").with(serde_json::json!({"files": unmerged})));
    }
    let commit = resolve(eng, root, check_ref(&a.commit)?).await?;
    let new = tree_of(eng, root, &commit).await?;
    let parent = match &a.parent {
        Some(p) => Some(resolve(eng, root, check_ref(p)?).await?),
        None => base::rev_parse(eng, root, &format!("{commit}^1")).await?,
    };
    let old = match parent {
        Some(p) => tree_of(eng, root, &p).await?,
        None => GitCmd::new(eng, root, "hash-object").args(["-t", "tree", "-w", "--stdin"]).stdin("").silent().run_ok().await?.text().trim().to_string(),
    };
    let paths = with_rename_sources(eng, root, &old, &new, &a.paths).await?;
    let partial = graft(eng, root, &old, &new, &paths).await?;
    let (from, to) = if a.reverse { (partial, old) } else { (old, partial) };
    if from == to {
        return Ok(success(&head, &head).into());
    }
    let (result, touched) = if git_version(eng, root).await? >= (2, 45) {
        merge_into_worktree(eng, root, &from, &to, paths, &head).await?
    } else {
        apply_patch(eng, root, &from, &to, paths, &head).await?
    };
    let mut changelist_error = None;
    if let (Some(list), HistoryResult::Success { .. } | HistoryResult::Conflicts { .. }) = (&a.changelist, &result) {
        let files: Vec<FileId> = touched.into_iter().map(|path| FileId { root: root.clone(), path }).collect();
        // 工作区已经改完，此时取消不能把结果报告成“已取消”。
        changelist_error = shield(assign_after_write(eng, root, &files, list)).await;
    }
    Ok(Outcome { changelist_error, ..result.into() })
}

async fn tree_of(eng: &Arc<Engine>, root: &Path, commit: &str) -> Result<String> {
    Ok(GitCmd::new(eng, root, "rev-parse").args(["--verify", "--end-of-options"]).arg(format!("{commit}^{{tree}}")).silent().run_ok().await?.text().trim().to_string())
}

/// 旧版 git：用带三方回退的补丁。--3way 要求涉及的文件没有未暂存改动。
async fn apply_patch(eng: &Arc<Engine>, root: &Path, from: &str, to: &str, paths: Vec<String>, head: &str) -> Result<(HistoryResult, Vec<String>)> {
    let patch = GitCmd::new(eng, root, "diff-tree").args(["-p", "--binary", "--full-index", from, to]).silent().run_ok().await?.stdout;
    let (o, files) = shield(async {
        let o = GitCmd::new(eng, root, "apply").args(["--3way", "--whitespace=nowarn"]).stdin(patch).run().await?;
        Ok::<_, RpcError>((o, base::unmerged_files(eng, root).await?))
    })
    .await?;
    Ok(if !files.is_empty() {
        (HistoryResult::Conflicts { files }, paths)
    } else if o.ok() {
        (changed(head), paths)
    } else {
        (failed(&o), paths)
    })
}

/// HEAD 不动、只有工作区变化的成功结果。
fn changed(head: &str) -> HistoryResult {
    HistoryResult::Success { head: head.into(), previous_head: head.into(), up_to_date: None, fast_forward: None, commits: None }
}

/// 在真实暂存区中加入新文件、登记冲突。
async fn register(eng: &Arc<Engine>, root: &Path, written: &[FileChange], conflicts: &BTreeSet<String>, stages: &[(String, String)], hash_len: usize) -> Result<()> {
    let added: Vec<u8> = written.iter().filter(|c| c.status == FileStatus::Added && !conflicts.contains(&c.path)).flat_map(|c| c.path.bytes().chain([0])).collect();
    if !added.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["--add", "--replace", "-z", "--stdin"]).stdin(added).silent().run_ok().await?;
    }
    if !conflicts.is_empty() {
        let zero = "0".repeat(hash_len);
        let mut info = vec![];
        for p in conflicts {
            info.extend_from_slice(format!("0 {zero}\t{p}\0").as_bytes());
        }
        for (meta, p) in stages {
            info.extend_from_slice(format!("{meta}\t{p}\0").as_bytes());
        }
        GitCmd::new(eng, root, "update-index").args(["-z", "--index-info"]).stdin(info).silent().run_ok().await?;
    }
    Ok(())
}

/// 以工作区当前内容为一方做三方合并，再写回工作区；真实暂存区只登记冲突与新文件。
/// 全程使用临时暂存区，用户已暂存的内容不受影响。
async fn merge_into_worktree(eng: &Arc<Engine>, root: &Path, from: &str, to: &str, mut paths: Vec<String>, head: &str) -> Result<(HistoryResult, Vec<String>)> {
    let dir = Scratch::new(root)?;
    let real = base::git_dir(root)?.join("index");
    let index = dir.path().join("index");
    let git = |c: &str| GitCmd::new(eng, root, c).env("GIT_INDEX_FILE", &index);
    for attempt in 0.. {
        // 从真实暂存区复制，保留文件状态缓存，大仓库中不必重新读取所有文件。
        if real.exists() {
            std::fs::copy(&real, &index)?;
        }
        if !git("write-tree").silent().run().await?.ok() {
            git("read-tree").args(["--reset", head]).silent().run_ok().await?;
        }
        git("update-index").args(["-q", "--refresh"]).silent().run().await?;
        let present: Vec<u8> = paths.iter().flat_map(|p| p.bytes().chain([0])).collect();
        git("update-index").args(["--add", "--remove", "--replace", "-z", "--stdin"]).stdin(present).silent().run_ok().await?;
        let ours = git("write-tree").silent().run_ok().await?.text().trim().to_string();

        let o = git("merge-tree").args(["--write-tree", "--no-messages", "-z"]).arg(format!("--merge-base={from}")).args([ours.as_str(), to]).silent().run().await?;
        if o.code > 1 || o.code < 0 {
            return Err(o.to_error("merge-tree"));
        }
        let mut fields = base::split_z(&o.stdout).into_iter();
        let merged = fields.next().ok_or_else(|| RpcError::internal("merge-tree output"))?;
        let stages: Vec<(String, String)> = fields.filter_map(|f| f.split_once('\t').map(|(m, p)| (m.to_string(), p.to_string()))).collect();
        if merged == ours && stages.is_empty() {
            return Ok((success(head, head), vec![]));
        }
        let diff = GitCmd::new(eng, root, "diff-tree").args(["-r", "-z", "--no-renames", "--name-status", &ours, &merged]).silent().run_ok().await?;
        let written = base::parse_name_status(&diff.stdout);
        let conflicts: BTreeSet<String> = stages.iter().map(|s| s.1.clone()).collect();
        // 从写工作区到登记冲突必须一气呵成：中途取消会留下带冲突标记、却不显示为冲突的文件。
        let w = shield(async {
            let w = git("read-tree").args(["-m", "-u", &ours, &merged]).run().await?;
            if w.ok() {
                register(eng, root, &written, &conflicts, &stages, ours.len()).await?;
            }
            Ok::<_, RpcError>(w)
        })
        .await?;
        if !w.ok() {
            match base::classify(&w) {
                // 改动因重命名落到了未选中的文件上，且它有本地改动：把它也纳入合并再试。
                Failure::LocalChanges(files) if attempt < 3 && files.iter().any(|f| !paths.contains(f)) => {
                    paths.extend(files);
                    continue;
                }
                Failure::LocalChanges(files) => return Ok((HistoryResult::LocalChanges { files }, vec![])),
                Failure::Untracked(files) => return Ok((HistoryResult::Untracked { files }, vec![])),
                _ => return Ok((failed(&w), vec![])),
            }
        }
        let touched: Vec<String> = written.into_iter().map(|c| c.path).chain(conflicts.iter().cloned()).collect::<BTreeSet<_>>().into_iter().collect();
        let result = if conflicts.is_empty() { changed(head) } else { HistoryResult::Conflicts { files: conflicts.into_iter().collect() } };
        return Ok((result, touched));
    }
    unreachable!()
}

#[derive(Deserialize)]
pub struct GetArgs {
    pub root: PathBuf,
    rev: String,
    paths: Vec<String>,
    /// 用户已确认覆盖 wouldOverwrite 列出的文件。
    #[serde(default)]
    overwrite: bool,
}

pub async fn get_from_revision(eng: &Arc<Engine>, a: GetArgs) -> Result<()> {
    let root = &a.root;
    if a.paths.is_empty() {
        return Err(RpcError::invalid("No files selected"));
    }
    let rev = resolve(eng, root, check_ref(&a.rev)?).await?;
    if !a.overwrite {
        let files = endangered(eng, root, &a.paths, Source::Tree(&rev), true).await?;
        if !files.is_empty() {
            return Err(would_overwrite(files));
        }
    }
    let v = git_version(eng, root).await?;
    // restore 只写工作区；旧版 checkout 会连带更新暂存区，是 2.23 之前唯一的办法。
    let (name, args) = if v >= (2, 23) { ("restore", vec![format!("--source={rev}"), "--worktree".into()]) } else { ("checkout", vec![rev]) };
    let cmd = || GitCmd::new(eng, root, name).args(args.iter());
    if v >= (2, 26) {
        let cmd = cmd().env("GIT_LITERAL_PATHSPECS", "1").args(["--pathspec-from-file=-", "--pathspec-file-nul"]).stdin(a.paths.join("\0"));
        return shield(cmd.run_ok()).await.map(|_| ());
    }
    match shield(run_batched(cmd, &a.paths, false)).await?.last() {
        Some(o) if !o.ok() => Err(o.to_error(name)),
        _ => Ok(()),
    }
}
