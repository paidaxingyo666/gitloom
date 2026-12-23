//! 本地改动、changelist、部分提交范围、回滚、忽略。
mod ignore;
pub mod rollback;
pub mod status;
pub mod store;
pub mod tracker;
pub mod trash;

use crate::engine::{Engine, Project};
use crate::error::{Result, RpcResult};
use crate::git::GitCmd;
use crate::rpc;
use crate::types::{CommitItem, FileId, LineRange, RepoChangeKind, RootError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use rollback::find as find_change;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectArg {
    project: String,
}
#[derive(Deserialize)]
struct FilesArg {
    files: Vec<FileId>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "changes.get" => {
            let p = eng.project(&rpc::args::<ProjectArg>(args)?.project)?;
            rpc::ok(store::refresh(eng, &p, false, false).await?)
        }
        "changes.refresh" => {
            let p = eng.project(&rpc::args::<ProjectArg>(args)?.project)?;
            rpc::ok(store::refresh(eng, &p, true, false).await?)
        }
        "changes.createList" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                name: String,
                #[serde(default)]
                comment: String,
                #[serde(default)]
                active: bool,
            }
            let a: A = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            Ok(json!({"id": store::create_list(eng, &p, &a.name, &a.comment, a.active).await?}))
        }
        "changes.editList" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                id: String,
                name: String,
                comment: String,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(store::edit_list(eng, &eng.project(&a.project)?, &a.id, &a.name, &a.comment).await?)
        }
        "changes.deleteList" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                project: String,
                id: String,
                move_to: Option<String>,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(store::delete_list(eng, &eng.project(&a.project)?, &a.id, a.move_to.as_deref()).await?)
        }
        "changes.setActiveList" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                id: String,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(store::set_active(eng, &eng.project(&a.project)?, &a.id).await?)
        }
        "changes.move" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                items: Vec<FileId>,
                to: String,
                from: Option<String>,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(store::move_files(eng, &eng.project(&a.project)?, &a.items, &a.to, a.from.as_deref()).await?)
        }
        "changes.moveHunks" => {
            #[derive(Deserialize)]
            struct H {
                base: LineRange,
                work: LineRange,
            }
            #[derive(Deserialize)]
            struct A {
                project: String,
                file: FileId,
                hunks: Vec<H>,
                to: String,
            }
            let a: A = rpc::args(args)?;
            let hunks: Vec<_> = a.hunks.iter().map(|h| (h.base, h.work)).collect();
            rpc::ok(store::move_hunks(eng, &eng.project(&a.project)?, &a.file, &hunks, &a.to).await?)
        }
        "changes.hunks" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                file: FileId,
            }
            let a: A = rpc::args(args)?;
            hunks(eng, &eng.project(&a.project)?, &a.file).await
        }
        "changes.rollback" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                project: String,
                items: Vec<CommitItem>,
                delete_added: bool,
            }
            let a: A = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            Ok(json!({"errors": rollback_rpc(eng, &p, a.items, a.delete_added).await?}))
        }
        "changes.addToVcs" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                files: Vec<FileId>,
                to: Option<String>,
                #[serde(default)]
                force: bool,
            }
            let a: A = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            let r = add_to_vcs(eng, &a.files, a.force).await;
            store::refresh(eng, &p, false, false).await?;
            r?;
            if let Some(to) = a.to {
                // 传入的可能是目录，展开成实际新增的文件。
                let snap = store::refresh(eng, &p, false, false).await?;
                let files: Vec<FileId> = snap
                    .changelists
                    .iter()
                    .flat_map(|l| &l.changes)
                    .filter(|c| a.files.iter().any(|f| f.root == c.root && under(&c.change.path, &f.path)))
                    .map(|c| FileId { root: c.root.clone(), path: c.change.path.clone() })
                    .collect();
                store::move_files(eng, &p, &files, &to, None).await?;
            }
            Ok(Value::Null)
        }
        "changes.deleteFiles" => {
            delete_files(eng, &rpc::args::<FilesArg>(args)?.files).await?;
            Ok(Value::Null)
        }
        "changes.ignoreTargets" => rpc::ok(ignore::targets(eng, &rpc::args::<FilesArg>(args)?.files).await?),
        "changes.ignore" => {
            #[derive(Deserialize)]
            struct A {
                files: Vec<FileId>,
                target: PathBuf,
            }
            let a: A = rpc::args(args)?;
            let Some(root) = a.files.first().map(|f| f.root.clone()) else { return Ok(Value::Null) };
            {
                let _g = eng.write_lock(&root).await?;
                ignore::add(eng, &a.files, &a.target).await?;
            }
            eng.notify_repo_changed(&root, &[RepoChangeKind::Worktree], None);
            Ok(Value::Null)
        }
        "changes.lineStats" => {
            let p = eng.project(&rpc::args::<ProjectArg>(args)?.project)?;
            rpc::ok(line_stats(eng, &p).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

fn under(path: &str, dir: &str) -> bool {
    let d = dir.trim_end_matches('/');
    path == d || path.strip_prefix(d).map(|r| r.starts_with('/')).unwrap_or(false)
}

/// 按仓库分组，保持首次出现的顺序。
pub fn by_root(files: &[FileId]) -> Vec<(PathBuf, Vec<String>)> {
    let mut out: Vec<(PathBuf, Vec<String>)> = vec![];
    for f in files {
        match out.iter_mut().find(|(r, _)| *r == f.root) {
            Some((_, v)) => v.push(f.path.clone()),
            None => out.push((f.root.clone(), vec![f.path.clone()])),
        }
    }
    out
}

async fn hunks(eng: &Arc<Engine>, p: &Arc<Project>, f: &FileId) -> RpcResult {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct H {
        base: LineRange,
        work: LineRange,
        changelist_id: String,
    }
    let fb = store::file_blocks(eng, p, f, false).await?;
    let hash = match &fb.pair {
        Some(p) => crate::util::sha1_hex(&p.work_raw),
        None => std::fs::read(crate::util::join_repo_path(&f.root, &f.path)?).map(|b| crate::util::sha1_hex(&b)).unwrap_or_default(),
    };
    let hunks: Vec<H> = fb.blocks.into_iter().map(|b| H { base: b.base, work: b.work, changelist_id: b.list }).collect();
    Ok(json!({"hunks": hunks, "workHash": hash}))
}

async fn rollback_rpc(eng: &Arc<Engine>, p: &Arc<Project>, items: Vec<CommitItem>, delete_added: bool) -> Result<Vec<RootError>> {
    let ids: Vec<FileId> = items.iter().map(|i| FileId { root: i.root.clone(), path: i.path.clone() }).collect();
    let was_in = store::lists_of(eng, p, &ids).await?;
    let mut errors = vec![];
    for (root, _) in by_root(&ids) {
        let _g = eng.write_lock(&root).await?;
        // 未版本文件不在回滚范围内，防止 deleteAdded 误删它们。
        let known = status::read(eng, &root, status::TRACKED).await?;
        let tracked = |f: &str| known.entries.iter().any(|e| e.path == f || e.orig.as_deref() == Some(f));
        let mine: Vec<CommitItem> = items.iter().filter(|i| i.root == root && tracked(&i.path)).cloned().collect();
        let r = rollback_items(eng, &mine, delete_added).await;
        eng.notify_repo_changed(&root, &[RepoChangeKind::Worktree, RepoChangeKind::Index], None);
        errors.extend(r?);
    }
    store::sweep(eng, p, &was_in).await?;
    Ok(errors)
}

/// `git add` 未版本文件；默认跳过被忽略的文件（选中目录时尤其重要），`force` 时一并加入。
async fn add_to_vcs(eng: &Arc<Engine>, files: &[FileId], force: bool) -> Result<()> {
    for (root, mut paths) in by_root(files) {
        for p in &paths {
            crate::util::join_repo_path(&root, p)?;
        }
        let _g = eng.write_lock(&root).await?;
        let mut args = vec!["--ignore-errors", "-A"];
        if force {
            args.push("-f");
        } else {
            let mut ignored = vec![];
            for o in status::run_on_paths(eng, &root, "ls-files", &["-z", "--ignored", "--others", "--exclude-standard"], &paths, true).await? {
                ignored.extend(crate::base::split_z(&o.stdout));
            }
            paths.retain(|p| !ignored.contains(p));
        }
        let r = status::run_on_paths_ok(eng, &root, "add", &args, &paths).await;
        eng.notify_repo_changed(&root, &[RepoChangeKind::Index], None);
        r?;
    }
    Ok(())
}

async fn delete_files(eng: &Arc<Engine>, files: &[FileId]) -> Result<()> {
    let over = eng.state.get::<trash::TrashOverride>();
    for (root, paths) in by_root(files) {
        let mut abs = vec![];
        for p in &paths {
            let a = crate::util::join_repo_path(&root, p)?;
            if a == root || a.starts_with(root.join(".git")) {
                return Err(crate::error::RpcError::invalid(format!("Refusing to delete {p:?}")));
            }
            if std::fs::symlink_metadata(&a).is_ok() {
                abs.push(a);
            }
        }
        let r = {
            let _g = eng.write_lock(&root).await?;
            trash::trash(&over, &abs).await
        };
        eng.notify_repo_changed(&root, &[RepoChangeKind::Worktree], Some(paths));
        r?;
    }
    Ok(())
}

#[derive(Serialize)]
struct Stat {
    additions: u32,
    deletions: u32,
}

/// 键为 `根 + "/" + 路径`。二进制文件不包含在内。
async fn line_stats(eng: &Arc<Engine>, p: &Arc<Project>) -> Result<BTreeMap<String, Stat>> {
    let mut out = BTreeMap::new();
    let roots = p.roots.read().clone();
    for r in roots {
        for c in diff_against_head(eng, &r).await? {
            if let (Some(additions), Some(deletions)) = (c.additions, c.deletions) {
                out.insert(format!("{}/{}", r.display(), c.path), Stat { additions, deletions });
            }
        }
    }
    Ok(out)
}

async fn diff_against_head(eng: &Arc<Engine>, root: &Path) -> Result<Vec<crate::types::FileChange>> {
    let base = match crate::base::head(eng, root).await? {
        Some(h) => h,
        // 空仓库与空树比较；空树的 id 随对象格式不同，由 git 计算。
        None => GitCmd::new(eng, root, "hash-object").args(["-t", "tree", "--stdin"]).stdin(vec![]).silent().run_ok().await?.text().trim().to_string(),
    };
    let o = GitCmd::new(eng, root, "diff")
        .args([base.as_str(), "--raw", "--numstat", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"])
        .silent()
        .run_ok()
        .await?;
    Ok(crate::base::parse_raw_numstat(&o.stdout))
}

/// 回滚改动到 HEAD；`selection` 存在时只回滚选中的行。调用者须已持有写锁。
/// 供搁置等模块复用，签名保持稳定。`delete_added` 时新增与未版本文件都会从磁盘删除。
pub async fn rollback_items(eng: &Arc<Engine>, items: &[CommitItem], delete_added: bool) -> Result<Vec<RootError>> {
    rollback::run(eng, items, delete_added).await
}

/// 把文件归入指定 changelist（取消搁置、撤销提交后使用）。签名保持稳定。
/// 可在持有写锁时调用。
pub async fn assign_to_list(eng: &Arc<Engine>, project: &Arc<Project>, files: &[FileId], list_id: &str) -> Result<()> {
    store::assign_now(eng, project, files, list_id).await
}

/// 历史操作写完工作区之后归类。同一仓库可能在多个项目中打开，列表只属于其中一个。
/// 操作已经完成，失败不能让调用者丢掉结果，因此返回说明而不是错误。
pub async fn assign_after_write(eng: &Arc<Engine>, root: &std::path::Path, files: &[FileId], list_id: &str) -> Option<String> {
    let mut missing = None;
    let mut assigned = false;
    for p in eng.projects_of_root(root) {
        match assign_to_list(eng, &p, files, list_id).await {
            Ok(()) => assigned = true,
            Err(e) if e.code == "notFound" => missing = Some(e.message),
            Err(e) => return Some(e.message),
        }
    }
    missing.filter(|_| !assigned)
}
