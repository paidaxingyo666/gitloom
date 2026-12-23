//! 保存 — 执行 — 恢复：检出、合并、更新、变基前保存本地改动，完成后恢复。
//! 对应 IDEA 的 GitPreservingProcess / GitChangesSaver。
//!
//! 用法：
//! ```ignore
//! let saved = preserve::save(eng, &roots, "checkout").await?;
//! let result = do_operation().await;          // 即使失败也要恢复
//! out.restore_conflicts = preserve::restore(eng, saved).await?;
//! ```
//! 内部的 future 都装箱：保存与恢复处在各操作调用链的最深处，内联会撑爆工作线程的栈。
//! 调用者必须已经持有各仓库写锁；本模块不会再次加锁。保存与恢复均不可取消，未版本文件不处理。
use crate::base::{self, Failure};
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::git::GitCmd;
use crate::modules::shelf::{self, uninterruptible};
use crate::types::{RepoChangeKind, RestoreConflict};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 某个仓库已保存的改动。
#[derive(Debug, Clone, PartialEq)]
pub enum Saved {
    /// 贮藏提交的哈希。
    Stash { root: PathBuf, hash: String },
    /// 搁置列表：project id 与 shelf id（可能同时覆盖多个仓库）。
    Shelf { project: String, shelf_id: String, roots: Vec<PathBuf> },
}

/// 按设置 `git.saveChangesPolicy` 保存 `roots` 中有改动的仓库。没有改动的仓库被跳过。
/// 任一仓库失败时会先恢复已保存的部分再返回错误，调用者不得继续执行操作。
pub async fn save(eng: &Arc<Engine>, roots: &[PathBuf], operation: &str) -> Result<Vec<Saved>> {
    let when = chrono::Local::now().format("%Y-%m-%d %H:%M");
    let msg = format!("Uncommitted changes before {operation} at {when}");
    uninterruptible(Box::pin(async {
        let mut saved = vec![];
        match save_all(eng, roots, &msg, &mut saved).await {
            Ok(()) => Ok(saved),
            Err(e) => {
                restore(eng, saved).await?;
                Err(e)
            }
        }
    }))
    .await
}

async fn save_all(eng: &Arc<Engine>, roots: &[PathBuf], msg: &str, saved: &mut Vec<Saved>) -> Result<()> {
    let shelve = eng.settings.get().git.save_changes_policy != "stash";
    let mut projects: Vec<(Arc<Project>, Vec<PathBuf>)> = vec![];
    let mut seen = vec![];
    for root in roots {
        if seen.contains(&root) || !base::has_local_changes(eng, root).await? {
            continue;
        }
        seen.push(root);
        // 同一仓库可能在多个窗口打开，取固定的一个，避免结果随哈希顺序变化。
        let p = if shelve { eng.projects_of_root(root).into_iter().min_by(|a, b| a.id.cmp(&b.id)) } else { None };
        match p {
            Some(p) => match projects.iter_mut().find(|x| x.0.id == p.id) {
                Some(x) => x.1.push(root.clone()),
                None => projects.push((p, vec![root.clone()])),
            },
            None => saved.extend(stash_one(eng, root, msg).await?),
        }
    }
    for (p, roots) in projects {
        for (shelf_id, roots) in Box::pin(shelf::system_save(eng, &p, &roots, msg)).await? {
            saved.push(Saved::Shelf { project: p.id.clone(), shelf_id, roots });
        }
    }
    Ok(())
}

async fn stash_one(eng: &Arc<Engine>, root: &Path, msg: &str) -> Result<Option<Saved>> {
    shelf::check_stashable(eng, root).await?;
    let before = base::rev_parse(eng, root, "refs/stash").await?;
    GitCmd::new(eng, root, "stash").args(["push", "-m", msg]).run_ok().await?;
    match base::rev_parse(eng, root, "refs/stash").await? {
        Some(hash) if Some(&hash) != before.as_ref() => Ok(Some(Saved::Stash { root: root.to_path_buf(), hash })),
        _ => Ok(None),
    }
}

/// 恢复已保存的改动。未能恢复的仓库在返回值中列出，其保存内容保留不删除。
/// 单项失败不影响其余项，因此总是返回 Ok。
pub async fn restore(eng: &Arc<Engine>, saved: Vec<Saved>) -> Result<Vec<RestoreConflict>> {
    uninterruptible(Box::pin(async {
        let mut out: Vec<RestoreConflict> = vec![];
        let mut add = |root: PathBuf, files: Vec<String>, kind: &str, id: &str, index_only: bool| match out.iter_mut().find(|c| c.root == root && c.saved_as == kind && c.index_only == index_only && (kind != "shelf" || c.shelf_id.as_deref().unwrap_or("") == id)) {
            Some(c) => c.files.extend(files),
            None => out.push(RestoreConflict {
                root,
                files,
                saved_as: kind.into(),
                shelf_id: (kind == "shelf" && !id.is_empty()).then(|| id.to_string()),
                hash: (kind == "stash").then(|| id.to_string()),
                index_only,
            }),
        };
        for s in saved {
            match s {
                Saved::Stash { root, hash } => {
                    let p = pop(eng, &root, &hash).await.unwrap_or(Popped { failed: Some(vec![]), index_only: vec![] });
                    if let Some(files) = p.failed {
                        add(root.clone(), files, "stash", &hash, false);
                    }
                    if !p.index_only.is_empty() {
                        add(root.clone(), p.index_only, "stash", &hash, true);
                    }
                    eng.notify_repo_changed(&root, &[RepoChangeKind::Worktree, RepoChangeKind::Index, RepoChangeKind::Stash], None);
                }
                Saved::Shelf { project, shelf_id, roots } => {
                    let failed = match Box::pin(shelf::system_restore(eng, &project, &shelf_id)).await {
                        Ok(v) => v,
                        Err(_) => roots.iter().map(|r| shelf::NotRestored { root: r.clone(), files: vec![], index_only: false }).collect(),
                    };
                    for f in failed {
                        // 暂存内容另存成了单独的搁置，不能让界面拿原来的 id 再去取回一次。
                        add(f.root, f.files, "shelf", if f.index_only { "" } else { &shelf_id }, f.index_only);
                    }
                    for r in roots {
                        eng.notify_repo_changed(&r, &[RepoChangeKind::Worktree, RepoChangeKind::Index], None);
                    }
                }
            }
        }
        Ok(out)
    }))
    .await
}

/// 任一项非空时贮藏仍然保留。
struct Popped {
    /// 有冲突或无法应用时为受影响的文件（可能不知道是哪些）。
    failed: Option<Vec<String>>,
    /// 工作区已放回，但只存在于暂存区的内容没有放回的文件。
    index_only: Vec<String>,
}

async fn pop(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Popped> {
    let staged = staged_only(eng, root, hash).await?;
    let run = |index: bool, keep: bool| async move {
        // 用户可能在操作期间手动删掉了条目；贮藏提交仍在，直接按哈希应用。
        let (verb, at) = match crate::modules::stash::locate(eng, root, hash).await {
            Ok(at) if !keep => ("pop", at),
            _ => ("apply", hash.to_string()),
        };
        GitCmd::new(eng, root, "stash").arg(verb).arg_if(index, "--index").arg(at).run().await
    };
    // 未启用暂存区界面时通常不恢复暂存状态，但有内容只存在于暂存区时，不恢复就等于丢掉。
    let index = eng.settings.get().git.staging_area_enabled || !staged.is_empty();
    let mut o = run(index, false).await?;
    let mut kept = vec![];
    if index && !o.ok() && o.all_text().to_lowercase().contains("conflicts in index") {
        kept = staged;
        o = run(false, !kept.is_empty()).await?;
    }
    if o.ok() {
        return Ok(Popped { failed: None, index_only: kept });
    }
    let files = base::unmerged_files(eng, root).await?;
    if !files.is_empty() {
        return Ok(Popped { failed: Some(files), index_only: kept });
    }
    // 什么都没有应用，全部内容都在贮藏里，不必单独说明暂存部分。
    let files = match base::classify(&o) {
        Failure::LocalChanges(f) | Failure::Untracked(f) => f,
        _ => vec![],
    };
    Ok(Popped { failed: Some(files), index_only: vec![] })
}

/// 贮藏中暂存内容既不同于当时的 HEAD、也不同于工作区的文件：这部分只记录在贮藏的第二父提交里。
async fn staged_only(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<Vec<String>> {
    let diff = |a: String, b: String| async move {
        let o = GitCmd::new(eng, root, "diff-tree").args(["-r", "-z", "--name-only", "--no-renames", &a, &b]).silent().run_ok().await?;
        Ok::<_, crate::error::RpcError>(base::split_z(&o.stdout))
    };
    let staged = diff(format!("{hash}^1"), format!("{hash}^2")).await?;
    if staged.is_empty() {
        return Ok(staged);
    }
    let unstaged: HashSet<String> = diff(format!("{hash}^2"), hash.to_string()).await?.into_iter().collect();
    Ok(staged.into_iter().filter(|f| unstaged.contains(f)).collect())
}
