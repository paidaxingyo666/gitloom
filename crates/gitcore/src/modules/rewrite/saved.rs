//! 操作前保存的本地改动的落盘记录。
//!
//! 操作可能停在冲突处，甚至跨越应用重启才结束，因此“保存了什么、为谁保存”记在 git 目录里，
//! 继续 / 跳过 / 中止完成时据此恢复。
use super::support::shield;
use super::Outcome;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::modules::branch::multi::same_path;
use crate::modules::preserve::{self, Saved};
use crate::types::RestoreConflict;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Entry {
    Stash { root: PathBuf, hash: String },
    Shelf { project: String, shelf_id: String, roots: Vec<PathBuf> },
}

impl From<Saved> for Entry {
    fn from(s: Saved) -> Self {
        match s {
            Saved::Stash { root, hash } => Entry::Stash { root, hash },
            Saved::Shelf { project, shelf_id, roots } => Entry::Shelf { project, shelf_id, roots },
        }
    }
}
impl From<Entry> for Saved {
    fn from(s: Entry) -> Self {
        match s {
            Entry::Stash { root, hash } => Saved::Stash { root, hash },
            Entry::Shelf { project, shelf_id, roots } => Saved::Shelf { project, shelf_id, roots },
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct Record {
    operation: String,
    time: i64,
    saved: Vec<Entry>,
}

/// 尚未恢复的本地改动，对应契约的 SavedChanges。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSaved {
    operation: String,
    time: i64,
    saved_as: &'static str,
}

fn store(root: &Path) -> Result<PathBuf> {
    Ok(base::git_dir(root)?.join("gitloom").join("saved-changes.json"))
}

fn load(root: &Path) -> Result<Vec<Record>> {
    Ok(crate::util::read_json(&store(root)?)?.unwrap_or_default())
}

fn write(root: &Path, records: &[Record]) -> Result<()> {
    let p = store(root)?;
    if records.is_empty() {
        return crate::util::discard(&p, b"[]");
    }
    crate::util::write_atomic(&p, &serde_json::to_vec(records)?)
}

fn kind(r: &Record) -> &'static str {
    if r.saved.iter().any(|s| matches!(s, Entry::Shelf { .. })) { "shelf" } else { "stash" }
}

/// 只记账，不保存改动。
pub fn remember(root: &Path, operation: &str, saved: Vec<Saved>) -> Result<()> {
    let mut records = load(root)?;
    records.push(Record { operation: operation.into(), time: crate::util::now_ms(), saved: saved.into_iter().map(Into::into).collect() });
    write(root, &records)
}

/// 保存本地改动并记账。没有改动时返回 false。
pub async fn save(eng: &Arc<Engine>, root: &Path, operation: &str) -> Result<bool> {
    shield(async {
        // 先确认记录可读：改动收走之后才发现记不下来就晚了。
        load(root)?;
        let saved = preserve::save(eng, &[root.to_path_buf()], operation).await?;
        if saved.is_empty() {
            return Ok(false);
        }
        if let Err(e) = remember(root, operation, saved.clone()) {
            preserve::restore(eng, saved).await?;
            return Err(e);
        }
        Ok(true)
    })
    .await
}

pub fn is_saved(root: &Path, operation: &str) -> Option<&'static str> {
    load(root).ok()?.iter().rev().find(|r| r.operation == operation).map(kind)
}

async fn restore_record(eng: &Arc<Engine>, root: &Path, index: usize) -> Result<Vec<RestoreConflict>> {
    let mut records = load(root)?;
    let r = records.remove(index);
    let as_kind = kind(&r);
    let failed = || vec![RestoreConflict { root: root.to_path_buf(), files: vec![], saved_as: as_kind.into(), shelf_id: None, hash: None, index_only: false }];
    let mut saved: Vec<Saved> = vec![];
    for e in r.saved {
        saved.push(match e {
            // 记录放在本仓库的 git 目录里，贮藏也必在本仓库；路径不同说明仓库被移动或复制过，不能去动原来那个。
            Entry::Stash { hash, .. } => Saved::Stash { root: root.to_path_buf(), hash },
            // 搁置属于原仓库，恢复会写到那里。在这里永远恢复不了，说明一次就销账，否则每次打开、每次同类操作都会重报。
            Entry::Shelf { ref roots, .. } if !roots.iter().any(|x| same_path(x, root)) => {
                write(root, &records)?;
                return Ok(failed());
            }
            e => e.into(),
        });
    }
    let out = shield(preserve::restore(eng, saved)).await;
    // 先恢复再销账：中途崩溃最多重复恢复一次，不会丢失线索。
    write(root, &records)?;
    // 主操作已经完成，恢复失败不能把它报告成失败；内容仍在 stash/shelf 中。
    Ok(out.unwrap_or_else(|_| failed()))
}

/// 恢复某操作保存的改动。
pub async fn restore(eng: &Arc<Engine>, root: &Path, operation: &str) -> Result<Vec<RestoreConflict>> {
    match load(root)?.iter().rposition(|r| r.operation == operation) {
        Some(i) => restore_record(eng, root, i).await,
        None => Ok(vec![]),
    }
}

/// 结果为 null 的命令（各种中止）用错误码报告恢复冲突。
pub async fn restore_or_fail(eng: &Arc<Engine>, root: &Path, operation: &str) -> Result<()> {
    let c = restore(eng, root, operation).await?;
    if c.is_empty() {
        Ok(())
    } else {
        Err(RpcError::new("restoreConflicts", "Local changes were restored with conflicts").with(json!({"restoreConflicts": c})))
    }
}

/// 操作结束则恢复本地改动，仍停在中途则标记改动还在保存中。
pub async fn settle(eng: &Arc<Engine>, root: &Path, operation: &str, finished: bool, out: &mut Outcome) -> Result<()> {
    if finished {
        out.restore_conflicts = restore(eng, root, operation).await?;
    } else {
        out.saved_changes = is_saved(root, operation);
    }
    Ok(())
}

pub fn pending_saved(root: &Path) -> Result<Vec<PendingSaved>> {
    Ok(load(root)?.iter().map(|r| PendingSaved { operation: r.operation.clone(), time: r.time, saved_as: kind(r) }).collect())
}

/// 恢复最近一次尚未恢复的改动。供合并提交完成后，或操作被外部命令结束后调用。调用者须持有写锁。
pub async fn restore_pending(eng: &Arc<Engine>, root: &Path) -> Result<Vec<RestoreConflict>> {
    match load(root)?.len() {
        0 => Ok(vec![]),
        n => restore_record(eng, root, n - 1).await,
    }
}
