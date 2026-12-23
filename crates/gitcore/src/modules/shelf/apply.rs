//! 取消搁置：先为每个文件算出结果（不写盘），再逐个写入工作区。
use super::capture::{self, parallel, read_work, work_path, WorkFile, LINK};
use super::patches;
use super::store::{Entry, Key, Meta, Store};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::status::run_on_paths;
use crate::modules::content::encode_like;
use crate::modules::patch::snapshot::Snapshot;
use crate::types::{FileStatus, RootError};
use crate::util;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub root: PathBuf,
    pub path: String,
    pub local: String,
    pub base: Option<String>,
    pub patched: String,
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub applied: Vec<Entry>,
    pub errors: Vec<RootError>,
    pub conflicts: Vec<Conflict>,
    /// 内容已写回，但暂存区没能还原，且其暂存内容与工作区不同。
    pub index_lost: Vec<Entry>,
}

impl Outcome {
    pub fn keys(&self) -> HashSet<Key> {
        self.applied.iter().map(|e| e.key()).collect()
    }
    pub fn error(&mut self, root: &Path, path: &str, e: &RpcError) {
        let same = self.errors.iter_mut().find(|x| x.root == root && x.message == e.message && x.reason.as_deref() == Some(&e.code));
        match same {
            Some(x) => x.files.get_or_insert_default().push(path.to_string()),
            None => self.errors.push(RootError { files: Some(vec![path.to_string()]), ..RootError::new(root, &e.message).reason(&e.code) }),
        }
    }
}

struct Write {
    link: bool,
    /// None 表示沿用原文件权限。
    exec: Option<bool>,
    bytes: Vec<u8>,
}

struct Plan {
    /// 写入 `entry.path`。
    write: Option<Write>,
    /// 删除的路径：被删除的文件或重命名的原路径。
    remove: Option<String>,
    /// 计算时各相关路径的内容，写入前复核，避免覆盖期间的新编辑。
    seen: Vec<(String, Option<WorkFile>)>,
}

enum Step {
    Do(Plan),
    Conflict(Conflict),
}

/// 应用搁置中的 `entries`。调用者须已持有相关仓库的写锁。
/// HEAD 上该文件没有变化时连同暂存区一起还原；`restore_index` 为假时只还原与工作区不同、别处找不到的暂存内容。
/// `undo`：供整体撤回的快照，随写入逐个更新。
pub async fn apply(eng: &Arc<Engine>, store: &Store, id: &str, entries: Vec<Entry>, restore_index: bool, mut undo: Option<&mut Snapshot>) -> Result<Outcome> {
    let mut out = Outcome::default();
    let tmp = Arc::new(TempDir::new(eng)?);
    let steps = parallel(entries.iter().cloned().enumerate().collect(), |(n, e): (usize, Entry)| {
        let (eng, store, id, tmp) = (eng.clone(), store.clone(), id.to_string(), tmp.clone());
        async move { plan(&eng, &store, &id, &e, &tmp.0.join(n.to_string())).await }
    })
    .await;
    if crate::task::current().cancel.is_cancelled() {
        return Err(RpcError::canceled());
    }
    // 写入之后旧路径已不存在，只能现在判断那里有没有别处找不到的暂存内容。
    let mut kept: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    for e in entries.iter().filter(|e| e.old_path.is_some()) {
        if !kept.contains_key(&e.root) {
            let own = |s: &capture::Status| s.unmerged || (!matches!(s.x, '.' | 'D' | '?') && s.y != '.');
            let all = capture::status(eng, &e.root, false, false).await?;
            kept.insert(e.root.clone(), all.into_iter().filter(own).map(|s| s.path).collect());
        }
    }
    // 先删后写：目录与文件互换时，旧的不让出位置新的就写不进去。
    let mut steps: Vec<_> = entries.into_iter().zip(steps).collect();
    steps.sort_by_key(|(_, s)| !matches!(s, Ok(Step::Do(p)) if p.write.is_none()));
    for (e, s) in steps {
        let paths = || std::iter::once(e.path.as_str()).chain(e.old_path.as_deref());
        let done = match s {
            Ok(Step::Do(p)) => {
                if let Some(u) = &mut undo {
                    u.refresh(&e.root, paths());
                }
                let mut wrote = false;
                let r = execute(&e, p, &mut wrote);
                // 出错时可能只写了一半，同样要能撤回。
                if let Some(u) = undo.as_mut().filter(|_| wrote) {
                    u.note(&e.root, paths());
                }
                r.map(|_| None)
            }
            Ok(Step::Conflict(c)) => Ok(Some(c)),
            Err(x) => Err(x),
        };
        match done {
            Ok(None) => out.applied.push(e),
            Ok(Some(c)) => out.conflicts.push(c),
            Err(x) => out.error(&e.root, &e.path, &x),
        }
    }
    let mut roots: BTreeMap<PathBuf, Vec<Entry>> = BTreeMap::new();
    for e in &out.applied {
        roots.entry(e.root.clone()).or_default().push(e.clone());
    }
    for (root, es) in roots {
        // 内容已经写回，暂存区更新失败不影响“已应用”的判定。
        match update_index(eng, store, id, &root, &es, restore_index, &kept.remove(&root).unwrap_or_default()).await {
            Ok(skipped) if skipped.is_empty() => {}
            Ok(skipped) => {
                let files = skipped.iter().map(|e| e.path.clone()).collect();
                out.errors.push(RootError { files: Some(files), ..RootError::new(&root, "The index has other changes").reason("index") });
                out.index_lost.extend(skipped.into_iter().filter(index_is_own));
            }
            Err(e) => {
                out.errors.push(RootError::new(&root, &e.message).reason("index"));
                out.index_lost.extend(es.into_iter().filter(index_is_own));
            }
        }
    }
    Ok(out)
}

async fn plan(eng: &Arc<Engine>, store: &Store, id: &str, e: &Entry, tmp: &Path) -> Result<Step> {
    if !e.root.is_dir() {
        return Err(RpcError::not_found(format!("Repository does not exist: {}", e.root.display())));
    }
    let mut seen = vec![];
    let new = match exists_exact(&e.root, &e.path, e.old_path.as_deref())?.then(|| read_work(&e.root, &e.path)) {
        // 同一份搁置可能正要删空这个目录；届时若仍在，写入前的复核会报错。
        Some(Err(x)) if x.code == "isDirectory" && e.base.is_none() => None,
        x => x.transpose()?.flatten(),
    };
    seen.push((e.path.clone(), new.clone()));
    let (local, remove) = match &e.old_path {
        None => (new, None),
        Some(old) => {
            let o = if exists_exact(&e.root, old, Some(&e.path))? { read_work(&e.root, old)? } else { None };
            seen.push((old.clone(), o.clone()));
            match (o, new) {
                (Some(_), Some(_)) => return Err(RpcError::new("targetExists", "Rename target already exists")),
                (Some(o), None) => (Some(o), Some(old.clone())),
                (None, n) => (n, None),
            }
        }
    };
    if e.patch_only() {
        return plan_patch(eng, e, local, remove, seen).await;
    }
    let read = |s: &Option<super::store::Side>| s.as_ref().map(|s| Ok::<_, RpcError>((s.mode.clone(), store.read(id, &s.blob)?))).transpose();
    let (base, patched) = (read(&e.base)?, read(&e.patched)?);
    let same = |l: &WorkFile, s: &(String, Vec<u8>)| l.link == (s.0 == LINK) && l.bytes == s.1;
    let mode_changed = matches!((&base, &patched), (Some(b), Some(p)) if b.0 != p.0);
    let done = |write, remove| Ok(Step::Do(Plan { write, remove, seen: seen.clone() }));
    let conflict = |l: &[u8], b: &[u8], p: &[u8]| {
        if [l, b, p].iter().any(|x| util::is_binary(x)) {
            return Err(RpcError::new("binaryConflict", "Binary file was changed"));
        }
        let [l, b, p] = [l, b, p].map(util::decode_text);
        if l.lossy || b.lossy || p.lossy {
            return Err(lossy());
        }
        Ok(Step::Conflict(Conflict { root: e.root.clone(), path: e.path.clone(), local: l.text, base: Some(b.text), patched: p.text }))
    };
    let base_bytes = base.as_ref().map(|b| &b.1[..]).unwrap_or_default();
    match (local, patched) {
        (None, None) => done(None, None),
        (Some(l), None) => {
            if base.as_ref().is_some_and(|b| same(&l, b)) {
                done(None, Some(e.path.clone()))
            } else {
                conflict(&l.bytes, base_bytes, &[])
            }
        }
        (None, Some(p)) => {
            if base.is_some() {
                return Err(RpcError::not_found("File to be changed does not exist"));
            }
            done(Some(to_write(p, true)), None)
        }
        (Some(l), Some(p)) => {
            if same(&l, &p) && !mode_changed && remove.is_none() {
                return done(None, None);
            }
            if same(&l, &p) || base.as_ref().is_some_and(|b| same(&l, b)) {
                return done(Some(to_write(p, mode_changed)), remove);
            }
            let Some(b) = base else { return conflict(&l.bytes, &[], &p.1) };
            if l.link || b.0 == LINK || p.0 == LINK {
                return Err(RpcError::new("typeConflict", "File type was changed"));
            }
            if [&l.bytes, &b.1, &p.1].iter().any(|x| util::is_binary(x)) {
                return Err(RpcError::new("binaryConflict", "Binary file was changed"));
            }
            match merge(eng, &e.root, tmp, &l.bytes, &b.1, &p.1).await? {
                Some(m) => done(Some(to_write((p.0, m), mode_changed)), remove),
                None => conflict(&l.bytes, &b.1, &p.1),
            }
        }
    }
}

fn to_write((mode, bytes): (String, Vec<u8>), set_mode: bool) -> Write {
    Write { link: mode == LINK, exec: set_mode.then(|| mode == "100755"), bytes }
}

/// 没有基准的导入补丁：按上下文直接应用到本地内容。
async fn plan_patch(eng: &Arc<Engine>, e: &Entry, local: Option<WorkFile>, remove: Option<String>, seen: Vec<(String, Option<WorkFile>)>) -> Result<Step> {
    let l = local.ok_or_else(|| RpcError::not_found("File to be changed does not exist"))?;
    let exec = e.patch_modes.as_ref().filter(|(old, new)| old != new).map(|(_, new)| new == "100755");
    let r = match &e.binary_patch {
        Some(raw) => patches::apply_binary(eng, &e.root, e, Some(&l.bytes), raw).await?.ok_or_else(|| RpcError::new("binaryConflict", "Binary patch does not apply"))?,
        None => match patches::apply_hunks(&l.bytes, e) {
            Some(b) => b,
            None if util::is_binary(&l.bytes) => return Err(RpcError::new("binaryConflict", "Binary file was changed")),
            None => {
                let local = util::decode_text(&l.bytes);
                if local.lossy {
                    return Err(lossy());
                }
                let local = local.text;
                let (base, patched) = patches::guess_sides(&local, e);
                return Ok(Step::Conflict(Conflict { root: e.root.clone(), path: e.path.clone(), local, base: Some(base), patched }));
            }
        },
    };
    Ok(Step::Do(Plan { write: Some(Write { link: l.link, exec, bytes: r }), remove, seen }))
}

/// 三方合并；有冲突返回 None。编码与换行一致时按原始字节合并，否则统一后合并再按本地格式写回。
async fn merge(eng: &Arc<Engine>, root: &Path, tmp: &Path, local: &[u8], base: &[u8], patched: &[u8]) -> Result<Option<Vec<u8>>> {
    let d = [local, base, patched].map(util::decode_text);
    let same = |f: fn(&util::DecodedText) -> (&str, bool)| d.iter().all(|t| f(t) == f(&d[0]));
    let format = same(|t| (&t.encoding, t.bom));
    if format && (d[0].eol == "mixed" || same(|t| (&t.eol, false))) && !d[0].encoding.starts_with("UTF-16") {
        return merge_file(eng, root, tmp, [local, base, patched]).await;
    }
    if d.iter().any(|t| t.lossy) {
        return Err(lossy());
    }
    let t = [d[0].text.as_bytes(), d[1].text.as_bytes(), d[2].text.as_bytes()];
    let Some(m) = merge_file(eng, root, tmp, t).await? else { return Ok(None) };
    let m = String::from_utf8(m).map_err(|e| RpcError::internal(e.to_string()))?;
    let eol = if d[0].eol == "none" { &d[2].eol } else { &d[0].eol };
    // 本地只剩 ASCII 时看不出原来的编码，以搁置内容的为准。
    let encoding = if local.is_ascii() && !d[2].encoding.starts_with("UTF-16") { &d[2].encoding } else { &d[0].encoding };
    match encode_like(&m, encoding, d[0].bom, eol, Some(local)) {
        Ok(b) => Ok(Some(b)),
        // 本地编码表示不了搁置中的字符时不能静默替换成问号。
        Err(e) if e.code == "unencodable" => Ok(None),
        Err(e) => Err(e),
    }
}

/// 解码后合并的内容写回会改坏无法还原的字节，自动与手动合并都不行。
fn lossy() -> RpcError {
    RpcError::new("encoding", "File contains bytes that cannot be represented as text")
}

async fn merge_file(eng: &Arc<Engine>, root: &Path, tmp: &Path, sides: [&[u8]; 3]) -> Result<Option<Vec<u8>>> {
    std::fs::create_dir_all(tmp)?;
    let mut paths = vec![];
    for (n, b) in ["local", "base", "patched"].iter().zip(sides) {
        let p = tmp.join(n);
        std::fs::write(&p, b)?;
        paths.push(p);
    }
    let o = GitCmd::new(eng, root, "merge-file").args(["-p", "-q", "--"]).args(paths).silent().run().await?;
    match o.code {
        0 => Ok(Some(o.stdout)),
        1..=127 => Ok(None),
        _ => Err(o.to_error("merge-file")),
    }
}

/// `wrote` 在通过复核、开始改动工作区时置为真，出错返回时也有效。
fn execute(e: &Entry, p: Plan, wrote: &mut bool) -> Result<()> {
    for (path, was) in &p.seen {
        let now = if exists_exact(&e.root, path, other(e, path))? { read_work(&e.root, path)? } else { None };
        if now != *was {
            return Err(RpcError::new("fileChanged", "File was changed during the operation"));
        }
    }
    let abs = work_path(&e.root, &e.path)?;
    *wrote = true;
    let Some(w) = p.write else {
        if let Some(r) = p.remove {
            remove_file(&e.root, &r)?;
        }
        return Ok(());
    };
    match &p.remove {
        // 只改大小写：在大小写不敏感的文件系统上新旧是同一个文件，不能先写后删。
        Some(old) if old.eq_ignore_ascii_case(&e.path) || old.to_lowercase() == e.path.to_lowercase() => {
            if let Some(d) = abs.parent() {
                std::fs::create_dir_all(d)?;
            }
            std::fs::rename(work_path(&e.root, old)?, &abs)?;
            write_file(&abs, &w)
        }
        Some(old) => {
            write_file(&abs, &w)?;
            if let Ok(m) = std::fs::metadata(work_path(&e.root, old)?) {
                if w.exec.is_none() && !w.link {
                    let _ = std::fs::set_permissions(&abs, m.permissions());
                }
            }
            remove_file(&e.root, old).inspect_err(|_| {
                let _ = std::fs::remove_file(&abs);
            })
        }
        None => write_file(&abs, &w),
    }
}

fn other<'a>(e: &'a Entry, path: &str) -> Option<&'a str> {
    if path == e.path { e.old_path.as_deref() } else { Some(&e.path) }
}

fn write_file(abs: &Path, w: &Write) -> Result<()> {
    if w.link {
        if let Some(d) = abs.parent() {
            std::fs::create_dir_all(d)?;
        }
        return write_link(abs, &w.bytes);
    }
    let old = std::fs::symlink_metadata(abs).ok().filter(|m| m.is_file()).map(|m| m.permissions());
    crate::modules::content::write_worktree(abs, &w.bytes)?;
    if let Some(p) = old {
        std::fs::set_permissions(abs, p)?;
    }
    if let Some(x) = w.exec {
        set_exec(abs, x)?;
    }
    Ok(())
}

#[cfg(unix)]
fn write_link(abs: &Path, target: &[u8]) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let tmp = abs.with_file_name(format!(".tmp{}", util::random_id()));
    std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(target), &tmp)?;
    std::fs::rename(&tmp, abs).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.into()
    })
}
#[cfg(windows)]
fn write_link(abs: &Path, target: &[u8]) -> Result<()> {
    let t = String::from_utf8_lossy(target).replace('/', "\\");
    let tmp = abs.with_file_name(format!(".tmp{}", util::random_id()));
    // 没有创建符号链接的权限时，按 core.symlinks=false 的约定写成内容为目标路径的普通文件。
    if std::os::windows::fs::symlink_file(&t, &tmp).is_err() {
        return crate::modules::content::write_worktree(abs, target);
    }
    std::fs::rename(&tmp, abs).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.into()
    })
}

#[cfg(unix)]
fn set_exec(abs: &Path, x: bool) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut p = std::fs::metadata(abs)?.permissions();
    let m = p.mode();
    p.set_mode(if x { m | ((m & 0o444) >> 2) } else { m & !0o111 });
    Ok(std::fs::set_permissions(abs, p)?)
}
#[cfg(not(unix))]
fn set_exec(_: &Path, _: bool) -> Result<()> {
    Ok(())
}

/// 删除文件并清理因此变空的目录（与 git 检出行为一致）。
pub fn remove_file(root: &Path, rel: &str) -> Result<()> {
    let abs = work_path(root, rel)?;
    std::fs::remove_file(&abs)?;
    let mut d = abs.parent();
    while let Some(p) = d.filter(|p| *p != root) {
        if std::fs::remove_dir(p).is_err() {
            break;
        }
        d = p.parent();
    }
    Ok(())
}

/// 路径是否存在。`twin` 与之仅大小写不同时，需要核对目录里的真实文件名才能区分。
pub fn exists_exact(root: &Path, rel: &str, twin: Option<&str>) -> Result<bool> {
    let abs = work_path(root, rel)?;
    if std::fs::symlink_metadata(&abs).is_err() {
        return Ok(false);
    }
    if !twin.is_some_and(|t| t != rel && t.to_lowercase() == rel.to_lowercase()) {
        return Ok(true);
    }
    let mut cur = root.to_path_buf();
    for part in rel.split('/') {
        if !std::fs::read_dir(&cur)?.flatten().any(|e| e.file_name().to_string_lossy() == part) {
            return Ok(false);
        }
        cur.push(part);
    }
    Ok(true)
}

/// 暂存内容既不同于 HEAD 也不同于工作区，只存在于搁置里。
fn index_is_own(e: &Entry) -> bool {
    let hash = |b: &super::store::Blob| b.hash.clone();
    e.index.as_ref().is_some_and(|ix| ix.own && ix.blob.as_ref().map(hash) != e.patched.as_ref().map(|p| hash(&p.blob)))
}

/// 新增与重命名的文件登记到暂存区（IDEA 会把它们加入 VCS），并按需还原搁置时的暂存区。
/// `kept`：另有暂存内容、不能随重命名移除的旧路径。返回暂存区没能按搁置更新的条目。
async fn update_index(eng: &Arc<Engine>, store: &Store, id: &str, root: &Path, es: &[Entry], restore_index: bool, kept: &HashSet<String>) -> Result<Vec<Entry>> {
    // 对未合并的路径执行 update-index 会丢掉冲突的各个阶段。
    let unmerged: HashSet<String> = crate::base::unmerged_files(eng, root).await?.into_iter().collect();
    let (blocked, es): (Vec<&Entry>, Vec<&Entry>) = es.iter().filter(|e| !e.untracked).partition(|e| unmerged.contains(&e.path));
    let mut lost: Vec<Entry> = blocked.into_iter().filter(|e| index_is_own(e)).cloned().collect();
    let now = indexed(eng, root, &es.iter().flat_map(|e| std::iter::once(&e.path).chain(&e.old_path)).cloned().collect::<Vec<_>>()).await?;
    let (mut paths, mut gone): (Vec<&str>, Vec<&str>) = (vec![], vec![]);
    for e in es.iter().filter(|e| e.patched.is_some() || e.patch_only()) {
        if matches!(e.status, FileStatus::Added | FileStatus::Renamed) {
            // 已登记的不再更新，那里可能是用户另外暂存的内容。
            paths.extend(Some(e.path.as_str()).filter(|p| !now.contains_key(*p)));
            match e.old_path.as_deref() {
                Some(old) if kept.contains(old) => lost.push((*e).clone()),
                old => gone.extend(old.filter(|o| now.contains_key(*o))),
            }
        }
    }
    let mut saved: Vec<&Entry> = es.iter().copied().filter(|e| if restore_index { e.index.is_some() } else { index_is_own(e) }).collect();
    // 下面按行查询，无法处理名称中有换行的文件。
    saved.retain(|e| {
        let ok = !e.path.contains('\n') && !e.old_path.as_ref().is_some_and(|o| o.contains('\n'));
        if !ok && index_is_own(e) {
            lost.push((*e).clone());
        }
        ok
    });
    // 必须在登记新文件之前比较。
    let staged = if saved.is_empty() { HashSet::new() } else { staged(eng, root).await? };
    // 不能用 --remove：只改大小写时磁盘上的新文件会让旧名看似还在，反而被重新登记。
    if !gone.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["--force-remove", "-z", "--stdin"]).stdin(nul(&gone)).run_ok().await?;
    }
    if !paths.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["--add", "--remove", "--replace", "-z", "--stdin"]).stdin(nul(&paths)).run_ok().await?;
    }
    // 没有可执行位的文件系统上，模式只记在暂存区。
    if !capture::file_mode(eng, root).await? {
        for (flag, mode) in [("--chmod=+x", "100755"), ("--chmod=-x", "100644")] {
            let changed = |e: &&&Entry| {
                let (old, new) = match &e.patch_modes {
                    Some((old, new)) => (Some(old), Some(new)),
                    None => (e.base.as_ref().map(|b| &b.mode), e.patched.as_ref().map(|p| &p.mode)),
                };
                // 重命名的新路径是刚登记的，模式不会随旧条目带过来。
                new.is_some_and(|m| m == mode) && if mode == "100755" { e.old_path.is_some() || old != new } else { old.is_some_and(|m| m == "100755") }
            };
            let files: Vec<&str> = es.iter().filter(changed).map(|e| e.path.as_str()).collect();
            if !files.is_empty() {
                GitCmd::new(eng, root, "update-index").args([flag, "-z", "--stdin"]).stdin(nul(&files)).run_ok().await?;
            }
        }
    }
    if saved.is_empty() {
        return Ok(lost);
    }
    let ask: String = saved.iter().map(|e| format!("HEAD:{}\n", e.old_path.as_deref().unwrap_or(&e.path))).collect();
    let head = GitCmd::new(eng, root, "cat-file").arg("--batch-check=%(objectname)").stdin(ask).silent().run_ok().await?.lines();
    let mut head = head.into_iter().map(|o| Some(o).filter(|o| !o.ends_with(" missing")));
    // HEAD 上的版本变了，旧的暂存内容就不再是合理的中间状态，只保留工作区改动。
    saved.retain(|e| {
        let same = head.next().is_some_and(|h| h == e.base_oid);
        if !same && index_is_own(e) && !lost.iter().any(|l| l.path == e.path) {
            lost.push((*e).clone());
        }
        same
    });
    let mut info: Vec<u8> = vec![];
    for e in saved {
        let Some(ix) = e.index.as_ref() else { continue };
        let oid = match &ix.blob {
            Some(b) => {
                let data = store.read(id, b)?;
                Some(GitCmd::new(eng, root, "hash-object").args(["-w", "--stdin"]).stdin(data).silent().run_ok().await?.text().trim().to_string())
            }
            None => None,
        };
        if staged.contains(&e.path) {
            // 之后又暂存了别的内容，不能覆盖。
            let same = now.get(&e.path).map(|n| (n.0.as_str(), &n.1)) == oid.as_ref().map(|o| (ix.mode.as_str(), o));
            if !same && !lost.iter().any(|l| l.path == e.path) {
                lost.push(e.clone());
            }
            continue;
        }
        let oid = oid.unwrap_or_else(|| "0".repeat(e.base_oid.as_ref().map_or(40, |o| o.len())));
        info.extend(format!("{} {oid}\t{}\0", ix.mode, e.path).bytes());
    }
    if !info.is_empty() {
        GitCmd::new(eng, root, "update-index").args(["-z", "--index-info"]).stdin(info).run_ok().await?;
    }
    Ok(lost)
}

/// 这些路径在暂存区中的模式与 blob；不在暂存区的不列出。
async fn indexed(eng: &Arc<Engine>, root: &Path, paths: &[String]) -> Result<HashMap<String, (String, String)>> {
    let mut out = HashMap::new();
    for o in run_on_paths(eng, root, "ls-files", &["-s", "-z"], paths, true).await? {
        if !o.ok() {
            return Err(o.to_error("ls-files"));
        }
        for l in crate::base::split_z(&o.stdout) {
            if let Some((m, p)) = l.split_once('\t') {
                let mut f = m.split(' ');
                out.insert(p.to_string(), (f.next().unwrap_or_default().to_string(), f.next().unwrap_or_default().to_string()));
            }
        }
    }
    Ok(out)
}

/// 暂存区与 HEAD 不同的路径。
async fn staged(eng: &Arc<Engine>, root: &Path) -> Result<HashSet<String>> {
    let c = if crate::base::head(eng, root).await?.is_some() {
        GitCmd::new(eng, root, "diff-index").args(["--cached", "--name-only", "--no-renames", "-z", "HEAD"])
    } else {
        GitCmd::new(eng, root, "ls-files").arg("-z")
    };
    Ok(crate::base::split_z(&c.silent().run_ok().await?.stdout).into_iter().collect())
}

pub fn nul(paths: &[&str]) -> Vec<u8> {
    paths.iter().flat_map(|p| p.bytes().chain([0])).collect()
}

/// 引擎数据目录下的临时目录，用完删除。
pub struct TempDir(pub PathBuf);
impl TempDir {
    pub fn new(eng: &Engine) -> Result<Self> {
        let p = eng.data_dir.join("tmp").join(util::random_id());
        std::fs::create_dir_all(&p)?;
        Ok(Self(p))
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 从描述中挑出要应用的文件；`files` 中有不存在的条目时报错。
pub fn pick(m: &Meta, files: Option<&HashSet<Key>>) -> Result<Vec<Entry>> {
    let v: Vec<Entry> = m.files.iter().filter(|e| files.is_none_or(|f| f.contains(&e.key()))).cloned().collect();
    match files {
        Some(f) if v.len() != f.len() => Err(RpcError::not_found("Some files are not in the shelf")),
        _ => Ok(v),
    }
}
