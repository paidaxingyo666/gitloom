//! 回滚：恢复到 HEAD。步骤与 IDEA 的 GitRollbackEnvironment 一致。
use super::status::{self, Change, Status};
use super::store::text_pair;
use super::tracker::{self, Block};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::modules::content;
use crate::types::{CommitItem, FileStatus, RootError};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub async fn run(eng: &Arc<Engine>, items: &[CommitItem], delete_added: bool) -> Result<Vec<RootError>> {
    let mut roots: Vec<PathBuf> = vec![];
    for it in items {
        crate::util::join_repo_path(&it.root, &it.path)?;
        if !roots.contains(&it.root) {
            roots.push(it.root.clone());
        }
    }
    let mut errors = vec![];
    for root in roots {
        let mine: Vec<&CommitItem> = items.iter().filter(|i| i.root == root).collect();
        rollback_root(eng, &root, &mine, delete_added, &mut errors).await?;
    }
    Ok(errors)
}

/// 找到条目对应的改动：可能用新路径，也可能用重命名前的路径引用。
pub fn find<'a>(changes: &'a [Change], path: &str, old: Option<&str>) -> Option<&'a Change> {
    let by = |p: &str| changes.iter().find(|c| c.change.path == p).or_else(|| changes.iter().find(|c| c.change.old_path.as_deref() == Some(p)));
    by(path).or_else(|| old.and_then(by))
}

async fn rollback_root(eng: &Arc<Engine>, root: &Path, items: &[&CommitItem], delete_added: bool, errors: &mut Vec<RootError>) -> Result<()> {
    let st: Status = status::read(eng, root, status::TRACKED).await?;
    let changes = status::local_changes(eng, root, &st).await?;
    // 部分回滚先全部算好再写，选择过期时不留下只回滚了一半的状态。
    let mut writes: Vec<(PathBuf, Vec<u8>)> = vec![];
    let mut partial_deleted = BTreeSet::new();
    let (mut unstage, mut restore, mut delete, mut untracked) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), vec![]);
    for it in items {
        let change = find(&changes, &it.path, it.old_path.as_deref());
        if let (Some(_), Some(c)) = (&it.selection, change.filter(|c| c.change.status == FileStatus::Deleted)) {
            partial_deleted.insert(c.change.path.clone());
        }
        if let Some(sel) = &it.selection {
            let pair = match change.filter(|c| !c.change.submodule && c.mode_work != status::SYMLINK_MODE) {
                Some(c) => text_pair(eng, root, c).await?.map(|p| (c, p)),
                None => None,
            };
            // 不能退化为整文件回滚，那会丢掉用户没有选中的改动。
            let Some((c, p)) = pair else {
                return Err(RpcError::new("notPartial", format!("{} can only be rolled back as a whole", it.path)));
            };
            crate::selection::check_fresh(sel, &p.work_raw)?;
            let blocks = known_blocks(eng, root, &c.change.path, &p.base.text, &p.work.text);
            let r = tracker::compose(crate::selection::split_lines(&p.base.text).len(), &blocks, sel, false);
            let abs = crate::util::join_repo_path(root, &c.change.path)?;
            writes.push((abs, content::compose_bytes(&p, &r.lines)?));
            continue;
        }
        if let Some(c) = change {
            let path = c.change.path.clone();
            match c.change.status {
                FileStatus::Added => {
                    if delete_added {
                        delete.insert(path.clone());
                    }
                    unstage.insert(path);
                }
                FileStatus::Renamed => {
                    unstage.insert(path.clone());
                    delete.insert(path);
                    restore.extend(c.change.old_path.clone());
                }
                _ => {
                    // “暂存重命名后又删掉”的文件，索引里还留着新路径。
                    let renamed = st.entries.iter().find(|e| e.orig.as_deref() == Some(path.as_str())).map(|e| e.path.clone());
                    unstage.extend(renamed);
                    restore.insert(path);
                }
            }
        } else if let Some(e) = st.entries.iter().find(|e| e.path == it.path) {
            // 冲突文件，或索引与工作区相互抵消、不作为改动展示的文件。
            if content::tree_entry(eng, root, "HEAD", &e.path).await?.is_some() {
                restore.insert(e.path.clone());
            } else {
                unstage.insert(e.path.clone());
            }
        } else if delete_added {
            untracked.push(it.path.clone());
        }
    }
    let removed: BTreeSet<String> = delete.iter().chain(&untracked).cloned().collect();
    let files = overwritten(eng, root, &st, &restore, &partial_deleted, &removed).await?;
    if !files.is_empty() {
        // 整个仓库都不动，避免留下只回滚了一部分的状态。
        let mut e = RootError::new(root, "Nothing was rolled back because these files would be overwritten").reason("wouldOverwrite");
        e.files = Some(files);
        errors.push(e);
        return Ok(());
    }
    for (abs, bytes) in writes {
        if let Err(e) = content::write_worktree(&abs, &bytes) {
            errors.push(RootError::new(root, format!("{}: {}", abs.display(), e.message)));
        }
    }
    let unstage: Vec<String> = unstage.into_iter().collect();
    if let Err(e) = status::run_on_paths_ok(eng, root, "rm", &["-q", "--ignore-unmatch", "--cached", "-f", "-r"], &unstage).await {
        errors.push(RootError::new(root, e.message));
        return Ok(());
    }
    // 重命名的新文件必须先删，仅大小写不同时它与旧文件是同一个文件。
    let mut failed = vec![];
    for f in delete.into_iter().chain(untracked) {
        let abs = crate::util::join_repo_path(root, &f)?;
        match std::fs::remove_file(&abs) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => failed.push((f, e.to_string())),
            _ => {}
        }
    }
    if !failed.is_empty() {
        let mut e = RootError::new(root, failed.iter().map(|(f, m)| format!("{f}: {m}")).collect::<Vec<_>>().join("\n")).reason("cannotDelete");
        e.files = Some(failed.into_iter().map(|x| x.0).collect());
        errors.push(e);
    }
    let restore: Vec<String> = restore.into_iter().collect();
    if let Err(e) = status::run_on_paths_ok(eng, root, "checkout", &["-q", "HEAD"], &restore).await {
        errors.push(RootError::new(root, e.message));
    }
    Ok(())
}

/// 列出的冲突文件数量上限，仅用于提示。
const LISTED: usize = 100;

/// 恢复这些路径会覆盖或删除、而用户并未要求丢弃的磁盘文件。
/// `git checkout HEAD -- 路径` 会强行清掉同名文件、挡路的上级文件和同名目录，因此必须先查。
async fn overwritten(eng: &Arc<Engine>, root: &Path, st: &Status, restore: &BTreeSet<String>, partial: &BTreeSet<String>, removed: &BTreeSet<String>) -> Result<Vec<String>> {
    let removed_lower: std::collections::HashMap<String, &String> = removed.iter().map(|f| (f.to_lowercase(), f)).collect();
    let goes = |p: &str| removed.contains(p) || removed_lower.get(&p.to_lowercase()).is_some_and(|f| crate::util::is_case_alias(root, p, f));
    let mut out = BTreeSet::new();
    // 不在索引中的同名文件：内容与 HEAD 一致就没有损失。
    let (mut same, mut oids) = (vec![], vec![]);
    for p in restore.union(partial) {
        let (abs, meta) = match place(root, p)? {
            Place::Free => continue,
            Place::Below(file) => {
                if !goes(&file) {
                    out.insert(file);
                }
                continue;
            }
            Place::Taken(abs, m) => (abs, m),
        };
        let own = st.entries.iter().find(|e| e.path == *p);
        let entry = own.or_else(|| st.entries.iter().find(|e| e.orig.as_deref() == Some(p.as_str())));
        if meta.is_dir() {
            if entry.is_some_and(|e| e.mode_head == status::SUBMODULE_MODE) {
                continue;
            }
            files_in(&abs, p, &goes, &mut out)?;
            continue;
        }
        let indexed = own.is_some_and(|e| e.x != 'D' || !matches!(e.y, '.' | 'D')) || (own.is_none() && entry.is_some_and(|e| e.y == 'R'));
        if indexed || goes(p) {
            continue;
        }
        match entry {
            Some(e) if meta.is_file() && !partial.contains(p) => {
                same.push(p.clone());
                oids.push(e.oid_head.as_str());
            }
            _ => {
                out.insert(p.clone());
            }
        }
    }
    out.extend(differing(eng, root, &same, &oids).await?);
    Ok(out.into_iter().take(LISTED).collect())
}

/// 磁盘内容与对应 blob 不同的文件。
async fn differing(eng: &Arc<Engine>, root: &Path, files: &[String], oids: &[&str]) -> Result<Vec<String>> {
    if files.is_empty() {
        return Ok(vec![]);
    }
    let outs = status::run_on_paths(eng, root, "hash-object", &[], files, true).await?;
    // 计算失败时（如 safecrlf 拒绝）后面的文件没有结果，按有差异处理。
    let text: String = outs.iter().map(|o| o.text()).collect();
    let mut got = text.lines();
    Ok(files.iter().zip(oids).filter(|(_, oid)| got.next() != Some(**oid)).map(|x| x.0.clone()).collect())
}

/// 要写回的路径在磁盘上的现状。
enum Place {
    Free,
    /// 上级位置被这个文件占着。
    Below(String),
    Taken(PathBuf, std::fs::Metadata),
}

fn place(root: &Path, p: &str) -> Result<Place> {
    let look = |rel: &str| {
        let abs = crate::util::join_repo_path(root, rel)?;
        match std::fs::symlink_metadata(&abs) {
            Ok(m) => Ok(Some((abs, m))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(RpcError::from(e)),
        }
    };
    for (i, _) in p.match_indices('/') {
        match look(&p[..i])? {
            Some((_, m)) if m.is_dir() => {}
            Some(_) => return Ok(Place::Below(p[..i].to_string())),
            None => return Ok(Place::Free),
        }
    }
    Ok(look(p)?.map_or(Place::Free, |(abs, m)| Place::Taken(abs, m)))
}

/// 恢复内容的来源。
#[derive(Clone, Copy)]
pub enum Source<'a> {
    Index,
    Tree(&'a str),
    /// 不查来源：每个路径都会被写入或删除，内容相同也算。
    Any,
}

/// 从 `source` 恢复 `paths` 会覆盖或删除、而用户并未同意丢弃的磁盘文件：未跟踪或被忽略的文件，
/// 以及（`tracked_too` 时）不在 `paths` 中的已跟踪文件。`git restore`、`git checkout -- 路径`、`git reset --hard`
/// 都会直接清掉它们，git 里没有副本，因此这类命令之前必须先查。
pub async fn endangered(eng: &Arc<Engine>, root: &Path, paths: &[String], source: Source<'_>, tracked_too: bool) -> Result<Vec<String>> {
    let o = crate::git::GitCmd::new(eng, root, "ls-files").arg("-z").silent().run_ok().await?;
    let index: HashSet<String> = crate::base::split_z(&o.stdout).into_iter().collect();
    let lower: once_cell::sync::OnceCell<HashMap<String, &String>> = Default::default();
    let tracked = |p: &str| {
        let by_case = || lower.get_or_init(|| index.iter().map(|f| (f.to_lowercase(), f)).collect());
        index.contains(p) || by_case().get(&p.to_lowercase()).is_some_and(|f| crate::util::is_case_alias(root, p, f))
    };
    let chosen: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let agreed = |p: &str| tracked(p) && (!tracked_too || chosen.contains(p));

    let mut risks: Vec<(&String, BTreeSet<String>, bool)> = vec![];
    for p in paths {
        let mut files = BTreeSet::new();
        let mut comparable = false;
        match place(root, p)? {
            Place::Free => {}
            Place::Below(f) => drop((!agreed(&f)).then(|| files.insert(f))),
            Place::Taken(abs, m) if m.is_dir() => files_in(&abs, p, &agreed, &mut files)?,
            Place::Taken(_, m) => {
                if !tracked(p) {
                    files.insert(p.clone());
                    comparable = m.is_file();
                }
            }
        }
        if !files.is_empty() {
            risks.push((p, files, comparable));
        }
    }
    if risks.is_empty() {
        return Ok(vec![]);
    }

    if let Source::Any = source {
        return Ok(risks.into_iter().flat_map(|r| r.1).collect::<BTreeSet<_>>().into_iter().take(LISTED).collect());
    }
    let suspects: Vec<String> = risks.iter().map(|r| r.0.clone()).collect();
    let (cmd, args): (&str, Vec<&str>) = match source {
        Source::Index => ("ls-files", vec!["-s", "-z"]),
        Source::Tree(t) => ("ls-tree", vec!["-z", "--full-tree", t]),
        Source::Any => unreachable!(),
    };
    let mut wanted: HashMap<String, (String, String)> = HashMap::new();
    for o in status::run_on_paths(eng, root, cmd, &args, &suspects, true).await? {
        if !o.ok() {
            return Err(o.to_error(cmd));
        }
        for e in crate::base::split_z(&o.stdout) {
            let Some((meta, path)) = e.split_once('\t') else { continue };
            let f: Vec<&str> = meta.split(' ').collect();
            // ls-tree 是“模式 类型 对象”，ls-files -s 是“模式 对象 stage”。
            let oid = if matches!(source, Source::Index) { f[1] } else { f[2] };
            if f[0] != "040000" {
                wanted.insert(path.to_string(), (f[0].to_string(), oid.to_string()));
            }
        }
    }
    let mut out = BTreeSet::new();
    let (mut same, mut oids) = (vec![], vec![]);
    for (p, files, comparable) in risks {
        match wanted.get(p) {
            // 子模块目录里的内容不会被改动。
            Some((mode, _)) if mode == status::SUBMODULE_MODE => {}
            Some((mode, oid)) if comparable && mode != status::SYMLINK_MODE => {
                same.push(p.clone());
                oids.push(oid.as_str());
            }
            Some(_) => out.extend(files),
            // 来源中没有该文件：只会删掉这个位置上已跟踪的内容。
            None => out.extend(files.into_iter().filter(|f| f.starts_with(&format!("{p}/")) && tracked(f))),
        }
    }
    out.extend(differing(eng, root, &same, &oids).await?);
    Ok(out.into_iter().take(LISTED).collect())
}

/// [`endangered`] 命中时的错误；此时什么都还没有改动。
pub fn would_overwrite(files: Vec<String>) -> RpcError {
    RpcError::new("wouldOverwrite", format!("Nothing was changed because these files would be overwritten:\n{}", files.join("\n"))).with(serde_json::json!({ "files": files }))
}

/// 目录中不会被本次回滚删除的文件。嵌套仓库整体算一项。
fn files_in(dir: &Path, rel: &str, goes: &impl Fn(&str) -> bool, out: &mut BTreeSet<String>) -> Result<()> {
    if dir.join(".git").symlink_metadata().is_ok() {
        out.insert(format!("{rel}/"));
        return Ok(());
    }
    for e in std::fs::read_dir(dir)? {
        if out.len() >= LISTED {
            break;
        }
        let e = e?;
        let rel = format!("{rel}/{}", e.file_name().to_string_lossy());
        if e.file_type()?.is_dir() {
            files_in(&e.path(), &rel, goes, out)?;
        } else if !goes(&rel) {
            out.insert(rel);
        }
    }
    Ok(())
}

/// 打开的项目里若有该文件的行跟踪，用其块划分；否则用标准差异。
fn known_blocks(eng: &Arc<Engine>, root: &Path, path: &str, base: &str, work: &str) -> Vec<Block> {
    let hit = eng.projects_of_root(root).iter().find_map(|p| super::store::tracked_blocks(p, root, path, base, work));
    hit.unwrap_or_else(|| tracker::whole(base, work, ""))
}
