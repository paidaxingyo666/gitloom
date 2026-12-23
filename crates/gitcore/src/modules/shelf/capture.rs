//! 把工作区改动读成搁置条目。
use super::store::{Entry, IndexState, ListRef, Side, Writer};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::{store::tracked_blocks, tracker};
use crate::modules::content::{self, TextPair};
use crate::selection;
use crate::task;
use crate::types::{FileStatus, LineSelection};
use crate::util;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const LINK: &str = "120000";
const STATS_LIMIT: usize = 1 << 20;

/// 对多个文件并发执行，保持顺序；任务上下文（取消、进度）随之传递。
pub async fn parallel<T, R, F, Fut>(items: Vec<T>, f: F) -> Vec<Result<R>>
where
    T: Send + 'static,
    R: Send + 'static,
    F: Fn(T) -> Fut,
    Fut: Future<Output = Result<R>> + Send + 'static,
{
    const WIDTH: usize = 8;
    let mut out: Vec<Option<Result<R>>> = (0..items.len()).map(|_| None).collect();
    let mut set = tokio::task::JoinSet::new();
    let mut it = items.into_iter().enumerate();
    loop {
        while set.len() < WIDTH {
            let Some((i, x)) = it.next() else { break };
            let fut = f(x);
            let ctx = task::current();
            set.spawn(async move { (i, task::scope(ctx, fut).await) });
        }
        match set.join_next().await {
            Some(Ok((i, r))) => out[i] = Some(r),
            Some(Err(_)) => {}
            None => break,
        }
    }
    out.into_iter().map(|r| r.unwrap_or_else(|| Err(RpcError::internal("Worker failed")))).collect()
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Status {
    pub path: String,
    pub orig: Option<String>,
    /// 暂存区、工作区两列状态。
    pub x: char,
    pub y: char,
    pub submodule: bool,
    pub unmerged: bool,
    pub untracked: bool,
    pub head: (String, String),
    pub index: (String, String),
    pub work_mode: String,
}

/// `git status --porcelain=v2`：同时给出 HEAD / 暂存区 / 工作区的模式与 blob，且遵守 core.filemode。
pub async fn status(eng: &Arc<Engine>, root: &Path, renames: bool, untracked: bool) -> Result<Vec<Status>> {
    let o = GitCmd::new(eng, root, "status")
        .args(["--porcelain=v2", "-z", "--ignore-submodules=dirty"])
        .arg(if untracked { "--untracked-files=all" } else { "--untracked-files=no" })
        .arg(if renames { "--find-renames" } else { "--no-renames" })
        .silent()
        .run_ok()
        .await?;
    Ok(parse_status(&o.stdout))
}

fn parse_status(b: &[u8]) -> Vec<Status> {
    let mut out = vec![];
    let toks = crate::base::split_z(b);
    let mut it = toks.iter();
    while let Some(t) = it.next() {
        let kind = t.as_bytes()[0];
        let n = match kind {
            b'1' => 9,
            b'2' => 10,
            b'u' => 11,
            b'?' => {
                out.push(Status { path: t[2..].to_string(), untracked: true, x: '?', y: '?', ..Default::default() });
                continue;
            }
            _ => continue,
        };
        let f: Vec<&str> = t.splitn(n, ' ').collect();
        if f.len() < n {
            continue;
        }
        let mut xy = f[1].chars();
        let s = |i: usize| f[i].to_string();
        let mut e = Status { path: s(n - 1), x: xy.next().unwrap_or('.'), y: xy.next().unwrap_or('.'), submodule: f[2].starts_with('S'), ..Default::default() };
        if kind == b'u' {
            e.unmerged = true;
        } else {
            e.head = (s(3), s(6));
            e.index = (s(4), s(7));
            e.work_mode = s(5);
            e.submodule |= [3, 4, 5].iter().any(|i| f[*i] == "160000");
        }
        if kind == b'2' {
            let orig = it.next().cloned();
            // 复制的来源文件仍在，按新增处理。
            if f[8].starts_with('R') {
                e.orig = orig;
            } else {
                e.head = Default::default();
            }
        }
        out.push(e);
    }
    out
}

/// 工作区文件的绝对路径。拒绝 .git 内部以及经由符号链接目录逃出仓库的路径（导入的补丁不可信）。
pub fn work_path(root: &Path, rel: &str) -> Result<PathBuf> {
    let bad = || RpcError::invalid(format!("Path is not inside the working tree: {rel}"));
    let parts: Vec<&str> = rel.split('/').collect();
    for p in &parts {
        if p.is_empty() || util::is_dotgit(p) {
            return Err(bad());
        }
    }
    let abs = util::join_repo_path(root, rel)?;
    let mut cur = root.to_path_buf();
    for p in &parts[..parts.len() - 1] {
        cur.push(p);
        if std::fs::symlink_metadata(&cur).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(bad());
        }
    }
    Ok(abs)
}

/// 挡住 `rel` 的东西：不是目录的上级路径，或位于 `rel` 处的目录。
fn obstacle(root: &Path, rel: &str) -> Result<Option<(String, std::fs::Metadata)>> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let mut cur = root.to_path_buf();
    let mut end = 0;
    for part in rel.split('/') {
        cur.push(part);
        end += part.len() + usize::from(end > 0);
        let m = match std::fs::symlink_metadata(&cur) {
            Ok(m) => m,
            Err(e) if matches!(e.kind(), NotFound | NotADirectory) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if m.is_dir() == (end == rel.len()) {
            return Ok(Some((rel[..end].to_string(), m)));
        }
    }
    Ok(None)
}

/// 目录与文件互换之后，把 `rel` 写回工作区会顺带删掉的文件：占着其上级目录位置的文件，或同名目录里的全部文件。
/// 其中有无法保存的内容（嵌套仓库、特殊文件）时报错。
pub fn occupants(root: &Path, rel: &str) -> Result<Vec<String>> {
    fn walk(root: &Path, dir: String, out: &mut Vec<String>) -> Result<()> {
        let blocked = |p: &str| RpcError::new("pathOccupied", format!("Cannot save the content of the directory: {p}")).with(json!({"root": root, "files": [p]}));
        for e in std::fs::read_dir(util::join_repo_path(root, &dir)?)? {
            let e = e?;
            let name = e.file_name().into_string().map_err(|_| blocked(&dir))?;
            let t = e.file_type()?;
            if util::is_dotgit(&name) || !(t.is_dir() || t.is_file() || t.is_symlink()) {
                return Err(blocked(&dir));
            }
            let p = format!("{dir}/{name}");
            if t.is_dir() {
                walk(root, p, out)?;
            } else {
                out.push(p);
            }
        }
        Ok(())
    }
    let mut out = vec![];
    match obstacle(root, rel)? {
        Some((p, m)) if m.is_dir() => walk(root, p, &mut out)?,
        Some((p, _)) => out.push(p),
        None => {}
    }
    Ok(out)
}

/// 同 [`read_work`]，但该位置被目录或上级文件占着时视为不存在。
pub fn read_present(root: &Path, rel: &str) -> Result<Option<WorkFile>> {
    if obstacle(root, rel)?.is_some() { Ok(None) } else { read_work(root, rel) }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorkFile {
    pub bytes: Vec<u8>,
    pub link: bool,
    pub exec: bool,
}

/// 读工作区文件；符号链接返回其目标。不存在返回 None。
pub fn read_work(root: &Path, rel: &str) -> Result<Option<WorkFile>> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let p = work_path(root, rel)?;
    let m = match std::fs::symlink_metadata(&p) {
        Ok(m) => m,
        Err(e) if matches!(e.kind(), NotFound | NotADirectory) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if m.file_type().is_symlink() {
        let t = std::fs::read_link(&p)?;
        return Ok(Some(WorkFile { bytes: link_bytes(&t), link: true, exec: false }));
    }
    if m.is_dir() {
        return Err(RpcError::new("isDirectory", format!("Is a directory: {rel}")));
    }
    Ok(Some(WorkFile { bytes: std::fs::read(&p)?, link: false, exec: is_exec(&m) }))
}

#[cfg(unix)]
fn link_bytes(t: &Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    t.as_os_str().as_bytes().to_vec()
}
#[cfg(not(unix))]
fn link_bytes(t: &Path) -> Vec<u8> {
    t.to_string_lossy().replace('\\', "/").into_bytes()
}
#[cfg(unix)]
fn is_exec(m: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    m.permissions().mode() & 0o100 != 0
}
#[cfg(not(unix))]
fn is_exec(_: &std::fs::Metadata) -> bool {
    false
}

/// git 是否信任文件系统的可执行位（Windows、exFAT 等为 false）。
pub async fn file_mode(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let o = GitCmd::new(eng, root, "config").args(["--type=bool", "core.filemode"]).silent().run().await?;
    Ok(o.text().trim() != "false")
}

/// blob 检出到工作区时的字节（经过换行、LFS 等转换），与回滚后的文件逐字节一致。
pub async fn smudged(eng: &Arc<Engine>, root: &Path, mode: &str, oid: &str, path: &str) -> Result<Vec<u8>> {
    if mode != LINK {
        let o = GitCmd::new(eng, root, "cat-file").args(["--filters", &format!("--path={path}"), oid]).silent().run().await?;
        if o.ok() {
            return Ok(o.stdout);
        }
    }
    raw_blob(eng, root, oid).await
}

pub async fn raw_blob(eng: &Arc<Engine>, root: &Path, oid: &str) -> Result<Vec<u8>> {
    Ok(GitCmd::new(eng, root, "cat-file").args(["blob", oid]).silent().run_ok().await?.stdout)
}

/// 待保存的一处改动。
pub struct Spec {
    pub root: PathBuf,
    pub path: String,
    pub old_path: Option<String>,
    /// base 的模式与 blob；新增为 None。
    pub head: Option<(String, String)>,
    pub status: Status,
    pub selection: Option<LineSelection>,
    pub changelist: Option<ListRef>,
    pub file_mode: bool,
    /// 恢复后仍保持未跟踪。
    pub untracked: bool,
}

/// 已写入搁置的改动，以及读取时工作区内容的指纹（回滚前据此确认没有新的编辑）。
pub struct Captured {
    pub entry: Entry,
    pub work_hash: Option<String>,
}

/// 读取一处改动并写入搁置；没有实际差异返回 None。
/// `with_index` 为假时只保存与工作区不同的暂存内容：回滚会清掉暂存区，不保存就再也找不回来。
pub async fn capture(eng: Arc<Engine>, w: Arc<Writer>, n: usize, s: Spec, with_index: bool) -> Result<Option<Captured>> {
    let work = read_present(&s.root, &s.path)?;
    let work_hash = work.as_ref().map(|f| util::sha1_hex(&f.bytes));
    let base = match &s.head {
        Some((m, oid)) => Some((m.clone(), smudged(&eng, &s.root, m, oid, s.old_path.as_deref().unwrap_or(&s.path)).await?)),
        None => None,
    };
    let patched = work.map(|f| {
        let known = |m: &str| m.starts_with("100") || m == LINK;
        let mode = if f.link {
            LINK.to_string()
        } else if known(&s.status.work_mode) {
            // core.symlinks=false 时链接以普通文件存在，git 仍报告 120000。
            s.status.work_mode.clone()
        } else {
            match (s.file_mode, f.exec, &base) {
                (false, _, Some((m, _))) => m.clone(),
                (true, true, _) => "100755".into(),
                _ => "100644".into(),
            }
        };
        (mode, f.bytes)
    });
    let binary = [&base, &patched].iter().any(|x| x.as_ref().is_some_and(|(_, b)| util::is_binary(b)));
    let patched = match (&s.selection, patched) {
        (Some(sel), Some((mode, bytes))) if !binary => {
            selection::check_fresh(sel, &bytes)?;
            let empty = vec![];
            let b = select_bytes(&eng, &s.root, &s.path, base.as_ref().map(|b| &b.1).unwrap_or(&empty), &bytes, sel, true)?;
            if base.is_none() && b.is_empty() {
                return Ok(None);
            }
            Some((mode, b))
        }
        (_, p) => p,
    };
    // 暂存内容与工作区不同，只恢复工作区就会丢掉它。
    let own = if s.status.x == 'D' { patched.is_some() } else { s.status.y != '.' };
    // 只搁置一部分行时暂存区不动；二进制文件与全部选中的新文件实为整体搁置，暂存区会一并回滚。
    let whole = s.selection.is_none() || binary || (base.is_none() && patched.as_ref().map(|p| util::sha1_hex(&p.1)) == work_hash);
    let index = match s.status.x {
        _ if !whole || !(with_index || (own && s.status.x != 'D')) => None,
        '.' | '?' => None,
        'D' => Some(("0".to_string(), None)),
        _ => Some((s.status.index.0.clone(), Some(raw_blob(&eng, &s.root, &s.status.index.1).await?))),
    };
    if base == patched && s.old_path.is_none() && (index.is_none() || !with_index) {
        return Ok(None);
    }
    let status = match (&base, &patched) {
        _ if s.old_path.is_some() => FileStatus::Renamed,
        (None, _) => FileStatus::Added,
        (_, None) => FileStatus::Deleted,
        (Some((a, _)), Some((b, _))) if (a == LINK) != (b == LINK) => FileStatus::TypeChanged,
        _ => FileStatus::Modified,
    };
    let (additions, deletions) = if binary { (None, None) } else { line_stats(base.as_ref().map(|b| &b.1[..]), patched.as_ref().map(|b| &b.1[..])) };
    let side = |x: Option<(String, Vec<u8>)>, ext: &str| -> Result<Option<Side>> {
        x.map(|(mode, b)| Ok(Side { mode, blob: w.write(&format!("{n}.{ext}"), &b)? })).transpose()
    };
    let entry = Entry {
        base: side(base, "base")?,
        patched: side(patched, "patched")?,
        index: match index {
            Some((mode, b)) => Some(IndexState { mode, blob: b.map(|b| w.write(&format!("{n}.index"), &b)).transpose()?, own }),
            None => None,
        },
        root: s.root,
        path: s.path,
        old_path: s.old_path,
        status,
        binary,
        additions,
        deletions,
        base_oid: s.head.map(|h| h.1),
        changelist: s.changelist,
        untracked: s.untracked,
        ..Default::default()
    };
    Ok(Some(Captured { entry, work_hash }))
}

pub fn line_stats(base: Option<&[u8]>, patched: Option<&[u8]>) -> (Option<u32>, Option<u32>) {
    let (a, b) = (base.unwrap_or_default(), patched.unwrap_or_default());
    if a.len().max(b.len()) > STATS_LIMIT {
        return (None, None);
    }
    let (a, b) = (util::decode_text(a).text, util::decode_text(b).text);
    if a.is_empty() || b.is_empty() {
        return (Some(b.lines().count() as u32), Some(a.lines().count() as u32));
    }
    let h = crate::modules::diff::line_hunks(&a, &b);
    let sum = |f: fn(&((usize, usize), (usize, usize))) -> usize| Some(h.iter().map(f).sum::<usize>() as u32);
    (sum(|x| x.1 .1 - x.1 .0), sum(|x| x.0 .1 - x.0 .0))
}

/// 只含选中的行：没有选中的行保持基准的原字节；`selected=false` 时只含未选中的行，保持工作区的原字节。
pub fn select_bytes(eng: &Engine, root: &Path, path: &str, base: &[u8], work: &[u8], sel: &LineSelection, selected: bool) -> Result<Vec<u8>> {
    // 相邻的行分属两个变更列表时，标准差异会把它们合成一块，行序就乱了。
    let known = |b: &str, w: &str| eng.projects_of_root(root).iter().find_map(|p| tracked_blocks(p, root, path, b, w));
    compose_bytes(base, work, sel, selected, known)
}

fn compose_bytes(base: &[u8], work: &[u8], sel: &LineSelection, selected: bool, known: impl Fn(&str, &str) -> Option<Vec<tracker::Block>>) -> Result<Vec<u8>> {
    let p = TextPair::new(base.to_vec(), work.to_vec()).ok_or_else(|| RpcError::new("notPartial", "The file can only be shelved as a whole"))?;
    let blocks = known(&p.base.text, &p.work.text).unwrap_or_else(|| tracker::whole(&p.base.text, &p.work.text, ""));
    let c = tracker::compose(selection::split_lines(&p.base.text).len(), &blocks, sel, selected);
    if selected { content::compose_onto_base(&p, &c.lines) } else { content::compose_bytes(&p, &c.lines) }
}

pub struct Changelist {
    pub id: String,
    pub name: String,
    pub active: bool,
    pub files: HashSet<(PathBuf, String)>,
}

/// 当前 changelist 归属，取自契约命令 `changes.get`；该模块不可用时视为没有 changelist。
pub async fn changelists(eng: &Arc<Engine>, project: &Project) -> Vec<Changelist> {
    let Ok(v) = Box::pin(crate::modules::changes::dispatch(eng, "changes.get", json!({"project": project.id}))).await else { return vec![] };
    let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
    v["changelists"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|l| Changelist {
            id: s(&l["id"]),
            name: s(&l["name"]),
            active: l["active"] == true,
            files: l["changes"].as_array().into_iter().flatten().map(|c| (PathBuf::from(s(&c["root"])), s(&c["path"]))).collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2() {
        let h = "a".repeat(40);
        let z = "0".repeat(40);
        let t = format!("1 MM N... 100644 100644 100755 {h} {h} a b.txt\02 R. N... 100644 100644 100644 {h} {h} R100 new x\0old x\01 .M S.M. 160000 160000 160000 {h} {h} sub\0? 中 文\0u UU N... 100644 100644 100644 100644 {h} {h} {h} c\01 A. N... 000000 100644 100644 {z} {h} n\0");
        let v = parse_status(t.as_bytes());
        assert_eq!((v[0].path.as_str(), v[0].x, v[0].y, v[0].work_mode.as_str()), ("a b.txt", 'M', 'M', "100755"));
        assert_eq!((v[1].path.as_str(), v[1].orig.as_deref()), ("new x", Some("old x")));
        assert!(v[2].submodule && v[3].untracked && v[4].unmerged);
        assert_eq!((v[3].path.as_str(), v[4].path.as_str(), v[5].x), ("中 文", "c", 'A'));
    }

    #[test]
    fn selection_keeps_mixed_eol() {
        let base = b"1\r\n2\n3\r\n4\n";
        let work = b"1\r\n2x\n3\r\n4y\r\n";
        let sel = LineSelection { base: vec![(1, 2)], work: vec![(1, 2)], work_hash: String::new() };
        assert_eq!(compose_bytes(base, work, &sel, true, |_, _| None).unwrap(), b"1\r\n2x\n3\r\n4\n");
        assert_eq!(compose_bytes(base, work, &sel, false, |_, _| None).unwrap(), b"1\r\n2\n3\r\n4y\r\n");
    }

    #[test]
    fn guards_paths() {
        let r = Path::new("/r");
        for p in [".git/hooks/x", "a/.GIT/x", "../x", "", "a//b", ".git ./x", ".g\u{200c}it/hooks/x"] {
            assert!(work_path(r, p).is_err(), "{p}");
        }
        assert!(work_path(r, "a/.gitignore").is_ok());
    }

    #[test]
    fn stats() {
        assert_eq!(line_stats(None, Some(b"a\nb\n")), (Some(2), Some(0)));
        assert_eq!(line_stats(Some(b"a\nb\n"), Some(b"a\nc\nd\n")), (Some(2), Some(1)));
    }
}
