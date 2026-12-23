//! 应用补丁前的快照：部分失败或放弃合并时据此整体回滚。只保留每个项目最近一次。
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::base::split_z;
use crate::modules::changes::status::run_on_paths;
use crate::types::{FileId, RepoChangeKind};
use crate::util::{join_repo_path, random_id, sha1_hex};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 超过此大小不做快照，避免占用过多内存；此时界面不提供回滚。
const LIMIT: u64 = 256 << 20;

enum Content {
    Missing,
    File(Vec<u8>, std::fs::Permissions),
    Link(PathBuf),
}

/// 内容的指纹，用来判断应用之后文件是否又被改过。
#[derive(Debug, Clone, PartialEq)]
enum Mark {
    Missing,
    File { hash: String, exec: bool },
    Link(PathBuf),
}

struct FileSnapshot {
    path: String,
    /// 快照里还有仅大小写不同的另一路径。
    twin: bool,
    before: Content,
    /// 本次没有写入时与 `before` 相同，撤回时不动它。
    after: Mark,
    written: bool,
    /// `git ls-files -s -z` 中该路径的各行；不在暂存区时为空。
    index_before: Vec<String>,
    index_after: Vec<String>,
}

struct RootSnapshot {
    root: PathBuf,
    files: Vec<FileSnapshot>,
    /// 当时不存在的目录，由深到浅；回滚后若为空则删除。
    new_dirs: Vec<PathBuf>,
}

pub struct Snapshot {
    id: String,
    roots: Vec<RootSnapshot>,
}

/// 应用之后在合并界面写入的文件，`hash` 为写入内容的 sha1。
#[derive(serde::Deserialize)]
pub struct Written {
    #[serde(flatten)]
    pub file: FileId,
    pub hash: String,
}

#[derive(Default)]
struct Last(Mutex<Option<Snapshot>>);

fn read(abs: &Path) -> Result<Content> {
    let m = match abs.symlink_metadata() {
        Ok(m) if m.is_dir() => return Ok(Content::Missing),
        Ok(m) => m,
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return Ok(Content::Missing),
        Err(e) => return Err(e.into()),
    };
    Ok(if m.file_type().is_symlink() { Content::Link(std::fs::read_link(abs)?) } else { Content::File(std::fs::read(abs)?, m.permissions()) })
}

/// 目录里列出的名字与 `rel` 逐字相同。不区分大小写的文件系统上，两种写法都能打开同一个文件。
fn is_listed(root: &Path, rel: &str) -> bool {
    let mut dir = root.to_path_buf();
    rel.split('/').all(|part| {
        let found = std::fs::read_dir(&dir).into_iter().flatten().flatten().any(|e| e.file_name().to_string_lossy() == part);
        dir.push(part);
        found
    })
}

fn read_at(root: &Path, path: &str, twin: bool) -> Result<Content> {
    if twin && !is_listed(root, path) {
        return Ok(Content::Missing);
    }
    read(&join_repo_path(root, path)?)
}

impl Content {
    fn mark(&self) -> Mark {
        match self {
            Content::Missing => Mark::Missing,
            Content::File(b, p) => Mark::File { hash: sha1_hex(b), exec: is_exec(p) },
            Content::Link(t) => Mark::Link(t.clone()),
        }
    }
}

#[cfg(unix)]
fn is_exec(p: &std::fs::Permissions) -> bool {
    std::os::unix::fs::PermissionsExt::mode(p) & 0o100 != 0
}
#[cfg(not(unix))]
fn is_exec(_: &std::fs::Permissions) -> bool {
    false
}

/// 各路径在暂存区中的条目。
async fn index_of(eng: &Arc<Engine>, root: &Path, paths: &[String]) -> Result<HashMap<String, Vec<String>>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for o in run_on_paths(eng, root, "ls-files", &["-s", "-z"], paths, true).await? {
        if !o.ok() {
            return Err(o.to_error("ls-files"));
        }
        for l in split_z(&o.stdout) {
            if let Some((_, p)) = l.split_once('\t') {
                out.entry(p.to_string()).or_default().push(l.clone());
            }
        }
    }
    Ok(out)
}

/// 调用者须持有相关仓库的写锁。文件过大时返回 None。
pub async fn take(eng: &Arc<Engine>, files: &[FileId]) -> Result<Option<Snapshot>> {
    let mut by: BTreeMap<&Path, BTreeSet<String>> = BTreeMap::new();
    let mut size = 0;
    for f in files {
        if let Ok(abs) = join_repo_path(&f.root, &f.path) {
            size += abs.symlink_metadata().map_or(0, |m| m.len());
            by.entry(&f.root).or_default().insert(f.path.clone());
        }
    }
    if size > LIMIT {
        return Ok(None);
    }
    let mut roots = vec![];
    for (root, paths) in by {
        let paths: Vec<String> = paths.into_iter().collect();
        let mut new_dirs = BTreeSet::new();
        let mut files = vec![];
        let mut lower: HashMap<String, usize> = HashMap::new();
        for p in &paths {
            *lower.entry(p.to_lowercase()).or_default() += 1;
        }
        for p in &paths {
            let abs = join_repo_path(root, p)?;
            for d in abs.ancestors().skip(1).take_while(|d| *d != root && d.symlink_metadata().is_err()) {
                new_dirs.insert(d.to_path_buf());
            }
            let twin = lower[&p.to_lowercase()] > 1;
            let before = read_at(root, p, twin)?;
            files.push(FileSnapshot { path: p.clone(), twin, after: before.mark(), before, written: false, index_before: vec![], index_after: vec![] });
        }
        let mut index = index_of(eng, root, &paths).await?;
        for f in &mut files {
            f.index_before = index.remove(&f.path).unwrap_or_default();
            f.index_after = f.index_before.clone();
        }
        roots.push(RootSnapshot { root: root.to_path_buf(), files, new_dirs: new_dirs.into_iter().rev().collect() });
    }
    Ok(Some(Snapshot { id: random_id(), roots }))
}

impl Snapshot {
    /// 即将写入这些文件：重新读取尚未写过的，否则快照之后、写入之前的外部编辑会在撤回时丢失。
    pub fn refresh<'a>(&mut self, root: &Path, paths: impl IntoIterator<Item = &'a str>) {
        let Some(r) = self.roots.iter_mut().find(|r| r.root == root) else { return };
        for path in paths {
            let Ok(i) = r.files.binary_search_by(|f| f.path.as_str().cmp(path)) else { continue };
            let f = &mut r.files[i];
            if let (false, Ok(c)) = (f.written, read_at(&r.root, path, f.twin)) {
                (f.after, f.before) = (c.mark(), c);
            }
        }
    }

    /// 记下刚写入的文件现在的样子，应在写入后立即调用。
    /// 只有记过的文件才会被撤回：其余路径上的变化来自外部，不能当成本次写入的内容。
    pub fn note<'a>(&mut self, root: &Path, paths: impl IntoIterator<Item = &'a str>) {
        let Some(r) = self.roots.iter_mut().find(|r| r.root == root) else { return };
        for path in paths {
            // `take` 按路径顺序记录。
            let Ok(i) = r.files.binary_search_by(|f| f.path.as_str().cmp(path)) else { continue };
            let f = &mut r.files[i];
            f.written = true;
            if let Ok(c) = read_at(&r.root, path, f.twin) {
                f.after = c.mark();
            }
        }
    }

    /// 记下写入过的文件在暂存区中的状态。须在放开写锁之前调用。
    async fn seal(&mut self, eng: &Arc<Engine>) -> Result<()> {
        for r in &mut self.roots {
            let paths: Vec<String> = r.files.iter().filter(|f| f.written).map(|f| f.path.clone()).collect();
            let mut index = index_of(eng, &r.root, &paths).await?;
            for f in r.files.iter_mut().filter(|f| f.written) {
                f.index_after = index.remove(&f.path).unwrap_or_default();
            }
        }
        Ok(())
    }

    /// 应用中途放弃时原地撤回；调用者仍持有写锁。没能全部撤回时返回快照，供之后重试。
    pub async fn undo(mut self, eng: &Arc<Engine>) -> std::result::Result<(), Snapshot> {
        if self.seal(eng).await.is_err() {
            return Err(self);
        }
        let mut left = vec![];
        for r in std::mem::take(&mut self.roots) {
            left.extend(r.restore(eng, &[]).await.left.map(|l| l.0));
        }
        self.roots = left;
        if self.roots.is_empty() { Ok(()) } else { Err(self) }
    }
}

/// 保留快照供撤回，返回其 id。写入过的文件须已用 [`Snapshot::note`] 记下，并在放开写锁之前调用。
pub async fn keep_written(eng: &Arc<Engine>, project: &Project, mut s: Snapshot) -> Result<String> {
    s.seal(eng).await?;
    let id = s.id.clone();
    *project.state.get::<Last>().0.lock() = Some(s);
    Ok(id)
}

/// 撤回应用时的改动，返回因之后又被改过而保持不动的文件。
/// 有文件没能恢复时报错，快照保留其余未恢复的部分，可用同一 id 重试。
pub async fn rollback(eng: &Arc<Engine>, project: &Project, id: &str, written: &[Written]) -> Result<Vec<FileId>> {
    let last = project.state.get::<Last>();
    let mut s = {
        let mut l = last.0.lock();
        match &*l {
            Some(s) if s.id == id => l.take().unwrap(),
            _ => return Err(RpcError::not_found("The snapshot is no longer available")),
        }
    };
    let (mut skipped, mut left, mut failure) = (vec![], vec![], None);
    let mut roots = std::mem::take(&mut s.roots).into_iter();
    while let Some(r) = roots.next() {
        let _lock = match eng.write_lock(&r.root).await {
            Ok(l) => l,
            Err(e) => {
                failure.get_or_insert(e);
                left.push(r);
                left.extend(roots);
                break;
            }
        };
        let (root, paths) = (r.root.clone(), r.paths());
        let done = r.restore(eng, written).await;
        skipped.extend(done.skipped.into_iter().map(|path| FileId { root: root.clone(), path }));
        if let Some((r, e)) = done.left {
            failure.get_or_insert(e);
            left.push(r);
        }
        eng.notify_repo_changed(&root, &[RepoChangeKind::Worktree, RepoChangeKind::Index], Some(paths));
    }
    let Some(e) = failure else { return Ok(skipped) };
    let files: Vec<FileId> = left.iter().flat_map(|r| r.files.iter().map(|f| FileId { root: r.root.clone(), path: f.path.clone() })).collect();
    s.roots = left;
    // 期间又应用了别的补丁时，以新的快照为准。
    last.0.lock().get_or_insert(s);
    Err(e.with(json!({"files": files, "skipped": skipped})))
}

struct Restored {
    skipped: Vec<String>,
    left: Option<(RootSnapshot, RpcError)>,
}

impl RootSnapshot {
    fn paths(&self) -> Vec<String> {
        self.files.iter().map(|f| f.path.clone()).collect()
    }

    async fn restore(mut self, eng: &Arc<Engine>, written: &[Written]) -> Restored {
        let (mut skipped, mut failed, mut index, mut failure) = (vec![], vec![], vec![], None);
        self.rename_back(written);
        let mut files = std::mem::take(&mut self.files);
        // 先删后写：文件变成目录之后，要等目录里新增的文件都删掉才有位置写回。
        files.sort_by_key(|f| !matches!(f.before, Content::Missing));
        for mut f in files {
            match self.restore_file(&f, written) {
                Ok(true) => index.push(f),
                Ok(false) => skipped.push(f.path),
                // 一个文件失败不影响其余文件的恢复。
                Err(e) => {
                    failure.get_or_insert(e);
                    // 失败时可能已经动过它，重试以现在的状态为准。
                    if let Ok(now) = read_at(&self.root, &f.path, f.twin) {
                        f.after = now.mark();
                    }
                    failed.push(f);
                }
            }
        }
        for d in &self.new_dirs {
            let _ = std::fs::remove_dir(d);
        }
        match restore_index(eng, &self.root, &index).await {
            Ok(s) => skipped.extend(s),
            Err(e) => {
                failure.get_or_insert(e);
                failed.extend(index);
            }
        }
        self.files = failed;
        Restored { skipped, left: failure.map(|e| (self, e)) }
    }

    /// 仅大小写改名、之后又没有编辑过的文件，先把名字改回来，内容随后照常恢复。
    fn rename_back(&mut self, written: &[Written]) {
        for i in 0..self.files.len() {
            let new = &self.files[i];
            if !new.twin || !matches!(new.before, Content::Missing) || !new.written {
                continue;
            }
            let lower = new.path.to_lowercase();
            let Some(old) = self.files.iter().position(|o| o.path.to_lowercase() == lower && !matches!(o.before, Content::Missing)) else { continue };
            let Ok(now) = read_at(&self.root, &new.path, true).map(|c| c.mark()) else { continue };
            let (Ok(from), Ok(to)) = (join_repo_path(&self.root, &new.path), join_repo_path(&self.root, &self.files[old].path)) else { continue };
            // 旧名也能打开才是同一个文件；区分大小写的文件系统上按普通的删除与写回处理。
            let same = to.symlink_metadata().is_ok() && !is_listed(&self.root, &self.files[old].path);
            if same && now != Mark::Missing && self.is_ours(new, &now, written) && std::fs::rename(&from, &to).is_ok() && is_listed(&self.root, &self.files[old].path) {
                self.files[old].after = now;
            }
        }
    }

    fn is_ours(&self, f: &FileSnapshot, now: &Mark, written: &[Written]) -> bool {
        let merged = self.merged(f, written);
        *now == f.after || matches!((now, merged), (Mark::File { hash, .. }, Some(h)) if hash == h)
    }

    /// 应用之后在合并界面写入该文件的内容。
    fn merged<'a>(&self, f: &FileSnapshot, written: &'a [Written]) -> Option<&'a String> {
        written.iter().find(|w| w.file.root == self.root && w.file.path == f.path).map(|w| &w.hash)
    }

    /// 返回 false 表示应用之后又被改过，保持不动。
    fn restore_file(&self, f: &FileSnapshot, written: &[Written]) -> Result<bool> {
        let now = read_at(&self.root, &f.path, f.twin)?.mark();
        let before = f.before.mark();
        // 与应用前相同，或应用没有动过它（之后的编辑与本次无关）。
        if now == before || (f.after == before && self.merged(f, written).is_none()) {
            return Ok(true);
        }
        Ok(self.is_ours(f, &now, written) && restore(&self.root, f)?)
    }
}

/// 删掉只含空目录的目录；里面有文件时留下。
fn remove_empty_dirs(dir: &Path) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            remove_empty_dirs(&e.path());
        }
    }
    let _ = std::fs::remove_dir(dir);
}

/// 返回 false 表示该位置被用户的其他内容占着，没有恢复。
fn restore(root: &Path, f: &FileSnapshot) -> Result<bool> {
    let abs = join_repo_path(root, &f.path)?;
    if !matches!(f.before, Content::Missing) {
        if abs.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            remove_empty_dirs(&abs);
        }
        let now = abs.symlink_metadata();
        let below_file = abs.ancestors().skip(1).take_while(|d| *d != root).any(|d| d.symlink_metadata().is_ok_and(|m| !m.is_dir()));
        if below_file || now.as_ref().is_ok_and(|m| m.is_dir()) || (now.is_ok() && f.twin && !is_listed(root, &f.path)) {
            return Ok(false);
        }
    }
    let exists = abs.symlink_metadata().is_ok_and(|m| !m.is_dir());
    match &f.before {
        Content::Missing => {
            if exists {
                std::fs::remove_file(&abs)?;
            }
        }
        Content::File(b, perm) => {
            if exists && abs.symlink_metadata()?.file_type().is_symlink() {
                std::fs::remove_file(&abs)?;
            }
            crate::modules::content::write_worktree(&abs, b)?;
            std::fs::set_permissions(&abs, perm.clone())?;
        }
        Content::Link(target) => {
            if std::fs::read_link(&abs).is_ok_and(|t| t == *target) {
                return Ok(true);
            }
            if exists {
                std::fs::remove_file(&abs)?;
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &abs)?;
            #[cfg(windows)]
            std::os::windows::fs::symlink_file(target, &abs)?;
        }
    }
    Ok(true)
}

/// 返回应用之后又被用户改过暂存状态、因此保持不动的文件。
async fn restore_index(eng: &Arc<Engine>, root: &Path, files: &[FileSnapshot]) -> Result<Vec<String>> {
    let paths: Vec<String> = files.iter().map(|f| f.path.clone()).collect();
    let now = index_of(eng, root, &paths).await?;
    let (mut names, mut info, mut skipped) = (String::new(), String::new(), vec![]);
    for f in files {
        let now = now.get(&f.path).map(Vec::as_slice).unwrap_or_default();
        if now == f.index_before || f.index_after == f.index_before {
            continue;
        }
        if now != f.index_after {
            skipped.push(f.path.clone());
            continue;
        }
        names.extend([f.path.as_str(), "\0"]);
        info.extend(f.index_before.iter().flat_map(|l| [l.as_str(), "\0"]));
    }
    if !names.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["--force-remove", "-z", "--stdin"]).stdin(names).silent().run_ok().await?;
    }
    if !info.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["-z", "--index-info"]).stdin(info).silent().run_ok().await?;
    }
    Ok(skipped)
}
