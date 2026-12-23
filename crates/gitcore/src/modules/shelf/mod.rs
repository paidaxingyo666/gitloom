//! 搁置：把改动保存到应用数据目录并从工作区移除，之后可在任意提交上恢复。
//!
//! 与 IDEA 一样不依赖 git stash；每个文件保存 base 与 patched 的原始字节，恢复时做真正的三方合并。
mod apply;
mod capture;
mod location;
mod patches;
mod store;

use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError, RpcResult};
use crate::git::GitCmd;
use crate::modules::{changes, patch::snapshot};
use crate::rpc;
use crate::task::{self, TaskCtx};
use crate::types::{CommitItem, FileChange, FileId, RepoChangeKind, RootError};
use crate::util;
use capture::{Captured, Spec, Status};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use store::{Entry, Key, ListRef, Meta, Move, Store, SYNC_LIMIT};
use tokio::sync::OwnedMutexGuard;
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListArgs {
    project: String,
    #[serde(default)]
    include_deleted: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateArgs {
    project: String,
    items: Vec<CommitItem>,
    description: String,
    #[serde(default)]
    keep_local: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnshelveArgs {
    project: String,
    id: String,
    files: Option<Vec<FileId>>,
    changelist: Option<String>,
    remove_applied: bool,
}
#[derive(Deserialize)]
struct RenameArgs {
    project: String,
    id: String,
    description: String,
}
#[derive(Deserialize)]
struct FilesArgs {
    project: String,
    id: String,
    files: Option<Vec<FileId>>,
    #[serde(default)]
    permanent: bool,
}
#[derive(Deserialize)]
struct RestoreArgs {
    project: String,
    id: String,
    /// 撤销删除时恢复原来的时间；缺省为现在。
    time: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportArgs {
    project: String,
    id: String,
    files: Option<Vec<FileId>>,
    base_path: Option<PathBuf>,
}
#[derive(Deserialize)]
struct ImportArgs {
    project: String,
    paths: Vec<String>,
    /// 只导入补丁中的这些序号；仅在导入单个补丁文件时有意义。
    files: Option<Vec<usize>>,
    description: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocationArgs {
    project: String,
    /// 空表示默认位置。
    dir: Option<PathBuf>,
    #[serde(default)]
    move_existing: bool,
}
#[derive(Deserialize)]
struct ProjectArgs {
    project: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShelvedList {
    id: String,
    description: String,
    time: i64,
    recycled: bool,
    deleted: bool,
    changes: Vec<ShelvedChange>,
}
#[derive(Serialize)]
struct ShelvedChange {
    #[serde(flatten)]
    change: FileChange,
    root: PathBuf,
    binary: bool,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "shelf.list" => {
            let a: ListArgs = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            let s = Store::of(&p)?;
            s.purge();
            rpc::ok(s.all().into_iter().filter(|(_, m)| a.include_deleted || !m.deleted).map(to_list).collect::<Vec<_>>())
        }
        "shelf.create" => create_cmd(eng, rpc::args(args)?).await,
        "shelf.unshelve" => unshelve_cmd(eng, rpc::args(args)?).await,
        "shelf.rename" => {
            let a: RenameArgs = rpc::args(args)?;
            // 空名称忽略，与 IDEA 行内重命名一致。
            let d = one_line(&a.description);
            edit(eng, &a.project, |s| if d.is_empty() { s.load(&a.id).map(|_| ()) } else { s.update(&a.id, |m| m.description = d) })
        }
        "shelf.delete" => {
            let a: FilesArgs = rpc::args(args)?;
            let how = if a.permanent { Move::Purge } else { Move::Delete };
            move_cmd(eng, a, how)
        }
        "shelf.markApplied" => move_cmd(eng, rpc::args(args)?, Move::Recycle),
        "shelf.restore" => {
            let a: RestoreArgs = rpc::args(args)?;
            edit(eng, &a.project, |s| {
                s.update(&a.id, |m| {
                    (m.deleted, m.recycled) = (false, false);
                    m.time = a.time.unwrap_or_else(util::now_ms);
                })
            })
        }
        "shelf.cleanRecycled" => {
            let a: ProjectArgs = rpc::args(args)?;
            edit(eng, &a.project, |s| s.clean_recycled())
        }
        "shelf.location" => {
            let a: ProjectArgs = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            rpc::ok(location::get(&p)?)
        }
        "shelf.setLocation" => {
            let a: LocationArgs = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            // 等正在进行的搁置与取消搁置结束，它们仍在使用旧位置。
            let roots = p.roots.read().clone();
            let _locks = lock_roots(eng, roots).await?;
            let q = p.clone();
            let r = tokio::task::spawn_blocking(move || location::set(&q, a.dir, a.move_existing)).await.map_err(|e| RpcError::internal(e.to_string()))?;
            store::emit_changed(eng, &p);
            r.map(|_| Value::Null)
        }
        "shelf.findPatches" => {
            #[derive(Deserialize)]
            struct A {
                paths: Vec<String>,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(tokio::task::spawn_blocking(move || patches::collect(&a.paths)).await.map_err(|e| RpcError::internal(e.to_string()))?)
        }
        "shelf.import" => import_cmd(eng, rpc::args(args)?).await,
        "shelf.exportPatch" => {
            let a: ExportArgs = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            if a.base_path.as_ref().is_some_and(|b| !b.is_absolute()) {
                return Err(RpcError::invalid("The base path is not absolute"));
            }
            let s = Store::of(&p)?;
            let entries = apply::pick(&s.load(&a.id)?, keys(a.files).as_ref())?;
            rpc::ok(json!({"text": patches::export(eng, &p, &s, &a.id, &entries, a.base_path.as_deref()).await?}))
        }
        _ => rpc::unknown(cmd),
    }
}

fn to_list((id, m): (String, Meta)) -> ShelvedList {
    let changes = m
        .files
        .into_iter()
        .map(|e| ShelvedChange {
            change: FileChange { path: e.path, old_path: e.old_path, status: e.status, submodule: false, additions: e.additions, deletions: e.deletions, similarity: None },
            root: e.root,
            binary: e.binary,
        })
        .collect();
    ShelvedList { id, description: m.description, time: m.time, recycled: m.recycled, deleted: m.deleted, changes }
}

fn one_line(s: &str) -> String {
    s.replace("\r\n", " ").replace(['\r', '\n'], " ").trim().to_string()
}

fn keys(files: Option<Vec<FileId>>) -> Option<HashSet<Key>> {
    files.map(|f| f.into_iter().map(|f| (f.root, f.path)).collect())
}

fn edit(eng: &Engine, project: &str, f: impl FnOnce(&Store) -> Result<()>) -> RpcResult {
    let p = eng.project(project)?;
    let r = f(&Store::of(&p)?);
    store::emit_changed(eng, &p);
    r.map(|_| Value::Null)
}

fn move_cmd(eng: &Engine, a: FilesArgs, how: Move) -> RpcResult {
    let files = keys(a.files);
    edit(eng, &a.project, |s| {
        apply::pick(&s.load(&a.id)?, files.as_ref())?;
        s.move_files(&a.id, files.as_ref(), how)
    })
}

/// 按固定顺序加锁，避免两个多仓库操作互相等待。
async fn lock_roots(eng: &Arc<Engine>, roots: impl IntoIterator<Item = PathBuf>) -> Result<Vec<OwnedMutexGuard<()>>> {
    let mut v: Vec<PathBuf> = roots.into_iter().collect();
    v.sort();
    v.dedup();
    let mut out = vec![];
    for r in v {
        out.push(eng.write_lock(&r).await?);
    }
    Ok(out)
}

/// 屏蔽取消：写工作区的步骤中断会留下半成品。
pub async fn uninterruptible<F: std::future::Future>(f: F) -> F::Output {
    let ctx = task::current();
    task::scope(TaskCtx { id: ctx.id, cancel: CancellationToken::new() }, f).await
}

// ---------- 创建 ----------

async fn create_cmd(eng: &Arc<Engine>, a: CreateArgs) -> RpcResult {
    let p = eng.project(&a.project)?;
    let roots: Vec<PathBuf> = a.items.iter().map(|i| i.root.clone()).collect();
    if let Some(r) = roots.iter().find(|r| !p.roots.read().contains(r)) {
        return Err(RpcError::invalid(format!("Not a repository of the project: {}", r.display())));
    }
    let _locks = lock_roots(eng, roots.clone()).await?;
    let specs = specs_of_items(eng, &p, &a.items).await?;
    if !a.keep_local {
        check_occupants(&specs)?;
    }
    let (id, saved) = save_shelf(eng, &p, specs, &one_line(&a.description), false).await?;
    store::emit_changed(eng, &p);
    if a.keep_local {
        return rpc::ok(json!({"id": id}));
    }
    let r = uninterruptible(rollback(eng, &a.items, &saved)).await;
    notify(eng, saved.iter().map(|c| &c.entry));
    match r {
        Ok(errors) if errors.is_empty() => rpc::ok(json!({"id": id})),
        Ok(errors) => Err(RpcError::new("rollbackFailed", &errors[0].message).with(json!({"id": id, "errors": errors}))),
        Err(e) => {
            // 已搁置但未能撤销：保留搁置，把 id 交给前端说明情况。
            let errors = [RootError::new(&saved[0].entry.root, &e.message).reason(&e.code)];
            Err(RpcError::new("rollbackFailed", &e.message).with(json!({"id": id, "errors": errors})))
        }
    }
}

fn notify<'a>(eng: &Engine, entries: impl Iterator<Item = &'a Entry>) {
    let mut by: BTreeMap<&Path, Vec<String>> = BTreeMap::new();
    for e in entries {
        let v = by.entry(&e.root).or_default();
        v.push(e.path.clone());
        v.extend(e.old_path.clone());
    }
    for (r, paths) in by {
        eng.notify_repo_changed(r, &[RepoChangeKind::Worktree, RepoChangeKind::Index], Some(paths));
    }
}

/// 有内容的 blob（模式, oid）；不存在时 git 给出全 0。
fn blob_of(x: &(String, String)) -> Option<(String, String)> {
    (!x.0.is_empty() && x.0 != "000000").then(|| x.clone())
}

async fn specs_of_items(eng: &Arc<Engine>, p: &Project, items: &[CommitItem]) -> Result<Vec<Spec>> {
    let lists = capture::changelists(eng, p).await;
    let mut out = vec![];
    let mut seen = HashSet::new();
    let mut states: HashMap<PathBuf, (HashMap<String, Status>, bool)> = HashMap::new();
    for it in items {
        if !seen.insert((it.root.clone(), it.path.clone())) {
            continue;
        }
        if !states.contains_key(&it.root) {
            let mut map: HashMap<String, Status> = HashMap::new();
            for s in capture::status(eng, &it.root, false, true).await? {
                // `git rm --cached` 后同一路径既是“已删除”又是“未版本”，以前者为准，内容从磁盘读取。
                if s.untracked {
                    map.entry(s.path.clone()).or_insert(s);
                } else {
                    map.insert(s.path.clone(), s);
                }
            }
            let fm = capture::file_mode(eng, &it.root).await?;
            states.insert(it.root.clone(), (map, fm));
        }
        let (map, fm) = &states[&it.root];
        // 被忽略的文件不在 status 中，与未版本文件同等对待；没有改动的已跟踪文件跳过。
        let st = match map.get(&it.path) {
            Some(s) => s.clone(),
            None => match untracked_status(eng, &it.root, &it.path).await? {
                Some(s) => s,
                None => continue,
            },
        };
        if st.unmerged {
            return Err(RpcError::new("unmerged", "File has unresolved conflicts").with(json!({"root": it.root, "files": [it.path]})));
        }
        if st.submodule {
            continue;
        }
        // 原路径确实已删除才是重命名，否则是新增（复制）。
        let old = it.old_path.as_ref().filter(|o| **o != it.path).and_then(|o| map.get(o)).filter(|o| !o.unmerged && blob_of(&o.head).is_some() && blob_of(&st.head).is_none());
        let old = match old {
            Some(o) if !apply::exists_exact(&it.root, &o.path, Some(&it.path))? => Some(o),
            _ => None,
        };
        out.push(Spec {
            root: it.root.clone(),
            path: it.path.clone(),
            old_path: old.map(|o| o.path.clone()),
            head: blob_of(&old.unwrap_or(&st).head),
            status: st,
            selection: it.selection.clone(),
            changelist: list_of(&lists, &it.root, &it.path),
            file_mode: *fm,
            untracked: false,
        });
    }
    Ok(out)
}

fn occupied(root: &Path, path: &str, files: Vec<String>) -> RpcError {
    RpcError::new("pathOccupied", format!("Untracked files are in the place of {path}: {}", files.join(", "))).with(json!({"root": root, "files": files}))
}

/// 回滚会删掉占着原位置的其他文件；它们没有一起被选中时拒绝搁置。
fn check_occupants(specs: &[Spec]) -> Result<()> {
    let chosen: HashSet<(&Path, &str)> = specs.iter().map(|s| (s.root.as_path(), s.path.as_str())).collect();
    for s in specs.iter().filter(|s| s.head.is_some()) {
        for p in std::iter::once(&s.path).chain(&s.old_path) {
            let files: Vec<String> = capture::occupants(&s.root, p)?.into_iter().filter(|o| !chosen.contains(&(s.root.as_path(), o.as_str()))).collect();
            if !files.is_empty() {
                return Err(occupied(&s.root, p, files));
            }
        }
    }
    Ok(())
}

/// 存在于磁盘但不受版本控制的文件（含被忽略的）。
async fn untracked(eng: &Arc<Engine>, entries: impl Iterator<Item = &Entry>) -> Result<HashSet<Key>> {
    let mut by: BTreeMap<&Path, Vec<String>> = BTreeMap::new();
    for e in entries {
        if apply::exists_exact(&e.root, &e.path, None)? {
            by.entry(&e.root).or_default().push(e.path.clone());
        }
    }
    let mut out = HashSet::new();
    for (root, paths) in by {
        let mut tracked: HashSet<String> = HashSet::new();
        for o in changes::status::run_on_paths(eng, root, "ls-files", &["-z"], &paths, true).await? {
            if !o.ok() {
                return Err(o.to_error("ls-files"));
            }
            tracked.extend(crate::base::split_z(&o.stdout));
        }
        out.extend(paths.into_iter().filter(|p| !tracked.contains(p)).map(|p| (root.to_path_buf(), p)));
    }
    Ok(out)
}

async fn untracked_status(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<Option<Status>> {
    if !apply::exists_exact(root, path, None)? {
        return Ok(None);
    }
    let o = GitCmd::new(eng, root, "ls-files").arg("-z").env("GIT_LITERAL_PATHSPECS", "1").paths([path]).silent().run_ok().await?;
    Ok(o.stdout.is_empty().then(|| Status { path: path.into(), x: '?', y: '?', untracked: true, ..Default::default() }))
}

fn list_of(lists: &[capture::Changelist], root: &Path, path: &str) -> Option<ListRef> {
    let key = (root.to_path_buf(), path.to_string());
    lists.iter().find(|l| l.files.contains(&key)).map(|l| ListRef { id: l.id.clone(), name: l.name.clone() })
}

/// 写入一份搁置并校验。不改动工作区。
async fn save_shelf(eng: &Arc<Engine>, p: &Project, specs: Vec<Spec>, description: &str, system: bool) -> Result<(String, Vec<Captured>)> {
    let store = Store::of(p)?;
    let with_index = system || eng.settings.get().git.staging_area_enabled;
    let w = Arc::new(store.writer(specs.len() <= SYNC_LIMIT)?);
    let res = capture::parallel(specs.into_iter().enumerate().collect(), |(n, s)| capture::capture(eng.clone(), w.clone(), n, s, with_index)).await;
    let mut saved = vec![];
    for r in res {
        saved.extend(r?);
    }
    if saved.is_empty() {
        return Err(RpcError::new("nothingToShelve", "No file changes to shelve"));
    }
    let meta = Meta {
        version: 1,
        description: description.to_string(),
        time: util::now_ms(),
        recycled: false,
        deleted: false,
        to_delete: system,
        files: saved.iter().map(|c| c.entry.clone()).collect(),
    };
    let w = Arc::into_inner(w).ok_or_else(|| RpcError::internal("Shelf writer is still in use"))?;
    let id = w.commit(&meta)?;
    Ok((id, saved))
}

/// 搁置之后文件又被编辑过，或冒出了没有保存却会被波及的文件，则不能回滚，否则内容会丢失。
fn check_unchanged(saved: &[&Captured]) -> Result<()> {
    let known: HashSet<(&Path, &str)> = saved.iter().map(|c| (c.entry.root.as_path(), c.entry.path.as_str())).collect();
    for c in saved {
        let e = &c.entry;
        let changed = |p: &str| RpcError::new("fileChanged", format!("File was changed during the operation: {p}"));
        let now = capture::read_present(&e.root, &e.path)?.map(|f| util::sha1_hex(&f.bytes));
        if now != c.work_hash {
            return Err(changed(&e.path));
        }
        for p in std::iter::once(&e.path).chain(&e.old_path) {
            if let Some(o) = capture::occupants(&e.root, p)?.iter().find(|o| !known.contains(&(e.root.as_path(), o.as_str()))) {
                return Err(changed(o));
            }
        }
        if let Some(old) = &e.old_path {
            if capture::read_present(&e.root, old)?.is_some() && apply::exists_exact(&e.root, old, Some(&e.path))? {
                return Err(changed(old));
            }
        }
    }
    Ok(())
}

async fn rollback(eng: &Arc<Engine>, items: &[CommitItem], saved: &[Captured]) -> Result<Vec<RootError>> {
    check_unchanged(&saved.iter().collect::<Vec<_>>())?;
    let sel: HashMap<Key, &CommitItem> = items.iter().rev().map(|i| ((i.root.clone(), i.path.clone()), i)).collect();
    let mut errors = vec![];
    let mut tracked = vec![];
    let loose = untracked(eng, saved.iter().map(|c| &c.entry).filter(|e| e.base.is_none())).await?;
    for c in saved {
        let e = &c.entry;
        let mut selection = sel.get(&e.key()).and_then(|i| i.selection.clone()).filter(|_| !e.binary);
        if e.base.is_none() {
            // 新文件没有 HEAD 版本可回滚：只搁置了一部分时写回其余行，否则由下面整体移除。
            if let Some(s) = selection.take() {
                let Some(f) = capture::read_work(&e.root, &e.path)? else { continue };
                let rest = capture::select_bytes(eng, &e.root, &e.path, &[], &f.bytes, &s, false)?;
                if !rest.is_empty() {
                    let abs = capture::work_path(&e.root, &e.path)?;
                    let perm = std::fs::metadata(&abs)?.permissions();
                    crate::modules::content::write_worktree(&abs, &rest)?;
                    std::fs::set_permissions(&abs, perm)?;
                    continue;
                }
            }
            if loose.contains(&e.key()) {
                if let Err(x) = apply::remove_file(&e.root, &e.path) {
                    errors.push(RootError { files: Some(vec![e.path.clone()]), ..RootError::new(&e.root, x.message).reason(&x.code) });
                }
                continue;
            }
        }
        tracked.push(CommitItem { root: e.root.clone(), path: e.path.clone(), old_path: e.old_path.clone(), selection });
    }
    if !tracked.is_empty() {
        errors.extend(changes::rollback_items(eng, &tracked, true).await?);
    }
    // 只改大小写的重命名在大小写不敏感的文件系统上，“恢复旧名、删除新名”会把同一个文件删掉。
    for e in saved.iter().map(|c| &c.entry) {
        if let Some(old) = e.old_path.as_ref().filter(|o| o.to_lowercase() == e.path.to_lowercase()) {
            // 有失败时新文件可能原样留着，再检出旧名会覆盖它或多出一个文件。
            if !errors.is_empty() && apply::exists_exact(&e.root, &e.path, None)? {
                continue;
            }
            if !apply::exists_exact(&e.root, old, None)? {
                GitCmd::new(eng, &e.root, "checkout").arg("HEAD").env("GIT_LITERAL_PATHSPECS", "1").paths([old]).run_ok().await?;
            }
        }
    }
    Ok(errors)
}

// ---------- 取消搁置 ----------

async fn unshelve_cmd(eng: &Arc<Engine>, a: UnshelveArgs) -> RpcResult {
    let p = eng.project(&a.project)?;
    let store = Store::of(&p)?;
    let files = keys(a.files);
    let first = apply::pick(&store.load(&a.id)?, files.as_ref())?;
    if let Some(l) = &a.changelist {
        let lists = capture::changelists(eng, &p).await;
        if !lists.is_empty() && !lists.iter().any(|x| x.id == *l) {
            return Err(RpcError::not_found(format!("Unknown changelist {l}")));
        }
    }
    let _locks = lock_roots(eng, first.iter().map(|e| e.root.clone())).await?;
    // 等锁期间搁置可能已被其他操作改动。
    let entries = apply::pick(&store.load(&a.id)?, files.as_ref())?;
    let restore_index = eng.settings.get().git.staging_area_enabled;
    if task::current().cancel.is_cancelled() {
        return Err(RpcError::canceled());
    }
    let paths = |e: &Entry| std::iter::once(e.path.clone()).chain(e.old_path.clone()).map(|path| FileId { root: e.root.clone(), path }).collect::<Vec<_>>();
    let mut before = snapshot::take(eng, &entries.iter().flat_map(paths).collect::<Vec<_>>()).await?;
    let mut out = uninterruptible(apply::apply(eng, &store, &a.id, entries, restore_index, before.as_mut())).await?;
    // 出错或有冲突时用户可以整体撤回，与应用补丁相同。
    let undo = match before.filter(|_| !out.errors.is_empty() || !out.conflicts.is_empty()) {
        Some(b) => uninterruptible(snapshot::keep_written(eng, &p, b)).await.ok(),
        None => None,
    };
    notify(eng, out.applied.iter());
    let name = store.load(&a.id)?.description;
    // 内容已写回，另存失败只提示：原搁置里仍有一份。
    if let Err(e) = keep_index(&store, &a.id, &out.index_lost) {
        out.errors.push(RootError::new(&out.index_lost[0].root, e.message).reason("index"));
    }
    assign(eng, &p, &out.applied, a.changelist.as_deref(), Some(&name), &mut out.errors).await;
    if a.remove_applied && !out.applied.is_empty() {
        store.move_files(&a.id, Some(&out.keys()), Move::Recycle)?;
    }
    store::emit_changed(eng, &p);
    rpc::ok(json!({"applied": out.applied.len(), "errors": out.errors, "conflicts": out.conflicts, "snapshot": undo}))
}

/// 用过的搁置会被清除，界面上也看不到其中的暂存内容，没能还原的要另存。
/// 随后从原搁置中去掉，再次取消搁置时不会重复另存。
fn keep_index(store: &Store, id: &str, lost: &[Entry]) -> Result<()> {
    if lost.is_empty() {
        return Ok(());
    }
    store.split_index(id, lost)?;
    let lost: HashSet<Key> = lost.iter().map(|e| e.key()).collect();
    store.update(id, |m| m.files.iter_mut().filter(|e| lost.contains(&e.key())).for_each(|e| e.index = None))
}

/// 归入指定 changelist；未指定时放回搁置前所在的列表。
/// 该列表已不存在（或来自导入的补丁）且开启了自动创建时，归入与搁置同名的列表 `fallback`。
async fn assign(eng: &Arc<Engine>, p: &Arc<Project>, entries: &[Entry], target: Option<&str>, fallback: Option<&str>, errors: &mut Vec<RootError>) {
    let lists = if target.is_some() || entries.is_empty() { vec![] } else { capture::changelists(eng, p).await };
    let mut by: BTreeMap<String, Vec<FileId>> = BTreeMap::new();
    let mut homeless = vec![];
    for e in entries {
        let id = target.or(e.changelist.as_ref().map(|c| c.id.as_str()).filter(|id| lists.iter().any(|l| l.id == *id)));
        let file = FileId { root: e.root.clone(), path: e.path.clone() };
        match id {
            Some(id) => by.entry(id.to_string()).or_default().push(file),
            None => homeless.push(file),
        }
    }
    let name = fallback.map(str::trim).filter(|n| !n.is_empty() && !homeless.is_empty() && !lists.is_empty() && eng.settings.get().changes.create_changelists_automatically);
    if let Some(name) = name {
        let id = match lists.iter().find(|l| l.name == name) {
            Some(l) => Ok(l.id.clone()),
            None => changes::dispatch(eng, "changes.createList", json!({"project": p.id, "name": name, "comment": "", "active": false})).await.map(|v| v["id"].as_str().unwrap_or_default().to_string()),
        };
        match id {
            Ok(id) => by.entry(id).or_default().extend(homeless),
            Err(e) => errors.push(RootError::new(&homeless[0].root, e.message).reason("changelist")),
        }
    }
    for (id, files) in by {
        if let Err(e) = changes::assign_to_list(eng, p, &files, &id).await {
            errors.push(RootError { files: Some(files.iter().map(|f| f.path.clone()).collect()), ..RootError::new(&files[0].root, e.message).reason("changelist") });
        }
    }
}

// ---------- 导入与内容 ----------

async fn import_cmd(eng: &Arc<Engine>, a: ImportArgs) -> RpcResult {
    let p = eng.project(&a.project)?;
    let store = Store::of(&p)?;
    let (mut ids, mut errors) = (vec![], vec![]);
    for f in patches::collect(&a.paths) {
        match patches::import(eng, &p, &store, &f, a.files.as_deref(), a.description.as_deref()).await {
            Ok(Some(id)) => ids.push(id),
            Ok(None) => {}
            Err(e) if e.is_canceled() => return Err(e),
            Err(e) => errors.push(json!({"path": f, "message": e.message})),
        }
    }
    if !ids.is_empty() {
        store::emit_changed(eng, &p);
    }
    rpc::ok(json!({"ids": ids, "errors": errors}))
}

/// 供 `ContentRef::Shelf` 使用。`side` 为 base 或 patched；该侧不存在时返回 None。
/// `path` 可以是新路径，base 侧也接受重命名前的路径。
pub async fn load_content(eng: &Arc<Engine>, project: &str, shelf_id: &str, root: &Path, path: &str, side: &str) -> Result<Option<Vec<u8>>> {
    let p = eng.project(project)?;
    let store = Store::of(&p)?;
    let m = store.load(shelf_id)?;
    let base = match side {
        "base" => true,
        "patched" => false,
        _ => return Err(RpcError::invalid(format!("Unknown side {side}"))),
    };
    let find = |f: &dyn Fn(&Entry) -> bool| m.files.iter().find(|e| e.root == root && f(e));
    let e = find(&|e| e.path == path)
        .or_else(|| find(&|e| base && e.old_path.as_deref() == Some(path)))
        .ok_or_else(|| RpcError::not_found(format!("File is not in the shelf: {path}")))?;
    if e.patch_only() {
        let (old, new) = patches::fragments(e);
        return Ok(Some(if base { old } else { new }.into_bytes()));
    }
    match if base { &e.base } else { &e.patched } {
        Some(s) => store.read(shelf_id, &s.blob).map(Some),
        None => Ok(None),
    }
}

// ---------- 供 preserve 使用的系统搁置 ----------

/// 一处已跟踪的改动对应的待保存项。旧路径上又有了别的内容时，重命名拆成两处：
/// 否则恢复 HEAD 会覆盖它，之后又按重命名把它删掉。
fn tracked_specs(root: &Path, st: Status, changelist: Option<ListRef>, file_mode: bool) -> Result<Vec<Spec>> {
    let spec = |status: Status| Spec {
        root: root.to_path_buf(),
        path: status.path.clone(),
        old_path: status.orig.clone(),
        head: blob_of(&status.head),
        status,
        selection: None,
        changelist: changelist.clone(),
        file_mode,
        untracked: false,
    };
    let taken = match &st.orig {
        Some(old) => !capture::occupants(root, old)?.is_empty() || apply::exists_exact(root, old, Some(&st.path))?,
        None => false,
    };
    let Some(old) = st.orig.clone().filter(|_| taken) else { return Ok(vec![spec(st)]) };
    let staged = st.x == 'R';
    let gone = Status { path: old, x: if staged { 'D' } else { '.' }, y: '?', head: st.head.clone(), ..Default::default() };
    let new = Status { orig: None, x: if staged { 'A' } else { '.' }, head: Default::default(), ..st };
    Ok(vec![spec(gone), spec(new)])
}

/// 保存这些仓库的全部已跟踪改动并清空工作区，返回搁置 id（每个 changelist 一份）。
/// 调用者须持有写锁。失败时工作区保持或恢复原状。
pub async fn system_save(eng: &Arc<Engine>, p: &Arc<Project>, roots: &[PathBuf], message: &str) -> Result<Vec<(String, Vec<PathBuf>)>> {
    let lists = capture::changelists(eng, p).await;
    let mut groups: BTreeMap<Option<(usize, String)>, Vec<Spec>> = BTreeMap::new();
    for root in roots {
        let fm = capture::file_mode(eng, root).await?;
        let all = capture::status(eng, root, true, false).await?;
        let mut known: HashSet<String> = all.iter().map(|s| s.path.clone()).collect();
        for st in all {
            if st.unmerged {
                return Err(RpcError::new("unmerged", "File has unresolved conflicts").with(json!({"root": root, "files": [st.path]})));
            }
            if st.submodule {
                continue;
            }
            let list = list_of(&lists, root, &st.path);
            // 不在任何列表中的（如暂存区与工作区相互抵消的文件）随活动列表保存。
            let g = lists.iter().position(|x| list.as_ref().map_or(x.active, |l| l.id == x.id)).map(|i| (i, lists[i].name.clone()));
            let group = groups.entry(g).or_default();
            // 目录与文件互换后，占着原位置的未跟踪文件（含被忽略的）会在恢复 HEAD 时被删掉，随该改动一并保存。
            for p in std::iter::once(&st.path).chain(&st.orig) {
                for o in capture::occupants(root, p)? {
                    if known.insert(o.clone()) {
                        let status = Status { path: o.clone(), x: '?', y: '?', untracked: true, ..Default::default() };
                        group.push(Spec { root: root.clone(), path: o, old_path: None, head: None, status, selection: None, changelist: None, file_mode: fm, untracked: true });
                    }
                }
            }
            group.extend(tracked_specs(root, st, list, fm)?);
        }
    }
    let store = Store::of(p)?;
    let mut shelves: Vec<(String, Vec<Captured>)> = vec![];
    let r = async {
        for (g, specs) in groups {
            let name = match g {
                Some((_, l)) => format!("{message} [{l}]"),
                None => message.to_string(),
            };
            match save_shelf(eng, p, specs, &name, true).await {
                Ok(x) => shelves.push(x),
                Err(e) if e.code == "nothingToShelve" => {}
                Err(e) => return Err(e),
            }
        }
        check_unchanged(&shelves.iter().flat_map(|s| &s.1).collect::<Vec<_>>())
    }
    .await;
    let discard = |ids: &[(String, Vec<Captured>)]| {
        for (id, _) in ids {
            let _ = store.move_files(id, None, Move::Purge);
        }
    };
    if let Err(e) = r {
        discard(&shelves);
        return Err(e);
    }
    let all: Vec<&Entry> = shelves.iter().flat_map(|s| s.1.iter().map(|c| &c.entry)).collect();
    if let Err(mut e) = clear_worktree(eng, &all).await {
        let mut intact = true;
        for (id, saved) in &shelves {
            let es = saved.iter().map(|c| c.entry.clone()).collect::<Vec<_>>();
            let n = es.len();
            intact &= matches!(apply::apply(eng, &store, id, es, true, None).await, Ok(o) if o.applied.len() == n && o.errors.is_empty());
        }
        // 没能完全恢复（包括暂存区）时搁置必须留下，那是唯一的副本。
        if intact {
            discard(&shelves);
        } else {
            let names: Vec<String> = shelves.iter().filter_map(|s| store.load(&s.0).ok()).map(|m| m.description).collect();
            e.message.push_str(&format!("\nLocal changes were not fully restored and are kept in the shelf: {}", names.join(", ")));
        }
        store::emit_changed(eng, p);
        return Err(e);
    }
    if !shelves.is_empty() {
        store::emit_changed(eng, p);
    }
    Ok(shelves
        .into_iter()
        .map(|(id, saved)| {
            let mut r: Vec<PathBuf> = saved.into_iter().map(|c| c.entry.root).collect();
            r.sort();
            r.dedup();
            (id, r)
        })
        .collect())
}

/// 供使用 `git stash` 的流程调用：目录与文件互换时，git stash 会不声不响地删掉占着原位置的未跟踪文件。
pub async fn check_stashable(eng: &Arc<Engine>, root: &Path) -> Result<()> {
    let all = capture::status(eng, root, true, false).await?;
    let known: HashSet<&str> = all.iter().map(|s| s.path.as_str()).collect();
    for s in all.iter().filter(|s| !s.submodule) {
        for p in std::iter::once(&s.path).chain(&s.orig) {
            let files: Vec<String> = capture::occupants(root, p)?.into_iter().filter(|o| !known.contains(o.as_str())).collect();
            if !files.is_empty() {
                return Err(occupied(root, p, files));
            }
        }
    }
    Ok(())
}

/// 把已保存的路径还原到 HEAD。用显式路径而不是 `reset --hard`，不会碰到未保存的内容（如子模块）。
async fn clear_worktree(eng: &Arc<Engine>, entries: &[&Entry]) -> Result<()> {
    // HEAD 中没有的路径先移走。与 HEAD 的路径一起交给 git restore 时，目录与文件互换会让它报“路径不存在”。
    let mut added: BTreeMap<&Path, Vec<&str>> = BTreeMap::new();
    let mut restore: BTreeMap<&Path, Vec<&str>> = BTreeMap::new();
    for e in entries.iter().filter(|e| !e.untracked) {
        if e.base.is_none() || e.old_path.is_some() {
            added.entry(&e.root).or_default().push(&e.path);
        }
        if e.base.is_some() {
            restore.entry(&e.root).or_default().push(e.old_path.as_deref().unwrap_or(&e.path));
        }
    }
    for (root, paths) in added {
        GitCmd::new(eng, root, "update-index").args(["--force-remove", "-z", "--stdin"]).stdin(apply::nul(&paths)).run_ok().await?;
    }
    for e in entries.iter().filter(|e| e.base.is_none() || e.old_path.is_some()) {
        if capture::read_present(&e.root, &e.path)?.is_some() {
            apply::remove_file(&e.root, &e.path)?;
        }
    }
    for (root, paths) in restore {
        GitCmd::new(eng, root, "restore")
            .args(["--staged", "--worktree", "--source=HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"])
            .env("GIT_LITERAL_PATHSPECS", "1")
            .stdin(apply::nul(&paths))
            .run_ok()
            .await?;
    }
    Ok(())
}

/// 没能完全恢复的文件，其内容仍在搁置里。
pub struct NotRestored {
    pub root: PathBuf,
    pub files: Vec<String>,
    /// 工作区已恢复，缺的只是与工作区不同的暂存内容；它们单独存成了一份名称以 (index) 结尾的搁置。
    pub index_only: bool,
}

/// 恢复系统搁置。返回各仓库中未能恢复的文件。调用者须持有写锁。
pub async fn system_restore(eng: &Arc<Engine>, project: &str, id: &str) -> Result<Vec<NotRestored>> {
    let p = eng.project(project)?;
    let store = Store::of(&p)?;
    let entries = store.load(id)?.files;
    let mut out = apply::apply(eng, &store, id, entries, true, None).await?;
    assign(eng, &p, &out.applied, None, None, &mut vec![]).await;
    keep_index(&store, id, &out.index_lost)?;
    if !out.applied.is_empty() {
        store.move_files(id, Some(&out.keys()), Move::Recycle)?;
    }
    store::emit_changed(eng, &p);
    let mut by: BTreeMap<(PathBuf, bool), Vec<String>> = BTreeMap::new();
    for c in std::mem::take(&mut out.conflicts) {
        by.entry((c.root, false)).or_default().push(c.path);
    }
    for e in out.errors.into_iter().filter(|e| e.reason.as_deref() != Some("index")) {
        by.entry((e.root, false)).or_default().extend(e.files.unwrap_or_default());
    }
    for e in out.index_lost {
        by.entry((e.root, true)).or_default().push(e.path);
    }
    Ok(by.into_iter().map(|((root, index_only), files)| NotRestored { root, files, index_only }).collect())
}
