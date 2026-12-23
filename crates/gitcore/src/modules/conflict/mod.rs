//! 冲突列表与三方合并。规则取自 IDEA 的 GitMergeProvider / GitMergeUtil。
//!
//! git 的 stage 2/3 是 “ours/theirs”。变基时 git 的 ours 是新基底，用户自己的提交反而是 theirs，
//! 因此在 `reversed` 的仓库里，界面的“你的”（左）取 stage 3，“对方的”（右）取 stage 2。
mod payload;
mod resolve;
mod titles;

pub use payload::ContentPayload;
pub use titles::{side_titles, SideTitle, SideTitles};

use crate::base::{self, split_z};
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::git::{GitCmd, GitOutput};
use crate::rpc;
use crate::types::{FileId, RepoState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const SUBMODULE_MODE: &str = "160000";
const SYMLINK_MODE: &str = "120000";

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSide {
    Modified,
    Added,
    Deleted,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub root: PathBuf,
    pub path: String,
    pub ours: ConflictSide,
    pub theirs: ConflictSide,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub submodule: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Stage {
    pub mode: String,
    pub oid: String,
}

/// 暂存区里一个未合并的路径。
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Unmerged {
    pub path: String,
    pub base: Option<Stage>,
    pub ours: Option<Stage>,
    pub theirs: Option<Stage>,
}

impl Unmerged {
    fn stages(&self) -> impl Iterator<Item = &Stage> {
        [&self.base, &self.ours, &self.theirs].into_iter().flatten()
    }
    fn has_mode(&self, mode: &str) -> bool {
        self.stages().any(|s| s.mode == mode)
    }
    fn status(&self, side: &Option<Stage>) -> ConflictSide {
        match (side, &self.base) {
            (None, _) => ConflictSide::Deleted,
            (Some(_), None) => ConflictSide::Added,
            (Some(_), Some(_)) => ConflictSide::Modified,
        }
    }
    /// 界面意义上的一侧对应的暂存区条目。
    fn side(&self, side: Side, reversed: bool) -> &Option<Stage> {
        if (side == Side::Yours) != reversed { &self.ours } else { &self.theirs }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Yours,
    Theirs,
}

/// 按仓库状态判断左右是否反转（GitMergeUtil.isReverseRoot）。
/// 恢复自动保存的改动（stash/搁置）时仓库没有任何标记文件，由调用方显式传 `reversed`。
pub async fn is_reversed(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    // IDEA 把 rebase-apply 目录存在（含 git am）一律视为 REBASING。
    Ok(matches!(base::repo_state(eng, root).await?, RepoState::Rebasing | RepoState::Applying))
}

async fn reversed_or_detect(eng: &Arc<Engine>, root: &Path, explicit: Option<bool>) -> Result<bool> {
    match explicit {
        Some(r) => Ok(r),
        None => is_reversed(eng, root).await,
    }
}

fn parse_unmerged(out: &[u8]) -> Vec<Unmerged> {
    let mut v: Vec<Unmerged> = vec![];
    for rec in split_z(out) {
        let Some((meta, path)) = rec.split_once('\t') else { continue };
        let mut f = meta.split(' ');
        let (Some(mode), Some(oid), Some(stage)) = (f.next(), f.next(), f.next()) else { continue };
        if v.last().map(|u| u.path != path).unwrap_or(true) {
            v.push(Unmerged { path: path.to_string(), ..Default::default() });
        }
        let u = v.last_mut().unwrap();
        let s = Some(Stage { mode: mode.into(), oid: oid.into() });
        match stage {
            "1" => u.base = s,
            "2" => u.ours = s,
            "3" => u.theirs = s,
            _ => {}
        }
    }
    v
}

pub(crate) async fn read_unmerged(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Unmerged>> {
    let o = GitCmd::new(eng, root, "ls-files").args(["-u", "-z"]).silent().run_ok().await?;
    Ok(parse_unmerged(&o.stdout))
}

/// 某仓库的冲突文件，左右已按 `reversed` 处理。供改动列表、暂存区等模块复用。
pub async fn list_root(eng: &Arc<Engine>, root: &Path, reversed: Option<bool>) -> Result<Vec<ConflictFile>> {
    let files = read_unmerged(eng, root).await?;
    if files.is_empty() {
        return Ok(vec![]);
    }
    let reversed = reversed_or_detect(eng, root, reversed).await?;
    Ok(files
        .iter()
        .map(|u| ConflictFile {
            root: root.to_path_buf(),
            path: u.path.clone(),
            ours: u.status(u.side(Side::Yours, reversed)),
            theirs: u.status(u.side(Side::Theirs, reversed)),
            submodule: u.has_mode(SUBMODULE_MODE),
        })
        .collect())
}

fn not_conflicted(path: &str) -> RpcError {
    RpcError::new("notConflicted", format!("No unresolved conflict: {path}")).with(json!({"files": [path]}))
}

async fn find(eng: &Arc<Engine>, file: &FileId) -> Result<Unmerged> {
    read_unmerged(eng, &file.root).await?.into_iter().find(|u| u.path == file.path).ok_or_else(|| not_conflicted(&file.path))
}

/// 这些错误文本表示“该对象不存在”，其余错误必须抛出（GitMergeUtil.loadRevisionCatchingErrors）。
fn is_missing(o: &GitOutput) -> bool {
    let m = o.stderr.trim().to_lowercase();
    m.starts_with("fatal: ambiguous argument ")
        || m.starts_with("fatal: invalid object name")
        || (m.starts_with("fatal: path '") && (m.contains("' exists on disk, but not in '") || m.contains("' does not exist in '")))
        || m.contains("is in the index, but not at stage ")
        || m.contains("bad revision")
        || m.starts_with("fatal: not a valid object name")
        || m.starts_with("error: cannot read object")
}

/// 读取 `spec`（`:N:path` 或 `rev:path`）的内容，经过 smudge/换行转换，与工作区文件可比。
async fn read_filtered(eng: &Arc<Engine>, root: &Path, spec: String) -> Result<Option<Vec<u8>>> {
    let o = GitCmd::new(eng, root, "cat-file").arg("--filters").arg(spec).silent().run().await?;
    match o.ok() {
        true => Ok(Some(o.stdout)),
        false if is_missing(&o) => Ok(None),
        false => Err(o.to_error("cat-file")),
    }
}

fn has_conflict_markers(b: &[u8]) -> bool {
    [&b"<<<<<<<"[..], b"\n=======", b"\n>>>>>>>"].iter().all(|m| b.windows(m.len()).any(|w| w == *m))
}

/// 递归合并产生的虚拟基准里可能带冲突标记，换成真正的合并基版本，自动合并的效果更好。
async fn better_base(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<Option<Vec<u8>>> {
    let (Some(head), Some(other)) = (base::head(eng, root).await?, titles::merge_head(eng, root).await?) else { return Ok(None) };
    let Some(mb) = titles::merge_base(eng, root, &head, &other).await? else { return Ok(None) };
    Ok(read_filtered(eng, root, format!("{mb}:{path}")).await.unwrap_or(None))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MergeTexts {
    root: PathBuf,
    path: String,
    left: ContentPayload,
    base: ContentPayload,
    right: ContentPayload,
    left_title: SideTitle,
    right_title: SideTitle,
    current: ContentPayload,
    reversed: bool,
}

async fn load(eng: &Arc<Engine>, file: FileId, reversed: Option<bool>) -> Result<MergeTexts> {
    let u = find(eng, &file).await?;
    let root = &file.root;
    let reversed = reversed_or_detect(eng, root, reversed).await?;
    let mut sides = [ContentPayload::missing(), ContentPayload::missing(), ContentPayload::missing()];
    for (i, st) in [&u.base, &u.ours, &u.theirs].into_iter().enumerate() {
        let Some(st) = st else { continue };
        if st.mode == SUBMODULE_MODE {
            sides[i] = ContentPayload::submodule(&st.oid);
            continue;
        }
        let mut data = read_filtered(eng, root, format!(":{}:{}", i + 1, file.path)).await?;
        if i == 0 && data.as_deref().is_some_and(has_conflict_markers) {
            if let Some(b) = better_base(eng, root, &file.path).await? {
                data = Some(b);
            }
        }
        if let Some(d) = data {
            sides[i] = ContentPayload::from_bytes(&d, &file.path, st.mode == SYMLINK_MODE);
        }
    }
    let [base, ours, theirs] = sides;
    let (left, right) = if reversed { (theirs, ours) } else { (ours, theirs) };
    let t = side_titles(eng, root, Some(reversed)).await?;
    let current = payload::load_worktree(root, &file.path)?;
    Ok(MergeTexts { root: file.root, path: file.path, left, base, right, left_title: t.left, right_title: t.right, current, reversed })
}

#[derive(Deserialize)]
struct ListArgs {
    project: String,
    #[serde(default)]
    roots: Option<Vec<PathBuf>>,
    #[serde(default)]
    reversed: Option<bool>,
}
#[derive(Deserialize)]
struct LoadArgs {
    file: FileId,
    #[serde(default)]
    reversed: Option<bool>,
}
#[derive(Deserialize)]
struct AcceptArgs {
    files: Vec<FileId>,
    side: Side,
    #[serde(default)]
    reversed: Option<bool>,
}
#[derive(Deserialize)]
struct TitleArgs {
    root: PathBuf,
    #[serde(default)]
    reversed: Option<bool>,
}
#[derive(Deserialize)]
struct FilesArgs {
    files: Vec<FileId>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "conflict.list" => {
            let a: ListArgs = rpc::args(args)?;
            let roots = match a.roots {
                Some(r) => r,
                None => eng.project(&a.project)?.roots.read().clone(),
            };
            let mut out = vec![];
            for r in &roots {
                out.extend(list_root(eng, r, a.reversed).await?);
            }
            rpc::ok(out)
        }
        "conflict.load" => {
            let a: LoadArgs = rpc::args(args)?;
            rpc::ok(load(eng, a.file, a.reversed).await?)
        }
        "conflict.titles" => {
            let a: TitleArgs = rpc::args(args)?;
            rpc::ok(side_titles(eng, &a.root, a.reversed).await?)
        }
        "conflict.accept" => {
            let a: AcceptArgs = rpc::args(args)?;
            rpc::ok(json!({"errors": resolve::accept(eng, a.files, a.side, a.reversed).await?}))
        }
        "conflict.resolve" => {
            resolve::resolve(eng, rpc::args(args)?).await?;
            Ok(Value::Null)
        }
        "conflict.restore" => {
            let a: FilesArgs = rpc::args(args)?;
            rpc::ok(json!({"errors": resolve::restore(eng, a.files).await?}))
        }
        _ => rpc::unknown(cmd),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_map_to_sides() {
        let v = parse_unmerged(b"100644 a 1\tx y\0100644 b 2\tx y\0100644 c 3\tx y\0100644 a 1\tdel\0100644 c 3\tdel\0160000 z 2\tsub\0");
        assert_eq!(v.len(), 3);
        assert_eq!((v[0].status(&v[0].ours), v[0].status(&v[0].theirs)), (ConflictSide::Modified, ConflictSide::Modified));
        assert_eq!(v[1].status(v[1].side(Side::Yours, false)), ConflictSide::Deleted);
        assert_eq!(v[1].status(v[1].side(Side::Yours, true)), ConflictSide::Modified);
        assert_eq!(v[2].status(&v[2].ours), ConflictSide::Added);
        assert!(v[2].has_mode(SUBMODULE_MODE));
    }

    #[test]
    fn markers_need_all_three() {
        assert!(has_conflict_markers(b"<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n"));
        assert!(!has_conflict_markers(b"title\n=======\ntext\n"));
    }
}
