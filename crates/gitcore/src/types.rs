//! 与 `src/api/contract/common.ts` 等对应的公共类型。
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Unversioned,
    Ignored,
    Conflict,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: FileStatus,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub submodule: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
    /// 重命名、复制的内容相似度（0–100）；来源没有给出时缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub similarity: Option<u8>,
}

impl FileChange {
    pub fn new(path: impl Into<String>, status: FileStatus) -> Self {
        Self { path: path.into(), old_path: None, status, submodule: false, additions: None, deletions: None, similarity: None }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct Person {
    pub name: String,
    pub email: String,
}

/// 半开行区间 `[start, end)`，序列化为二元数组。
pub type LineRange = (usize, usize);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct FileId {
    pub root: PathBuf,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LineSelection {
    pub base: Vec<LineRange>,
    pub work: Vec<LineRange>,
    pub work_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitItem {
    pub root: PathBuf,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<LineSelection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ContentRef {
    Empty,
    Worktree { root: PathBuf, path: String },
    Index { root: PathBuf, path: String, #[serde(default)] stage: Option<u8> },
    Revision { root: PathBuf, rev: String, path: String },
    #[serde(rename_all = "camelCase")]
    Shelf { project: String, shelf_id: String, root: PathBuf, path: String, side: String },
    Text { text: String, #[serde(default)] name: Option<String> },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RootError {
    pub root: PathBuf,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
}
impl RootError {
    pub fn new(root: &Path, message: impl Into<String>) -> Self {
        Self { root: root.to_path_buf(), message: message.into(), reason: None, files: None }
    }
    /// 自动保存本地改动失败；带上挡路的文件，供界面说明原因。
    pub fn save_failed(root: &Path, e: &crate::error::RpcError) -> Self {
        let d = e.details.as_ref();
        let root = d.and_then(|d| d["root"].as_str()).map_or(root, Path::new);
        let files = d.and_then(|d| serde_json::from_value(d["files"].clone()).ok());
        Self { files, ..Self::new(root, e.message.clone()).reason("saveFailed") }
    }
    pub fn reason(mut self, r: &str) -> Self {
        self.reason = Some(r.into());
        self
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RootFiles {
    pub root: PathBuf,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreConflict {
    pub root: PathBuf,
    pub files: Vec<String>,
    /// "stash" | "shelf"
    pub saved_as: String,
    /// 保存内容的标识，供界面定位到对应的搁置或贮藏。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shelf_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    /// 工作区已恢复、没有冲突；只是这些文件在暂存区中与工作区不同的内容放不回去，仍在保存的内容里。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub index_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PreviousHead {
    pub root: PathBuf,
    pub branch: Option<String>,
    pub hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MultiRootResult {
    pub succeeded: Vec<PathBuf>,
    pub skipped: Vec<PathBuf>,
    pub local_changes: Vec<RootFiles>,
    pub untracked: Vec<RootFiles>,
    pub unmerged: Vec<PathBuf>,
    pub conflicts: Vec<PathBuf>,
    pub errors: Vec<RootError>,
    pub restore_conflicts: Vec<RestoreConflict>,
    pub previous: Vec<PreviousHead>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepoState {
    Normal,
    Detached,
    Merging,
    Rebasing,
    CherryPicking,
    Reverting,
    Bisecting,
    Applying,
}

/// 单仓库历史操作结果，对应 `rewrite.ts` 的 HistoryResult。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HistoryResult {
    Success {
        head: String,
        previous_head: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        up_to_date: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        fast_forward: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        commits: Option<usize>,
    },
    Conflicts { files: Vec<String> },
    StoppedForEdit { commit: String },
    LocalChanges { files: Vec<String> },
    Untracked { files: Vec<String> },
    Empty { commit: String },
    PendingCommit { message: String },
    Error { message: String },
}

/// 提交的基本信息，对应 `log.ts` 的 LogCommit。时间均为毫秒。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogCommit {
    pub root: PathBuf,
    pub hash: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub author: Person,
    pub author_time: i64,
    pub committer: Person,
    pub commit_time: i64,
}

/// 仓库变化类别，对应 `repo.ts` 的 RepoChangeKind。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum RepoChangeKind {
    Worktree,
    Index,
    Head,
    Refs,
    State,
    Config,
    Stash,
}

/// 内部广播：某仓库发生变化。`paths` 为空表示整仓库标脏。
#[derive(Debug, Clone)]
pub struct RepoChanged {
    pub root: PathBuf,
    pub kinds: Vec<RepoChangeKind>,
    pub paths: Option<Vec<String>>,
}
