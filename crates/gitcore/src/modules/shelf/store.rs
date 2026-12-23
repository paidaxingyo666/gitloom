//! 搁置的磁盘格式与生命周期（未应用 / 已应用 / 最近删除）。
//!
//! `<存放位置>/<id>/shelf.json` + `<n>.base|patched|index` 原始字节。
//! 描述文件最后写入，没有它的目录视为未完成的残留，因此崩溃不会产生半个搁置。
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::types::FileStatus;
use crate::util;
use parking_lot::{Mutex, MutexGuard};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

pub const META: &str = "shelf.json";
/// 文件不多时逐个 fsync；文件很多时在 macOS 上会慢到不可用，只保证描述文件落盘。
pub const SYNC_LIMIT: usize = 200;
const KEEP_DELETED_MS: i64 = 7 * 24 * 3600 * 1000;
const KEEP_ORPHAN_SECS: u64 = 24 * 3600;

pub type Key = (PathBuf, String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Blob {
    pub file: String,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    /// git 文件模式：100644 / 100755 / 120000。
    pub mode: String,
    #[serde(flatten)]
    pub blob: Blob,
}

/// 搁置时与 HEAD 不同的暂存区条目；`blob` 为空表示已从暂存区删除。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexState {
    pub mode: String,
    pub blob: Option<Blob>,
    /// 与当时的工作区内容不同，即没有别处可寻。
    #[serde(default)]
    pub own: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ListRef {
    pub id: String,
    pub name: String,
}

/// 导入的补丁找不到对应基准时，只能保存补丁块本身。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HunkRec {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<(char, String)>,
    pub old_no_newline: bool,
    pub new_no_newline: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    pub root: PathBuf,
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub binary: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub base: Option<Side>,
    pub patched: Option<Side>,
    /// base 在 HEAD 中的 blob，用于判断暂存区能否原样还原。
    pub base_oid: Option<String>,
    pub index: Option<IndexState>,
    pub changelist: Option<ListRef>,
    pub hunks: Option<Vec<HunkRec>>,
    pub binary_patch: Option<String>,
    /// 只有补丁块时，补丁两侧的文件模式。
    pub patch_modes: Option<(String, String)>,
    /// 自动保存时一并带上的未跟踪文件，恢复后不加入暂存区。
    pub untracked: bool,
}

impl Default for Entry {
    fn default() -> Self {
        Self {
            root: PathBuf::new(),
            path: String::new(),
            old_path: None,
            status: FileStatus::Modified,
            binary: false,
            additions: None,
            deletions: None,
            base: None,
            patched: None,
            base_oid: None,
            index: None,
            changelist: None,
            hunks: None,
            binary_patch: None,
            patch_modes: None,
            untracked: false,
        }
    }
}

impl Entry {
    pub fn key(&self) -> Key {
        (self.root.clone(), self.path.clone())
    }
    /// 没有基准，只有补丁块。
    pub fn patch_only(&self) -> bool {
        self.hunks.is_some() || self.binary_patch.is_some()
    }
    fn blobs(&self) -> impl Iterator<Item = &Blob> {
        [self.base.as_ref().map(|s| &s.blob), self.patched.as_ref().map(|s| &s.blob), self.index.as_ref().and_then(|i| i.blob.as_ref())].into_iter().flatten()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub version: u32,
    pub description: String,
    pub time: i64,
    #[serde(default)]
    pub recycled: bool,
    #[serde(default)]
    pub deleted: bool,
    /// 系统自动保存产生：恢复后直接进入“最近删除”。
    #[serde(default)]
    pub to_delete: bool,
    pub files: Vec<Entry>,
}

#[derive(Default)]
struct StoreLock(Mutex<()>);

#[derive(Clone, Copy, PartialEq)]
pub enum Move {
    Recycle,
    Delete,
    Purge,
}

/// 某项目的搁置库。所有方法都是同步的，修改时持有进程内互斥锁。
#[derive(Clone)]
pub struct Store {
    dir: PathBuf,
    lock: Arc<StoreLock>,
}

impl Store {
    pub fn of(p: &Project) -> Result<Self> {
        Ok(Self { dir: super::location::current(p)?, lock: p.state.get::<StoreLock>() })
    }

    pub fn guard(&self) -> MutexGuard<'_, ()> {
        self.lock.0.lock()
    }

    /// id 来自前端，会用来拼路径。
    pub fn dir(&self, id: &str) -> Result<PathBuf> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(RpcError::invalid(format!("Invalid shelf id: {id:?}")));
        }
        Ok(self.dir.join(id))
    }

    pub fn load(&self, id: &str) -> Result<Meta> {
        let b = std::fs::read(self.dir(id)?.join(META)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound { RpcError::not_found(format!("Unknown shelf {id}")) } else { e.into() }
        })?;
        serde_json::from_slice(&b).map_err(|e| RpcError::internal(format!("Broken shelf {id}: {e}")))
    }

    fn save(&self, id: &str, m: &Meta) -> Result<()> {
        util::write_atomic(&self.dir(id)?.join(META), &serde_json::to_vec_pretty(m)?)
    }

    fn remove(&self, id: &str) -> Result<()> {
        let d = self.dir(id)?;
        // 先去掉描述文件：即使某个内容文件被占用删不掉，该搁置也已消失，残留由 purge 清理。
        match std::fs::remove_file(d.join(META)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        let _ = std::fs::remove_dir_all(d);
        Ok(())
    }

    /// 全部搁置，新的在前。读不出来的条目跳过（文件原样留在磁盘上）。
    pub fn all(&self) -> Vec<(String, Meta)> {
        let Ok(rd) = std::fs::read_dir(&self.dir) else { return vec![] };
        let mut v: Vec<_> = rd
            .flatten()
            .filter_map(|e| {
                let id = e.file_name().to_string_lossy().into_owned();
                self.load(&id).ok().map(|m| (id, m))
            })
            .collect();
        v.sort_by(|a, b| b.1.time.cmp(&a.1.time).then_with(|| b.0.cmp(&a.0)));
        v
    }

    /// 全部搁置的 id。有条目暂时读不出来时报错，内容已损坏的跳过。
    pub fn ids(&self) -> Result<Vec<String>> {
        let rd = match std::fs::read_dir(&self.dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            r => r?,
        };
        let mut out = vec![];
        for e in rd {
            let e = e?;
            if !e.path().is_dir() {
                continue;
            }
            let id = e.file_name().to_string_lossy().into_owned();
            match self.load(&id) {
                Ok(_) => out.push(id),
                Err(e) if e.code == "io" => return Err(e),
                Err(_) => {}
            }
        }
        Ok(out)
    }

    /// 清理：最近删除超过 7 天的彻底删除；创建中途崩溃留下的目录一天后删除。
    pub fn purge(&self) -> bool {
        let _g = self.guard();
        let mut changed = false;
        let limit = util::now_ms() - KEEP_DELETED_MS;
        for (id, m) in self.all() {
            if m.deleted && m.time < limit {
                changed |= self.remove(&id).is_ok();
            }
        }
        for e in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let p = e.path();
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d.as_secs() > KEEP_ORPHAN_SECS);
            // 名称不是本模块生成的不能动：那可能是另一个搁置库或用户的文件。
            if old && is_id(&e.file_name().to_string_lossy()) && p.is_dir() && matches!(p.join(META).try_exists(), Ok(false)) {
                let _ = std::fs::remove_dir_all(p);
            }
        }
        changed
    }

    pub fn writer(&self, sync: bool) -> Result<Writer> {
        let id = format!("{}-{}", util::now_ms(), &util::random_id()[..8]);
        let dir = self.dir(&id)?;
        std::fs::create_dir_all(&dir)?;
        Ok(Writer { store: self.clone(), id, dir, sync, done: false })
    }

    pub fn update(&self, id: &str, f: impl FnOnce(&mut Meta)) -> Result<()> {
        let _g = self.guard();
        let mut m = self.load(id)?;
        f(&mut m);
        self.save(id, &m)
    }

    pub fn clean_recycled(&self) -> Result<()> {
        let _g = self.guard();
        for (id, m) in self.all() {
            if m.recycled {
                self.remove(&id)?;
            }
        }
        Ok(())
    }

    /// 把部分或全部文件移到“已应用 / 最近删除”，或彻底删除。规则同 IDEA 的 saveRemainingPatchesIfNeeded。
    pub fn move_files(&self, id: &str, files: Option<&HashSet<Key>>, how: Move) -> Result<()> {
        let _g = self.guard();
        let mut m = self.load(id)?;
        let (sel, rest): (Vec<Entry>, Vec<Entry>) = m.files.iter().cloned().partition(|e| files.is_none_or(|f| f.contains(&e.key())));
        if rest.is_empty() {
            if how == Move::Purge || (how == Move::Delete && m.deleted) {
                return self.remove(id);
            }
            mark(&mut m, how);
            return self.save(id, &m);
        }
        if sel.is_empty() || (how == Move::Recycle && m.recycled) {
            return Ok(());
        }
        if how == Move::Recycle || (how == Move::Delete && !m.deleted) {
            // 先完整写出副本再裁剪原列表：中途失败最多重复，不会丢失。
            let w = self.writer(sel.len() <= SYNC_LIMIT)?;
            let from = self.dir(id)?;
            for b in sel.iter().flat_map(|e| e.blobs()) {
                w.write(&b.file, &std::fs::read(from.join(&b.file))?)?;
            }
            let mut copy = Meta { files: sel.clone(), ..m.clone() };
            mark(&mut copy, how);
            w.commit(&copy)?;
        }
        m.files = rest;
        self.save(id, &m)?;
        let dir = self.dir(id)?;
        for b in sel.iter().flat_map(|e| e.blobs()) {
            let _ = std::fs::remove_file(dir.join(&b.file));
        }
        Ok(())
    }

    /// 把 `entries` 的暂存内容另存为一份搁置，其改动后内容即当时的暂存内容。
    pub fn split_index(&self, id: &str, entries: &[Entry]) -> Result<()> {
        let _g = self.guard();
        let m = self.load(id)?;
        let w = self.writer(true)?;
        let mut files = vec![];
        for e in entries {
            let Some(ix) = &e.index else { continue };
            for b in e.base.iter().map(|s| &s.blob).chain(&ix.blob) {
                w.write(&b.file, &self.read(id, b)?)?;
            }
            let patched = ix.blob.clone().map(|blob| Side { mode: ix.mode.clone(), blob });
            let bytes = |s: &Option<Side>| s.as_ref().map(|s| self.read(id, &s.blob)).transpose();
            let (old, new) = (bytes(&e.base)?, bytes(&patched)?);
            let binary = [&old, &new].iter().any(|b| b.as_ref().is_some_and(|b| util::is_binary(b)));
            let (additions, deletions) = if binary { (None, None) } else { super::capture::line_stats(old.as_deref(), new.as_deref()) };
            let status = if patched.is_none() { FileStatus::Deleted } else { e.status };
            files.push(Entry { patched, index: None, status, binary, additions, deletions, ..e.clone() });
        }
        w.commit(&Meta { description: format!("{} (index)", m.description), time: util::now_ms(), recycled: false, deleted: false, to_delete: false, files, ..m })?;
        Ok(())
    }

    /// 读取内容并校验，避免把损坏的数据写回工作区。
    pub fn read(&self, id: &str, b: &Blob) -> Result<Vec<u8>> {
        if b.file.contains(['/', '\\']) || b.file.contains("..") {
            return Err(RpcError::internal(format!("Broken shelf {id}")));
        }
        let data = std::fs::read(self.dir(id)?.join(&b.file))?;
        if util::sha1_hex(&data) != b.hash {
            return Err(RpcError::new("shelfCorrupted", format!("Shelved content is damaged: {id}/{}", b.file)));
        }
        Ok(data)
    }
}

/// [`Store::writer`] 生成的名称，或移动时因重名追加了后缀的名称。
fn is_id(name: &str) -> bool {
    let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
    let v: Vec<&str> = name.split('-').collect();
    matches!(v.len(), 2 | 3) && v[0].len() >= 13 && v[0].bytes().all(|b| b.is_ascii_digit()) && hex(v[1], 8) && v.get(2).is_none_or(|s| hex(s, 4))
}

fn mark(m: &mut Meta, how: Move) {
    m.time = util::now_ms();
    if how == Move::Recycle {
        m.recycled = true;
        if std::mem::take(&mut m.to_delete) {
            m.deleted = true;
        }
    } else {
        m.deleted = true;
    }
}

/// 正在创建的搁置；未 [`Writer::commit`] 就丢弃时清除已写内容。
pub struct Writer {
    store: Store,
    pub id: String,
    dir: PathBuf,
    sync: bool,
    done: bool,
}

impl Writer {
    pub fn write(&self, name: &str, data: &[u8]) -> Result<Blob> {
        let p = self.dir.join(name);
        let mut f = std::fs::File::create(&p)?;
        f.write_all(data)?;
        if self.sync {
            f.sync_all()?;
        }
        drop(f);
        let hash = util::sha1_hex(data);
        // 之后就要回滚工作区，必须确认磁盘上读回来的内容一致。
        if util::sha1_hex(&std::fs::read(&p)?) != hash {
            return Err(RpcError::new("io", format!("Verification failed: {}", p.display())));
        }
        Ok(Blob { file: name.to_string(), hash })
    }

    pub fn commit(mut self, m: &Meta) -> Result<String> {
        let data = serde_json::to_vec_pretty(m)?;
        self.write("shelf.new", &data)?;
        std::fs::rename(self.dir.join("shelf.new"), self.dir.join(META))?;
        self.done = true;
        if self.store.load(&self.id)? != *m {
            return Err(RpcError::new("io", format!("Verification failed: {}", self.dir.display())));
        }
        Ok(self.id.clone())
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        if !self.done {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

pub fn emit_changed(eng: &Engine, p: &Project) {
    eng.emit("shelf.changed", json!({"project": p.id}));
}

