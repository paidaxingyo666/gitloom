//! 用某个修订的内容覆盖工作区文件，移植自 IDEA 的 GetVersionAction。
use super::file_log::LITERAL;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::rollback::would_overwrite;
use crate::modules::content;
use crate::types::RepoChangeKind;
use crate::util::{is_case_alias, join_repo_path};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GetArgs {
    root: PathBuf,
    rev: String,
    /// 该修订中的路径。
    path: String,
    /// 工作区中的当前路径。
    local_path: String,
    /// 用户已同意丢弃该文件的本地改动。
    #[serde(default)]
    overwrite: bool,
}

pub(super) async fn get(eng: &Arc<Engine>, a: GetArgs) -> Result<()> {
    let root = &a.root;
    let rev = base::rev_parse(eng, root, &a.rev).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision {}", a.rev)))?;
    let (target, local) = (join_repo_path(root, &a.path)?, join_repo_path(root, &a.local_path)?);
    let _g = eng.write_lock(root).await?;
    let git = |cmd: &'static str| GitCmd::new(eng, root, cmd).env(LITERAL, "1");
    if !a.overwrite && local.symlink_metadata().is_ok() {
        // 界面掌握的状态可能过时，也看不到未列出的忽略文件，是否有会丢失的内容以此刻的磁盘为准。
        let st = git("status").args(["--porcelain", "-z", "--untracked-files=all", "--ignored", "--no-renames"]).paths([&a.local_path]).silent().run_ok().await?;
        if !st.stdout.is_empty() {
            return Err(would_overwrite(vec![a.local_path]));
        }
    }
    match content::tree_entry(eng, root, &rev, &a.path).await? {
        // 该修订删除了文件。
        None => {
            if local.symlink_metadata().is_ok() {
                std::fs::remove_file(&local)?;
            }
            git("rm").args(["--cached", "--quiet", "--ignore-unmatch"]).paths([&a.local_path]).run_ok().await?;
        }
        Some(o) => {
            let bytes = content::object_bytes(eng, root, &a.path, &o).await?;
            // 仅大小写不同的改名在不区分大小写的磁盘上看起来“已存在”，交给 git mv 处理。
            if target.symlink_metadata().is_ok() && !is_case_alias(root, &a.path, &a.local_path) {
                return Err(RpcError::new("fileExists", format!("File already exists: {}", a.path)).with(json!({"files": [a.path]})));
            }
            let exists = local.symlink_metadata().is_ok();
            if exists && target != local {
                if let Some(dir) = target.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                git("mv").paths([&a.local_path, &a.path]).run_ok().await?;
            }
            content::write_worktree(&target, &bytes)?;
            if !exists {
                git("add").paths([&a.path]).run_ok().await?;
            }
        }
    }
    eng.notify_repo_changed(root, &[RepoChangeKind::Worktree, RepoChangeKind::Index], None);
    Ok(())
}
