//! 暂存区模式。
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::modules::changes::rollback::{endangered, would_overwrite, Source};
use crate::modules::changes::status::{self, Opts, Status};
use crate::modules::conflict::ConflictFile;
use crate::modules::changes::{by_root, store::LIST_LIMIT};
use crate::modules::commit::{self, index, CommitOptions};
use crate::modules::content;
use crate::rpc;
use crate::types::{FileChange, FileId, FileStatus, RepoChangeKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StageStatus {
    root: PathBuf,
    staged: Vec<FileChange>,
    unstaged: Vec<FileChange>,
    untracked: Vec<String>,
    untracked_total: usize,
    conflicts: Vec<ConflictFile>,
}

#[derive(Deserialize)]
struct FilesArg {
    files: Vec<FileId>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "stage.status" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
            }
            let p = eng.project(&rpc::args::<A>(args)?.project)?;
            let roots = p.roots.read().clone();
            let mut out = vec![];
            for r in &roots {
                index::recover(eng, r).await;
                out.push(read_status(eng, r).await?);
            }
            rpc::ok(out)
        }
        "stage.add" => each_root(eng, args, Op::Add).await,
        "stage.addIntent" => each_root(eng, args, Op::Intent).await,
        "stage.unstage" => each_root(eng, args, Op::Unstage).await,
        "stage.revert" => each_root(eng, args, Op::Revert).await,
        "stage.writeIndex" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                file: FileId,
                text: String,
                encoding: String,
                bom: bool,
                eol: String,
                /// 缺省不校验；null 表示调用者认为索引里没有该文件。
                #[serde(default, deserialize_with = "rpc::present")]
                expected_hash: Option<Option<String>>,
            }
            let a: A = rpc::args(args)?;
            let r = {
                let _g = eng.write_lock(&a.file.root).await?;
                write_index(eng, &a.file, &a.text, &a.encoding, a.bom, &a.eol, a.expected_hash.as_ref().map(|h| h.as_deref())).await
            };
            eng.notify_repo_changed(&a.file.root, &[RepoChangeKind::Index], Some(vec![a.file.path.clone()]));
            rpc::ok(r?)
        }
        "stage.commit" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                project: String,
                roots: Vec<PathBuf>,
                message: String,
                options: CommitOptions,
                #[serde(default)]
                commit_all: bool,
            }
            let a: A = rpc::args(args)?;
            let p = eng.project(&a.project)?;
            rpc::ok(commit::commit_staged(eng, &p, &a.roots, &a.message, &a.options, a.commit_all).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

fn status_of(c: char) -> Option<FileStatus> {
    Some(match c {
        'A' => FileStatus::Added,
        'M' => FileStatus::Modified,
        'D' => FileStatus::Deleted,
        'R' => FileStatus::Renamed,
        'C' => FileStatus::Copied,
        'T' => FileStatus::TypeChanged,
        _ => return None,
    })
}

fn split(st: &Status) -> (Vec<FileChange>, Vec<FileChange>) {
    let (mut staged, mut unstaged) = (vec![], vec![]);
    for e in st.entries.iter().filter(|e| !e.unmerged) {
        for (code, out) in [(e.x, &mut staged), (e.y, &mut unstaged)] {
            let Some(s) = status_of(code) else { continue };
            let mut c = FileChange::new(e.path.clone(), s);
            c.submodule = e.is_submodule();
            if matches!(s, FileStatus::Renamed | FileStatus::Copied) {
                c.old_path = e.orig.clone();
            }
            out.push(c);
        }
    }
    (staged, unstaged)
}

async fn read_status(eng: &Arc<Engine>, root: &Path) -> Result<StageStatus> {
    let mut st = status::read(eng, root, Opts { untracked: true, ignored: false, renames: true }).await?;
    let (staged, unstaged) = split(&st);
    let conflicts = crate::modules::conflict::list_root(eng, root, None).await?;
    let untracked_total = st.untracked.len();
    st.untracked.truncate(LIST_LIMIT);
    Ok(StageStatus { root: root.to_path_buf(), staged, unstaged, untracked: st.untracked, untracked_total, conflicts })
}

#[derive(Clone, Copy)]
enum Op {
    Add,
    Intent,
    Unstage,
    Revert,
}

async fn each_root(eng: &Arc<Engine>, args: Value, op: Op) -> RpcResult {
    for (root, paths) in by_root(&rpc::args::<FilesArg>(args)?.files) {
        for p in &paths {
            if crate::util::join_repo_path(&root, p)? == root {
                return Err(RpcError::invalid("Empty path"));
            }
        }
        let r = {
            let _g = eng.write_lock(&root).await?;
            apply(eng, &root, paths, op).await
        };
        eng.notify_repo_changed(&root, &[RepoChangeKind::Index, RepoChangeKind::Worktree], None);
        r?;
    }
    Ok(Value::Null)
}

async fn apply(eng: &Arc<Engine>, root: &Path, mut paths: Vec<String>, op: Op) -> Result<()> {
    let (cmd, args): (&str, &[&str]) = match op {
        Op::Add => ("add", &["--ignore-errors", "-A", "-f"]),
        Op::Intent => ("add", &["-N", "-f"]),
        Op::Unstage => {
            // 取消暂存重命名要同时还原两侧，否则会留下半个重命名。
            let st = status::read(eng, root, status::TRACKED).await?;
            let old: Vec<String> = st.entries.iter().filter(|e| e.x == 'R' && paths.contains(&e.path)).filter_map(|e| e.orig.clone()).collect();
            paths.extend(old);
            ("reset", &["-q"])
        }
        Op::Revert => {
            // 只登记了路径的文件在索引中是空内容，覆盖工作区等于丢掉整个文件。
            let st = status::read(eng, root, status::TRACKED).await?;
            let ita: Vec<&str> = st.entries.iter().filter(|e| e.intent_to_add() && paths.contains(&e.path)).map(|e| e.path.as_str()).collect();
            if !ita.is_empty() {
                return Err(RpcError::new("intentToAdd", "Files staged without content cannot be reverted").with(serde_json::json!({ "files": ita })));
            }
            let files = endangered(eng, root, &paths, Source::Index, true).await?;
            if !files.is_empty() {
                return Err(would_overwrite(files));
            }
            ("checkout", &["-q"])
        }
    };
    status::run_on_paths_ok(eng, root, cmd, args, &paths).await
}

async fn write_index(eng: &Arc<Engine>, f: &FileId, text: &str, encoding: &str, bom: bool, eol: &str, expected: Option<Option<&str>>) -> Result<()> {
    let abs = crate::util::join_repo_path(&f.root, &f.path)?;
    if crate::base::unmerged_files(eng, &f.root).await?.contains(&f.path) {
        return Err(RpcError::new("unresolvedConflicts", "The file has unresolved conflicts"));
    }
    let entry = content::index_entry(eng, &f.root, &f.path, 0).await?;
    let old = match &entry {
        Some(o) if o.mode == status::SUBMODULE_MODE || o.mode == status::SYMLINK_MODE => return Err(RpcError::invalid("Not a regular file")),
        Some(o) => Some(content::object_bytes(eng, &f.root, &f.path, o).await?),
        None => None,
    };
    if let Some(want) = expected {
        // 过大的对象以 id 充当哈希，见 content.load。
        let same = match (want, &old, &entry) {
            (None, None, _) => true,
            (Some(h), Some(b), Some(e)) => crate::util::sha1_hex(b) == h || e.oid == h,
            _ => false,
        };
        if !same {
            return Err(RpcError::new("fileChanged", "The staged content has been changed"));
        }
    }
    let bytes = content::encode_like(text, encoding, bom, eol, old.as_deref())?;
    let oid = index::write_blob(eng, &f.root, &f.path, bytes, None).await?;
    let mode = entry.map(|e| e.mode).unwrap_or_else(|| index::default_mode(&abs));
    index::update_index(eng, &f.root, &[index::IndexLine { mode, oid, path: f.path.clone() }]).await
}
