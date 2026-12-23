//! 预检与应用补丁到工作区。任何一步都不覆盖无法从补丁还原的用户内容。
use super::apply::{self, Status};
use super::matching::{parts, Index};
use super::parse::{parse_all, quote, Parsed};
use super::snapshot;
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::base::split_z;
use crate::modules::changes::status::{run_on_paths, run_on_paths_ok};
use crate::modules::shelf::uninterruptible;
use crate::modules::{changes, diff};
use crate::types::{FileId, FileStatus, RepoChangeKind, RootError};
use crate::modules::content::{decode_as, write_worktree};
use crate::util::{decode_text, encode_text, is_binary, is_dotgit, join_repo_path, DecodedText};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPatchFile {
    index: usize,
    old_path: Option<String>,
    new_path: Option<String>,
    status: FileStatus,
    binary: bool,
    hunks: usize,
    target: Option<FileId>,
    strip: usize,
    applicable: Applicable,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Applicable {
    Ok,
    AlreadyApplied,
    Conflict,
    MissingBase,
}

#[derive(Debug, Deserialize)]
pub struct ApplyFile {
    index: usize,
    target: FileId,
    strip: usize,
    /// 要新建的文件已存在时直接覆盖（用户已确认）。
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Serialize)]
pub struct PatchConflict {
    root: PathBuf,
    path: String,
    local: String,
    base: Option<String>,
    patched: String,
}

#[derive(Debug, Default, Serialize)]
pub struct ApplyResult {
    applied: usize,
    errors: Vec<RootError>,
    conflicts: Vec<PatchConflict>,
    /// 有错误或冲突时给出，可用 `patch.rollback` 撤回已应用的部分。
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<String>,
}

fn load(text: &str, reverse: bool) -> Result<Vec<Parsed>> {
    let v = parse_all(text)?;
    Ok(if reverse { v.into_iter().map(Parsed::reverse).collect() } else { v })
}

pub async fn preview(eng: &Arc<Engine>, project: &Project, text: &str, reverse: bool) -> Result<Vec<ParsedPatchFile>> {
    let patches = load(text, reverse)?;
    let index = Index::load(eng, project).await?;
    let mut out = Vec::with_capacity(patches.len());
    for (i, p) in patches.into_iter().enumerate() {
        let target = index.find(&p);
        let applicable = match &target {
            Some(t) => check(eng, &p, &t.file, t.strip).await?,
            None => Applicable::MissingBase,
        };
        out.push(ParsedPatchFile {
            index: i,
            status: p.file.status,
            binary: p.file.binary,
            hunks: p.file.hunks.len(),
            old_path: p.file.old_path,
            new_path: p.file.new_path,
            strip: target.as_ref().map_or(0, |t| t.strip),
            target: target.map(|t| t.file),
            applicable,
        });
    }
    Ok(out)
}

/// 某个文件应用后的样子，供对话框预览。目标可与自动匹配的不同；缺省时只能给出补丁自身的片段。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    applicable: Applicable,
    /// 应用后的仓库内路径。
    path: Option<String>,
    binary: bool,
    local: Option<String>,
    patched: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CheckFile {
    index: usize,
    target: Option<FileId>,
    strip: usize,
}

fn known(project: &Project, files: &[CheckFile]) -> Result<()> {
    match files.iter().filter_map(|f| f.target.as_ref()).find(|t| !project.roots.read().contains(&t.root)) {
        Some(t) => Err(RpcError::invalid(format!("Not a repository of this project: {}", t.root.display()))),
        None => Ok(()),
    }
}

/// 换了目标或剥离层数之后重新预检。
pub async fn recheck(eng: &Arc<Engine>, project: &Project, text: &str, files: &[CheckFile], reverse: bool) -> Result<Value> {
    known(project, files)?;
    let patches = load(text, reverse)?;
    let mut out = vec![];
    for f in files {
        let p = patches.get(f.index).ok_or_else(|| RpcError::invalid(format!("Patch index out of range: {}", f.index)))?;
        out.push(match &f.target {
            Some(t) => check(eng, p, t, f.strip).await?,
            None => Applicable::MissingBase,
        });
    }
    Ok(json!(out))
}

pub async fn preview_file(eng: &Arc<Engine>, project: &Project, text: &str, f: CheckFile, reverse: bool) -> Result<FilePreview> {
    known(project, std::slice::from_ref(&f))?;
    let patches = load(text, reverse)?;
    let p = patches.get(f.index).ok_or_else(|| RpcError::invalid(format!("Patch index out of range: {}", f.index)))?;
    let applicable = match &f.target {
        Some(t) => check(eng, p, t, f.strip).await?,
        None => Applicable::MissingBase,
    };
    let path = f.target.as_ref().map(|t| destination(p, &t.path, f.strip).unwrap_or_else(|_| t.path.clone()));
    let mut out = FilePreview { applicable, path, binary: p.file.binary, local: None, patched: None };
    let raw = f.target.as_ref().and_then(|t| safe_path(&t.root, &t.path).ok()).and_then(|a| std::fs::read(a).ok());
    // 二进制文件的纯重命名在补丁里没有二进制段。
    out.binary |= p.file.hunks.is_empty() && raw.as_deref().is_some_and(is_binary);
    if out.binary {
        return Ok(out);
    }
    let local = raw.and_then(|b| LocalText::new(b, p)).map(|l| l.dec.text);
    let deleted = p.file.status == FileStatus::Deleted;
    let Some(text) = local else {
        let (old, new) = p.file.fragments();
        out.local = (p.file.status != FileStatus::Added).then_some(old);
        out.patched = (!deleted).then_some(new);
        return Ok(out);
    };
    out.patched = if deleted {
        None
    } else if p.file.status == FileStatus::Added {
        apply::apply("", &p.file.hunks).0
    } else {
        match apply::apply(&text, &p.file.hunks) {
            (Some(t), Status::Success | Status::AlreadyApplied) => Some(t),
            (partial, _) => {
                let root = &f.target.as_ref().unwrap().root;
                let merged = find_base(eng, p, root).await?.map(|(base, theirs)| diff::merge_texts(&text, &base, &theirs).unwrap_or(theirs));
                merged.or(partial).or_else(|| Some(apply::guess_sides(&text, &p.file.hunks).1))
            }
        }
    };
    out.local = Some(text);
    Ok(out)
}

async fn check(eng: &Arc<Engine>, p: &Parsed, file: &FileId, strip: usize) -> Result<Applicable> {
    let Ok(abs) = safe_path(&file.root, &file.path) else { return Ok(Applicable::Conflict) };
    let exists = abs.symlink_metadata().is_ok();
    let added = p.file.status == FileStatus::Added;
    if !added && !abs.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
        return Ok(Applicable::MissingBase);
    }
    if p.file.binary || p.is_special() {
        if added && !exists {
            return Ok(Applicable::Ok);
        }
        let current = blob_id(eng, file).await?;
        let is = |b: &Option<String>| b.as_ref().is_some_and(|b| current.as_ref().is_some_and(|c| c.starts_with(b.as_str())));
        return Ok(if is(&p.new_blob) && !matches!(p.file.status, FileStatus::Renamed | FileStatus::Copied) {
            Applicable::AlreadyApplied
        } else if !added && (is(&p.old_blob) || p.old_blob.is_none()) {
            Applicable::Ok
        } else {
            Applicable::Conflict
        });
    }
    if matches!(p.file.status, FileStatus::Renamed | FileStatus::Copied) {
        let free = destination(p, &file.path, strip).is_ok_and(|n| safe_path(&file.root, &n).is_ok_and(|n| is_free(&n, &abs)));
        if !free {
            return Ok(Applicable::Conflict);
        }
    }
    if added && !exists {
        return Ok(Applicable::Ok);
    }
    if p.file.hunks.is_empty() && !added && p.file.status != FileStatus::Deleted {
        let same_mode = p.exec_change().is_none_or(|on| cfg!(unix) && is_executable(&abs) == on);
        return Ok(if p.file.status == FileStatus::Modified && same_mode { Applicable::AlreadyApplied } else { Applicable::Ok });
    }
    let Some(local) = read_text(&abs, p) else { return Ok(Applicable::Conflict) };
    if added {
        let same = apply::apply("", &p.file.hunks).0.is_some_and(|t| t == local.dec.text);
        return Ok(if same { Applicable::AlreadyApplied } else { Applicable::Conflict });
    }
    let r = local.apply(p);
    Ok(match r.status {
        _ if r.other_eol => Applicable::Conflict,
        Status::Success if p.file.status == FileStatus::Deleted && r.text.as_deref() != Some("") => Applicable::Conflict,
        Status::Success | Status::Partial => Applicable::Ok,
        Status::AlreadyApplied => Applicable::AlreadyApplied,
        Status::Failure => Applicable::Conflict,
    })
}

pub async fn apply(eng: &Arc<Engine>, project: &Arc<Project>, text: &str, files: &[ApplyFile], reverse: bool, changelist: Option<&str>) -> Result<ApplyResult> {
    let patches = load(text, reverse)?;
    let roots: BTreeSet<PathBuf> = files.iter().map(|f| f.target.root.clone()).collect();
    if let Some(r) = roots.iter().find(|r| !project.roots.read().contains(r)) {
        return Err(RpcError::invalid(format!("Not a repository of this project: {}", r.display())));
    }
    if let Some(f) = files.iter().find(|f| f.index >= patches.len()) {
        return Err(RpcError::invalid(format!("Patch index out of range: {}", f.index)));
    }
    // 按固定顺序取锁，避免与其他多仓库操作互相等待。
    let mut locks = vec![];
    for r in &roots {
        locks.push(eng.write_lock(r).await?);
    }
    let cancel = crate::task::current().cancel;
    // 重命名、复制涉及新旧两个路径。
    let paths = |f: &ApplyFile| {
        let to = matches!(patches[f.index].file.status, FileStatus::Renamed | FileStatus::Copied).then(|| destination(&patches[f.index], &f.target.path, f.strip).ok()).flatten();
        std::iter::once(f.target.path.clone()).chain(to)
    };
    let involved: Vec<FileId> = files
        .iter()
        .flat_map(|f| paths(f).map(|path| FileId { root: f.target.root.clone(), path }))
        .filter(|f| safe_path(&f.root, &f.path).is_ok())
        .collect();
    let mut before = snapshot::take(eng, &involved).await?;
    if cancel.is_cancelled() {
        return Err(RpcError::canceled());
    }
    let mut res = ApplyResult::default();
    let mut touched: Vec<FileId> = vec![];
    let mut created: BTreeMap<&PathBuf, Vec<String>> = BTreeMap::new();
    // 按补丁中的顺序应用：同一文件可能先后出现多次。
    let mut order: Vec<&ApplyFile> = files.iter().collect();
    order.sort_by_key(|f| f.index);
    let mut rest: BTreeMap<&PathBuf, Vec<String>> = BTreeMap::new();
    for f in order {
        let root = &f.target.root;
        // 只在文件之间响应取消，单个文件不会停在写了一半的状态。
        if cancel.is_cancelled() {
            rest.entry(root).or_default().push(f.target.path.clone());
            continue;
        }
        let mut wrote = false;
        if let Some(b) = &mut before {
            b.refresh(root, paths(f).collect::<Vec<_>>().iter().map(String::as_str));
        }
        let done = uninterruptible(apply_one(eng, &patches[f.index], &f.target, f.strip, f.overwrite, &mut wrote)).await;
        if let Some(b) = before.as_mut().filter(|_| wrote) {
            b.note(root, paths(f).collect::<Vec<_>>().iter().map(String::as_str));
        }
        match done {
            Ok(Outcome::Applied(path, index)) => {
                res.applied += 1;
                if let Some(e) = index {
                    res.errors.push(not_indexed(root, vec![path.clone()], e));
                } else if patches[f.index].file.status == FileStatus::Added {
                    created.entry(root).or_default().push(path.clone());
                }
                touched.push(FileId { root: root.clone(), path });
            }
            Ok(Outcome::Already) => {}
            Ok(Outcome::Conflict(c)) => {
                touched.push(FileId { root: root.clone(), path: c.path.clone() });
                res.conflicts.push(c);
            }
            Err(e) => {
                let mut r = RootError::new(root, e.message).reason(&e.code);
                r.files = Some(vec![f.target.path.clone()]);
                res.errors.push(r);
            }
        }
    }
    if !rest.is_empty() {
        if let Some(b) = before.take() {
            match uninterruptible(b.undo(eng)).await {
                Ok(()) => return Err(RpcError::canceled()),
                Err(b) => before = Some(b),
            }
        }
        // 撤不回来（文件过大没有快照，或恢复失败）时如实报告应用到了哪里。
        res.errors.extend(rest.into_iter().map(|(root, files)| RootError { files: Some(files), ..RootError::new(root, "Canceled").reason("canceled") }));
    }
    for (root, paths) in created {
        if let Err(e) = uninterruptible(stage_new(eng, root, &paths)).await {
            res.errors.push(not_indexed(root, paths, e));
        }
    }
    if let Some(b) = before.filter(|_| !res.errors.is_empty() || !res.conflicts.is_empty()) {
        res.snapshot = uninterruptible(snapshot::keep_written(eng, project, b)).await.ok();
    }
    drop(locks);
    for r in &roots {
        let paths: Vec<String> = files.iter().filter(|f| f.target.root == *r).map(|f| f.target.path.clone()).chain(touched.iter().filter(|t| t.root == *r).map(|t| t.path.clone())).collect();
        eng.notify_repo_changed(r, &[RepoChangeKind::Worktree, RepoChangeKind::Index], Some(paths));
    }
    if let Some(list) = changelist.filter(|_| !touched.is_empty()) {
        // 内容已经写入，归属失败不能让调用方丢掉冲突与撤回信息。
        if let Err(e) = changes::assign_to_list(eng, project, &touched, list).await {
            res.errors.push(RootError { files: Some(touched.iter().map(|t| t.path.clone()).collect()), ..RootError::new(&touched[0].root, e.message).reason("changelist") });
        }
    }
    Ok(res)
}

/// 内容已写入，只是没能更新暂存区。
fn not_indexed(root: &Path, files: Vec<String>, e: RpcError) -> RootError {
    RootError { files: Some(files), ..RootError::new(root, e.message).reason("index") }
}

enum Outcome {
    /// 应用后文件的仓库内路径，以及更新暂存区时的错误。
    Applied(String, Option<RpcError>),
    Already,
    Conflict(PatchConflict),
}

fn fail(code: &str, path: &str) -> RpcError {
    RpcError::new(code, path)
}

/// `wrote` 在动过工作区后置为真，出错返回时也有效。
async fn apply_one(eng: &Arc<Engine>, p: &Parsed, file: &FileId, strip: usize, overwrite: bool, wrote: &mut bool) -> Result<Outcome> {
    let (root, path) = (&file.root, &file.path);
    let abs = safe_path(root, path)?;
    if [p.old_mode, p.new_mode].contains(&Some(0o160000)) {
        return Err(fail("unsupported", path));
    }
    let meta = abs.symlink_metadata().ok();
    if p.file.status != FileStatus::Added && !meta.as_ref().is_some_and(|m| !m.is_dir()) {
        return Err(fail("missingBase", path));
    }
    if p.file.binary || p.is_special() {
        let r = if overwrite && p.file.status == FileStatus::Added && meta.as_ref().is_some_and(|m| m.is_file()) {
            overwrite_with_git(eng, p, file, &abs).await
        } else {
            apply_with_git(eng, p, file, strip).await
        };
        *wrote = matches!(r, Ok(Outcome::Applied(..)));
        return r;
    }
    if meta.as_ref().is_some_and(|m| m.file_type().is_symlink()) {
        return Err(fail("unsupported", path));
    }
    match p.file.status {
        FileStatus::Added => create_file(eng, p, file, &abs, meta.is_some(), overwrite, wrote).await,
        FileStatus::Deleted => {
            let local = read_text(&abs, p).ok_or_else(|| fail("binaryFile", path))?;
            if apply::apply(&local.dec.text, &p.file.hunks) != (Some(String::new()), Status::Success) {
                // 文件里有补丁之外的内容，删除后无法找回。
                return Err(fail("localChanges", path));
            }
            std::fs::remove_file(&abs)?;
            *wrote = true;
            Ok(Outcome::Applied(path.clone(), None))
        }
        _ => modify(eng, p, file, &abs, strip, wrote).await,
    }
}

async fn create_file(eng: &Arc<Engine>, p: &Parsed, file: &FileId, abs: &Path, exists: bool, overwrite: bool, wrote: &mut bool) -> Result<Outcome> {
    let path = &file.path;
    let text = apply::apply("", &p.file.hunks).0.ok_or_else(|| fail("patchSyntax", path))?;
    if exists {
        if abs.is_dir() {
            return Err(fail("fileExists", path));
        }
        let local = read_text(abs, p);
        if local.as_ref().is_some_and(|l| l.dec.text == text) {
            return Ok(Outcome::Already);
        }
        if !overwrite {
            let local = local.ok_or_else(|| fail("fileExists", path))?;
            if local.raw.is_empty() {
                return write_new(eng, p, file, abs, wrote).await;
            }
            local.check_mergeable(path)?;
            return Ok(Outcome::Conflict(PatchConflict { root: file.root.clone(), path: path.clone(), local: local.dec.text, base: None, patched: text }));
        }
    }
    write_new(eng, p, file, abs, wrote).await
}

async fn write_new(eng: &Arc<Engine>, p: &Parsed, file: &FileId, abs: &Path, wrote: &mut bool) -> Result<Outcome> {
    let path = &file.path;
    let bytes = p.whole_bytes(false).ok_or_else(|| fail("encoding", path))?;
    *wrote = true;
    write_worktree(abs, &bytes)?;
    // 可执行位要写进暂存区，因此先加入；其余由 apply 最后一并加入。
    let mut index = None;
    if p.new_mode.is_some_and(|m| m & 0o111 != 0) {
        index = stage_new(eng, &file.root, &[path.clone()]).await.err();
        match set_executable(eng, &file.root, path, true).await {
            Err(e) if cfg!(windows) => index = index.or(Some(e)),
            r => drop(r?),
        }
    }
    Ok(Outcome::Applied(path.clone(), index))
}

async fn modify(eng: &Arc<Engine>, p: &Parsed, file: &FileId, abs: &Path, strip: usize, wrote: &mut bool) -> Result<Outcome> {
    // 没有内容改动的重命名、复制与改模式对二进制文件同样适用，不解码。
    let (bytes, conflict) = if p.file.hunks.is_empty() { (None, None) } else { new_content(eng, p, file, abs).await? };
    let exec = p.exec_change();

    let mut path = file.path.clone();
    let mut index = None;
    let mut changed = bytes.is_some();
    match p.file.status {
        FileStatus::Renamed => {
            path = destination(p, &file.path, strip)?;
            let to = safe_path(&file.root, &path)?;
            if !is_free(&to, abs) {
                return Err(fail("fileExists", &path));
            }
            rename(eng, &file.root, &file.path, &path, abs, &to).await?;
            *wrote = true;
            if let Some(Err(e)) = bytes.map(|b| write_keep_mode(&to, &b)) {
                let _ = rename(eng, &file.root, &path, &file.path, &to, abs).await;
                return Err(e);
            }
            changed = true;
        }
        FileStatus::Copied => {
            path = destination(p, &file.path, strip)?;
            let to = safe_path(&file.root, &path)?;
            if to.symlink_metadata().is_ok() {
                return Err(fail("fileExists", &path));
            }
            if conflict.is_none() {
                let bytes = bytes.map_or_else(|| std::fs::read(abs), Ok)?;
                *wrote = true;
                write_worktree(&to, &bytes)?;
                index = stage_new(eng, &file.root, &[path.clone()]).await.err();
                changed = true;
            }
        }
        _ => {
            if let Some(b) = bytes {
                *wrote = true;
                write_keep_mode(abs, &b)?;
            }
        }
    }
    if let Some(c) = conflict {
        return Ok(Outcome::Conflict(PatchConflict { path, ..c }));
    }
    if let Some(on) = exec {
        *wrote = true;
        match set_executable(eng, &file.root, &path, on).await {
            Err(e) if cfg!(windows) => (changed, index) = (true, index.or(Some(e))),
            r => changed |= r?,
        }
    }
    Ok(if changed { Outcome::Applied(path, index) } else { Outcome::Already })
}

/// 应用后的字节；内容没有变化时为 None。对不上时给出冲突，两者不会同时有值。
async fn new_content(eng: &Arc<Engine>, p: &Parsed, file: &FileId, abs: &Path) -> Result<(Option<Vec<u8>>, Option<PatchConflict>)> {
    let local = read_text(abs, p).ok_or_else(|| fail("binaryFile", &file.path))?;
    let text = &local.dec.text;
    let mut r = local.apply(p);
    if r.other_eol {
        return Err(RpcError::new("lineEndings", "The patch changes line endings, but the file uses different ones"));
    }
    if matches!(r.status, Status::Partial | Status::Failure) {
        let conflict = match find_base(eng, p, &file.root).await? {
            Some((base, theirs)) => match diff::merge_texts(text, &base, &theirs) {
                Some(t) => {
                    r.text = Some(t);
                    None
                }
                None => Some((base, theirs)),
            },
            None if r.status == Status::Partial => None,
            None => Some(apply::guess_sides(text, &p.file.hunks)),
        };
        if let Some((base, patched)) = conflict {
            local.check_mergeable(&file.path)?;
            return Ok((None, Some(PatchConflict { root: file.root.clone(), path: file.path.clone(), local: local.dec.text, base: Some(base), patched })));
        }
    }
    if r.status == Status::AlreadyApplied || (r.text.as_ref() == Some(text) && r.exact.is_none() && local.new_bom(p) == local.dec.bom) {
        return Ok((None, None));
    }
    local.encode(p, &r).map(|b| (Some(b), None)).ok_or_else(|| fail("encoding", &file.path))
}

/// 把补丁应用到一份内容，供搁置导入使用。对不上，或无法无损写回时返回 None。
pub fn apply_bytes(p: &Parsed, content: &[u8]) -> Option<Vec<u8>> {
    if p.file.hunks.is_empty() {
        return Some(content.to_vec());
    }
    let local = LocalText::new(content.to_vec(), p)?;
    let r = local.apply(p);
    (!r.other_eol).then(|| local.encode(p, &r)).flatten()
}

/// 三方合并所需的基准：内嵌全文、补丁头里的 blob、或 `(revision X)` 版本。补丁必须能完整应用其上。
async fn find_base(eng: &Arc<Engine>, p: &Parsed, root: &Path) -> Result<Option<(String, String)>> {
    let mut candidates: Vec<String> = p.base_text.iter().cloned().collect();
    let mut specs: Vec<String> = p.old_blob.iter().cloned().collect();
    if let (Some(v), Some(path)) = (&p.old_version, &p.file.old_path) {
        if crate::base::check_ref(v).is_ok() {
            specs.push(format!("{v}:{path}"));
        }
    }
    for s in specs {
        let out = GitCmd::new(eng, root, "cat-file").args(["blob", &s]).silent().run().await?;
        if out.ok() && !is_binary(&out.stdout) {
            // 含无法还原字节的基准不能参与合并，替代字符会混进结果。
            candidates.extend(LocalText::new(out.stdout, p).map(|l| l.dec).filter(|d| !d.lossy).map(|d| d.text));
        }
    }
    Ok(candidates.into_iter().find_map(|b| match apply::apply(&b, &p.file.hunks) {
        (Some(t), Status::Success) => Some((b, t)),
        _ => None,
    }))
}

/// 重命名/复制后的路径：保持与源文件相同的基准目录和剥离层数。
fn destination(p: &Parsed, source: &str, strip: usize) -> Result<String> {
    let bad = || RpcError::invalid(source.to_string());
    let (old, new) = (parts(p.file.old_path.as_deref().ok_or_else(bad)?), parts(p.file.new_path.as_deref().ok_or_else(bad)?));
    let src = parts(source);
    let same_dir = old[..old.len().saturating_sub(1)] == new[..new.len().saturating_sub(1)];
    let kept = old.len().saturating_sub(strip);
    let out = if same_dir {
        [&src[..src.len().saturating_sub(1)], &new[new.len().saturating_sub(1)..]].concat()
    } else if kept <= src.len() && strip < new.len() {
        [&src[..src.len() - kept], &new[strip..]].concat()
    } else if src.len() < kept && strip + (kept - src.len()) < new.len() {
        // 仓库根位于补丁基准目录之下：路径开头多出的部分落在根之外。
        new[strip + (kept - src.len())..].to_vec()
    } else {
        return Err(bad());
    };
    if out.is_empty() {
        return Err(bad());
    }
    Ok(out.join("/"))
}

/// 目标位置可用：不存在，或只是源文件的大小写变化（不区分大小写的文件系统）。
fn is_free(to: &Path, from: &Path) -> bool {
    let lower = |p: &Path| p.to_string_lossy().to_lowercase();
    to.symlink_metadata().is_err()
        || (to != from && lower(to) == lower(from) && matches!((to.canonicalize(), from.canonicalize()), (Ok(a), Ok(b)) if lower(&a) == lower(&b)) && !lists_both(to, from))
}

fn lists_both(a: &Path, b: &Path) -> bool {
    let (Some(dir), Some(x), Some(y)) = (a.parent(), a.file_name(), b.file_name()) else { return true };
    if a.parent() != b.parent() {
        return true;
    }
    let names: Vec<_> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name()).collect();
    names.iter().any(|n| n == x) && names.iter().any(|n| n == y)
}

/// 优先用 `git mv`，这样暂存区里已有的内容会一起移动；未跟踪文件直接改名。
async fn rename(eng: &Arc<Engine>, root: &Path, from: &str, to: &str, from_abs: &Path, to_abs: &Path) -> Result<()> {
    if let Some(d) = to_abs.parent() {
        std::fs::create_dir_all(d)?;
    }
    let out = GitCmd::new(eng, root, "mv").arg("--").args([from, to]).silent().run().await?;
    if out.ok() {
        return Ok(());
    }
    if !is_tracked(eng, root, from).await? {
        return Ok(std::fs::rename(from_abs, to_abs)?);
    }
    // 直接改名会让暂存区停在旧路径上，不能当作成功。
    if let Some(d) = to_abs.parent() {
        let _ = std::fs::remove_dir(d);
    }
    Err(out.to_error("mv"))
}

async fn is_tracked(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<bool> {
    let out = GitCmd::new(eng, root, "ls-files").env("GIT_LITERAL_PATHSPECS", "1").arg("-z").paths([path]).silent().run_ok().await?;
    Ok(!out.stdout.is_empty())
}

/// 新文件加入版本控制，与 IDEA 应用补丁后的行为一致。被忽略的文件加不进去，不算失败。
async fn stage_new(eng: &Arc<Engine>, root: &Path, paths: &[String]) -> Result<()> {
    // 有被忽略的路径时 git add 会报错，但其余的照样加入；真正的错误只有去掉它们才看得出来。
    let first = run_on_paths(eng, root, "add", &["--ignore-errors"], paths, true).await?;
    if first.iter().all(|o| o.ok()) {
        return Ok(());
    }
    let names: String = paths.iter().flat_map(|p| [p.as_str(), "\0"]).collect();
    let ignored = GitCmd::new(eng, root, "check-ignore").args(["-z", "--stdin"]).stdin(names).silent().run().await?;
    let ignored = split_z(&ignored.stdout);
    let rest: Vec<String> = paths.iter().filter(|p| !ignored.contains(p)).cloned().collect();
    run_on_paths_ok(eng, root, "add", &["--ignore-errors"], &rest).await
}

#[cfg(unix)]
fn is_executable(abs: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(abs).is_ok_and(|m| m.permissions().mode() & 0o100 != 0)
}
#[cfg(not(unix))]
fn is_executable(_: &Path) -> bool {
    false
}

/// 返回是否真的发生了变化。Windows 没有可执行位，改记在暂存区。
async fn set_executable(eng: &Arc<Engine>, root: &Path, path: &str, on: bool) -> Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = eng;
        let abs = join_repo_path(root, path)?;
        let old = std::fs::metadata(&abs)?.permissions().mode();
        let new = if on { old | ((old & 0o444) >> 2) } else { old & !0o111 };
        if new != old {
            std::fs::set_permissions(&abs, std::fs::Permissions::from_mode(new))?;
        }
        Ok(new != old)
    }
    #[cfg(not(unix))]
    {
        // 未跟踪的文件没有地方记录。
        if !is_tracked(eng, root, path).await? {
            return Ok(false);
        }
        let flag = if on { "--chmod=+x" } else { "--chmod=-x" };
        GitCmd::new(eng, root, "update-index").arg(flag).arg("--").arg(path).silent().run_ok().await?;
        Ok(true)
    }
}

/// 原子写入会用新文件替换旧文件，权限需要手动保留。
fn write_keep_mode(path: &Path, bytes: &[u8]) -> Result<()> {
    let perm = std::fs::metadata(path).map(|m| m.permissions());
    write_worktree(path, bytes)?;
    if let (true, Ok(p)) = (cfg!(unix), perm) {
        std::fs::set_permissions(path, p)?;
    }
    Ok(())
}

/// 二进制与符号链接补丁交给 `git apply`：它会先核对原内容，不匹配时什么都不改。
async fn apply_with_git(eng: &Arc<Engine>, p: &Parsed, file: &FileId, strip: usize) -> Result<Outcome> {
    let moved = matches!(p.file.status, FileStatus::Renamed | FileStatus::Copied);
    if !moved && p.new_blob.is_some() {
        let current = blob_id(eng, file).await?;
        if current.zip(p.new_blob.as_ref()).is_some_and(|(c, n)| c.starts_with(n.as_str())) {
            return Ok(Outcome::Already);
        }
    }
    let to = if moved { destination(p, &file.path, strip)? } else { file.path.clone() };
    safe_path(&file.root, &to)?;
    // `raw` 总是正向的，反向时两侧路径对调并交给 `-R`。
    let (a, b) = if p.reversed { (&to, &file.path) } else { (&file.path, &to) };
    let out = GitCmd::new(eng, &file.root, "apply").args(["--whitespace=nowarn", "-p1"]).arg_if(p.reversed, "-R").arg("-").stdin(retarget(&p.file.raw, a, b)).run().await?;
    if !out.ok() {
        return Err(RpcError::new("binaryMismatch", out.all_text()));
    }
    let index = if moved || p.file.status == FileStatus::Added { stage_new(eng, &file.root, &[to.clone()]).await.err() } else { None };
    Ok(Outcome::Applied(to, index))
}

/// `git apply` 拒绝新建已存在的文件，先移走，失败时放回。
async fn overwrite_with_git(eng: &Arc<Engine>, p: &Parsed, file: &FileId, abs: &Path) -> Result<Outcome> {
    let old = std::fs::read(abs)?;
    std::fs::remove_file(abs)?;
    let r = apply_with_git(eng, p, file, 0).await;
    if r.is_err() {
        write_worktree(abs, &old)?;
    }
    r
}

/// 把补丁头中的路径换成实际目标。
fn retarget(raw: &str, a: &str, b: &str) -> String {
    let (qa, qb) = (quote(&format!("a/{a}")), quote(&format!("b/{b}")));
    let mut out = String::with_capacity(raw.len() + 64);
    let mut header = true;
    for (i, l) in raw.lines().enumerate() {
        header &= !(l.starts_with("@@") || l == "GIT binary patch");
        let line = match () {
            _ if i == 0 => format!("diff --git {qa} {qb}"),
            _ if !header => l.to_string(),
            _ if l.starts_with("rename from ") => format!("rename from {}", quote(a)),
            _ if l.starts_with("rename to ") => format!("rename to {}", quote(b)),
            _ if l.starts_with("copy from ") => format!("copy from {}", quote(a)),
            _ if l.starts_with("copy to ") => format!("copy to {}", quote(b)),
            _ if l.starts_with("--- ") && !l.starts_with("--- /dev/null") => format!("--- {qa}\t"),
            _ if l.starts_with("+++ ") && !l.starts_with("+++ /dev/null") => format!("+++ {qb}\t"),
            _ => l.to_string(),
        };
        out.push_str(&line);
        out.push('\n');
    }
    out
}

/// 工作区文件经过滤器后的 blob id；读不到时返回 None。
async fn blob_id(eng: &Arc<Engine>, file: &FileId) -> Result<Option<String>> {
    let abs = join_repo_path(&file.root, &file.path)?;
    if abs.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
        let target = std::fs::read_link(&abs)?.to_string_lossy().into_owned();
        let out = GitCmd::new(eng, &file.root, "hash-object").args(["--no-filters", "--stdin"]).stdin(target).silent().run().await?;
        return Ok(out.ok().then(|| out.text().trim().to_string()));
    }
    let out = GitCmd::new(eng, &file.root, "hash-object").arg("--").arg(&file.path).silent().run().await?;
    Ok(out.ok().then(|| out.text().trim().to_string()))
}

/// 目标必须在仓库内、不在 `.git` 里，且不经过符号链接目录。补丁来自外部，路径不可信。
fn safe_path(root: &Path, rel: &str) -> Result<PathBuf> {
    let abs = join_repo_path(root, rel)?;
    let bad = || RpcError::new("unsafePath", rel);
    let names = parts(rel);
    if names.is_empty() || rel.contains('\0') || names.iter().any(|n| is_dotgit(n)) {
        return Err(bad());
    }
    let mut dir = root.to_path_buf();
    for n in &names[..names.len() - 1] {
        dir.push(n);
        if dir.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(bad());
        }
    }
    Ok(abs)
}

struct LocalText {
    raw: Vec<u8>,
    dec: DecodedText,
}

/// 补丁应用到 [`LocalText`] 的结果。
struct Patched {
    text: Option<String>,
    status: Status,
    /// 连同换行符一起对得上时的结果，保留各行原有的 `\r`。
    exact: Option<String>,
    /// 补丁要改换行符，而本地的换行符与补丁两侧都对不上。
    other_eol: bool,
}

fn read_text(abs: &Path, p: &Parsed) -> Option<LocalText> {
    LocalText::new(std::fs::read(abs).ok()?, p)
}

impl LocalText {
    fn new(raw: Vec<u8>, p: &Parsed) -> Option<Self> {
        if is_binary(&raw) {
            return None;
        }
        let mut dec = decode_text(&raw);
        let charset = p.charset.as_deref().and_then(|c| encoding_rs::Encoding::for_label(c.as_bytes())).filter(|e| e.output_encoding() == *e);
        if let Some(c) = charset.filter(|c| c.name() != dec.encoding && !dec.bom) {
            if raw.is_ascii() {
                // 只有 ASCII 时看不出编码，新增的内容按补丁记录的编码写入。
                dec.encoding = c.name().to_string();
            } else {
                // 补丁与文件各自猜出的编码可能不同；按补丁的编码对得上才采用，以免冲突时给出乱码。
                let alt = decode_as(&raw, c.name());
                if matches!(apply::apply(&alt.text, &p.file.hunks).1, Status::Success | Status::AlreadyApplied) {
                    dec = alt;
                }
            }
        }
        Some(Self { raw, dec })
    }

    fn apply(&self, p: &Parsed) -> Patched {
        let bom = self.new_bom(p) != self.dec.bom;
        let settle = |s: Status| if s == Status::AlreadyApplied && bom { Status::Success } else { s };
        if let Some(h) = &p.exact {
            let (t, status) = apply::apply(&super::decode_raw(&self.raw, &self.dec.encoding), h);
            if matches!(status, Status::Success | Status::AlreadyApplied) {
                let text = t.as_ref().map(|t| t.replace("\r\n", "\n").replace('\r', "\n"));
                return Patched { text, status: settle(status), exact: t, other_eol: false };
            }
        }
        let (text, status) = apply::apply(&self.dec.text, &p.file.hunks);
        Patched { text, status: settle(status), exact: None, other_eol: status == Status::AlreadyApplied && p.eol_changed() }
    }

    /// 应用后是否带 BOM：补丁增减了 BOM 时按补丁，否则保持原样。
    fn new_bom(&self, p: &Parsed) -> bool {
        match (p.old_bom, p.new_bom) {
            (Some(a), Some(b)) if a != b => b,
            _ => self.dec.bom,
        }
    }

    /// 手动合并的结果以解码后的文本写回；有字节无法还原时会改坏没碰过的行，只能放弃。
    fn check_mergeable(&self, path: &str) -> Result<()> {
        if self.dec.lossy { Err(fail("encoding", path)) } else { Ok(()) }
    }

    /// 按原文件的编码、换行写回。编码表示不了新内容或原内容无法还原时返回 None。
    fn encode(&self, p: &Parsed, r: &Patched) -> Option<Vec<u8>> {
        let (d, text) = (&self.dec, r.text.as_ref()?);
        // 清空的文件不剩 BOM，除非补丁写明只留 BOM。
        let bom = self.new_bom(p) && (!text.is_empty() || p.new_bom == Some(true));
        let enc = encoding_rs::Encoding::for_label(d.encoding.as_bytes())?;
        if enc.encode(text).2 {
            return None;
        }
        let write = |t: &str, bom: bool, eol: &str| encode_text(t, &d.encoding, bom, eol);
        if r.exact.is_none() && d.eol != "mixed" {
            return (write(&d.text, d.bom, &d.eol) == self.raw).then(|| write(text, bom, &d.eol));
        }
        let original = super::decode_raw(&self.raw, &d.encoding);
        let result = r.exact.clone().unwrap_or_else(|| keep_line_endings(&original, &d.text, text));
        (write(&original, d.bom, "lf") == self.raw).then(|| write(&result, bom, "lf"))
    }
}

/// 混合换行的文件只改动补丁涉及的行：其余行保留原换行，新行沿用相邻行的。
fn keep_line_endings(original: &str, old: &str, new: &str) -> String {
    let mut ends: Vec<&str> = vec![];
    let mut rest = original;
    while let Some(i) = rest.find(['\r', '\n']) {
        let n = if rest[i..].starts_with("\r\n") { 2 } else { 1 };
        ends.push(&rest[i..i + n]);
        rest = &rest[i + n..];
    }
    let lines: Vec<&str> = new.split('\n').collect();
    let mut out = String::with_capacity(new.len() + ends.len());
    let mut last = ends.first().copied().unwrap_or("\n");
    let mut push = |j: usize, end: Option<&'_ str>| {
        out.push_str(lines[j]);
        if j + 1 < lines.len() {
            last = ends.iter().copied().find(|e| Some(*e) == end).unwrap_or(last);
            out.push_str(last);
        }
    };
    let end = |i: usize| ends.get(i).copied();
    let (mut i, mut j) = (0, 0);
    for ((a0, a1), (b0, b1)) in diff::line_hunks(old, new) {
        while j < b0 {
            push(j, end(i));
            (i, j) = (i + 1, j + 1);
        }
        for (k, j) in (b0..b1).enumerate() {
            push(j, if a0 + k < a1 { end(a0 + k) } else { None });
        }
        (i, j) = (a1, b1);
    }
    while j < lines.len() {
        push(j, end(i));
        (i, j) = (i + 1, j + 1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_line_endings_are_kept() {
        assert_eq!(keep_line_endings("a\r\nb\nc\r\nd", "a\nb\nc\nd", "a\nX\nY\nc\nd"), "a\r\nX\nY\nc\r\nd");
        assert_eq!(keep_line_endings("a\r\nb\n", "a\nb\n", "a\nb\nc\n"), "a\r\nb\nc\n");
    }

    #[test]
    fn unsafe_targets_are_rejected() {
        let r = Path::new("/r");
        for p in ["../x", ".git/hooks/pre-commit", "a/.GIT/config", ".git./config", "a/../../b", "", ".g\u{200c}it/hooks/pre-commit", "\u{feff}.git/config"] {
            assert!(safe_path(r, p).is_err(), "{p}");
        }
        assert!(safe_path(r, "a/.gitignore").is_ok());
    }

    #[test]
    fn rename_destination() {
        let p = |a: &str, b: &str| parse_all(&format!("diff --git a/{a} b/{b}\nsimilarity index 100%\nrename from {a}\nrename to {b}\n")).unwrap().remove(0);
        assert_eq!(destination(&p("x/a.txt", "x/b.txt"), "sub/x/a.txt", 0).unwrap(), "sub/x/b.txt");
        assert_eq!(destination(&p("x/a.txt", "y/b.txt"), "sub/x/a.txt", 0).unwrap(), "sub/y/b.txt");
        assert_eq!(destination(&p("p/x/a.txt", "p/y/z/b.txt"), "x/a.txt", 1).unwrap(), "y/z/b.txt");
        assert_eq!(destination(&p("repo/x/a.txt", "repo/y/b.txt"), "x/a.txt", 0).unwrap(), "y/b.txt");
    }
}
