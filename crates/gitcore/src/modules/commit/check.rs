//! 提交前检查。条件取自 IDEA 的 GitCheckinHandlerFactory 等；只返回事实，不做拦截。
use super::prepare::Config;
use super::{group, CommitOptions};
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::git::GitCmd;
use crate::modules::changes::status::{self, Opts};
use crate::modules::changes::store::{self, text_pair};
use crate::modules::changes::{find_change, tracker};
use crate::types::{CommitItem, FileId, FileStatus, LineRange, RepoState};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Serialize, PartialEq)]
pub struct LargeFile {
    #[serde(flatten)]
    file: FileId,
    size: u64,
}
#[derive(Debug, Serialize, PartialEq)]
pub struct TodoItem {
    #[serde(flatten)]
    file: FileId,
    line: usize,
    text: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Warning {
    NoIdentity { roots: Vec<PathBuf> },
    Crlf { files: Vec<FileId> },
    DetachedHead { root: PathBuf, rebasing: bool },
    LargeFiles { files: Vec<LargeFile>, limit_mb: u32 },
    BadFileNames { files: Vec<FileId> },
    ConflictMarkers { files: Vec<FileId> },
    UnresolvedConflicts { files: Vec<FileId> },
    Todo { items: Vec<TodoItem> },
    ExcludedFromMerge { files: Vec<FileId> },
    MultipleChangelists { ids: Vec<String> },
}

static TODO: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(?:todo|fixme)\b.*").unwrap());

pub async fn run(eng: &Arc<Engine>, p: &Arc<Project>, items: &[CommitItem], opts: &CommitOptions) -> Result<Vec<Warning>> {
    let cfg = eng.settings.get();
    let mut out = vec![];
    let (mut no_id, mut crlf, mut large, mut bad, mut markers, mut unresolved, mut todo, mut excluded) = (vec![], vec![], vec![], vec![], vec![], vec![], vec![], vec![]);
    for (root, items) in group(p, items) {
        let id = |f: &str| FileId { root: root.clone(), path: f.to_string() };
        let conf = Config::read(eng, &root).await?;
        if opts.author.is_none() && conf.identity().is_none() {
            no_id.push(root.clone());
        }
        let st = status::read(eng, &root, Opts { untracked: false, ignored: false, renames: true }).await?;
        unresolved.extend(st.entries.iter().filter(|e| e.unmerged).map(|e| id(&e.path)));
        let state = crate::base::repo_state(eng, &root).await?;
        if cfg.git.warn_about_detached_head && crate::base::current_branch(eng, &root).await?.is_none() {
            let rebasing = state == RepoState::Rebasing;
            // 交互式变基停在 edit 时提交是正常流程。
            let interactive = rebasing && crate::base::git_dir(&root)?.join("rebase-merge/interactive").exists();
            if !interactive {
                out.push(Warning::DetachedHead { root: root.clone(), rebasing });
            }
        }
        let changes = status::local_changes(eng, &root, &st).await?;
        if state == RepoState::Merging {
            let picked = |c: &status::Change| items.iter().any(|i| i.path == c.change.path || Some(&i.path) == c.change.old_path.as_ref());
            excluded.extend(changes.iter().filter(|c| !picked(c)).map(|c| id(&c.change.path)));
        }
        let lfs = conf.get("lfs.repositoryformatversion").is_some();
        let check_crlf = cfg.git.warn_about_crlf && !matches!(conf.get("core.autocrlf").map(|v| v.to_ascii_lowercase()).as_deref(), Some("true" | "input" | "yes" | "on" | "1"));
        let mut with_crlf = vec![];
        for it in items {
            let change = find_change(&changes, &it.path, it.old_path.as_deref());
            let status = change.map(|c| c.change.status);
            if status == Some(FileStatus::Deleted) || change.map(|c| c.change.submodule).unwrap_or(false) {
                continue;
            }
            let is_new = matches!(status, None | Some(FileStatus::Added | FileStatus::Renamed));
            if cfg.git.warn_about_bad_file_names && !cfg!(windows) && is_new && !valid_on_windows(&it.path) {
                bad.push(id(&it.path));
            }
            let abs = crate::util::join_repo_path(&root, &it.path)?;
            let Ok(meta) = std::fs::symlink_metadata(&abs) else { continue };
            if !meta.is_file() {
                continue;
            }
            if cfg.git.warn_about_large_files && !lfs && meta.len() > cfg.git.large_file_limit_mb as u64 * 1024 * 1024 {
                large.push(LargeFile { file: id(&it.path), size: meta.len() });
            }
            if meta.len() > crate::modules::content::MAX_TEXT {
                continue;
            }
            let bytes = std::fs::read(&abs)?;
            if crate::util::is_binary(&bytes) {
                continue;
            }
            if check_crlf && bytes.windows(2).any(|w| w == b"\r\n") {
                with_crlf.push(it.path.clone());
            }
            if cfg.commit.check_conflict_markers && has_markers(&crate::util::decode_text(&bytes).text) {
                markers.push(id(&it.path));
            }
            if cfg.commit.check_todo {
                let added = match change {
                    Some(c) => text_pair(eng, &root, c).await?.map(|p| (p.base.text, p.work.text)),
                    None => Some((String::new(), crate::util::decode_text(&bytes).text)),
                };
                if let Some((base, work)) = added {
                    let sel = it.selection.as_ref().map(|s| s.work.as_slice());
                    todo.extend(new_todos(&base, &work, sel).into_iter().map(|(line, text)| TodoItem { file: id(&it.path), line, text }));
                }
            }
        }
        crlf.extend(without_eol_attr(eng, &root, &with_crlf).await?.iter().map(|f| id(f)));
    }
    let lists = partial_lists(eng, p, items).await?;
    let mut push = |cond: bool, w: Warning| {
        if cond {
            out.push(w);
        }
    };
    push(!no_id.is_empty(), Warning::NoIdentity { roots: no_id });
    push(!unresolved.is_empty(), Warning::UnresolvedConflicts { files: unresolved });
    push(!excluded.is_empty(), Warning::ExcludedFromMerge { files: excluded });
    push(!markers.is_empty(), Warning::ConflictMarkers { files: markers });
    push(!crlf.is_empty(), Warning::Crlf { files: crlf });
    push(!large.is_empty(), Warning::LargeFiles { files: large, limit_mb: cfg.git.large_file_limit_mb });
    push(!bad.is_empty(), Warning::BadFileNames { files: bad });
    push(!lists.is_empty(), Warning::MultipleChangelists { ids: lists });
    push(!todo.is_empty(), Warning::Todo { items: todo });
    Ok(out)
}

/// 选择跨多个列表且至少一个没有完整选中时，返回这些列表。
async fn partial_lists(eng: &Arc<Engine>, p: &Arc<Project>, items: &[CommitItem]) -> Result<Vec<String>> {
    let snap = store::refresh(eng, p, false, false).await?;
    let mut touched = vec![];
    let mut incomplete = false;
    for l in snap.changelists.iter().filter(|l| !l.changes.is_empty()) {
        let (mut hit, mut full) = (false, true);
        for c in &l.changes {
            let it = items.iter().find(|i| i.root == c.root && (i.path == c.change.path || Some(&i.path) == c.change.old_path.as_ref()));
            let Some(it) = it else {
                full = false;
                continue;
            };
            let Some(sel) = &it.selection else {
                hit = true;
                continue;
            };
            let fb = store::file_blocks(eng, p, &FileId { root: c.root.clone(), path: c.change.path.clone() }, false).await?;
            let mine: Vec<_> = fb.blocks.into_iter().filter(|b| b.list == l.id).collect();
            let r = tracker::compose(mine.last().map(|b| b.base.1).unwrap_or(0), &mine, sel, true);
            hit |= r.any;
            full &= r.remaining.is_empty();
        }
        if hit {
            touched.push(l.id.clone());
            incomplete |= !full;
        }
    }
    Ok(if touched.len() > 1 && incomplete { touched } else { vec![] })
}

/// 既没设 `text` 也没设 `crlf` 属性的文件才需要警告。
async fn without_eol_attr(eng: &Arc<Engine>, root: &Path, files: &[String]) -> Result<Vec<String>> {
    if files.is_empty() {
        return Ok(vec![]);
    }
    let input: Vec<u8> = files.iter().flat_map(|f| [f.as_bytes(), b"\0"].concat()).collect();
    let o = GitCmd::new(eng, root, "check-attr").args(["-z", "--stdin", "text", "crlf"]).stdin(input).silent().run_ok().await?;
    let toks: Vec<String> = crate::base::split_z(&o.stdout);
    let set: Vec<&str> = toks.chunks(3).filter(|t| t.len() == 3 && t[2] != "unspecified").map(|t| t[0].as_str()).collect();
    Ok(files.iter().filter(|f| !set.contains(&f.as_str())).cloned().collect())
}

pub fn valid_on_windows(path: &str) -> bool {
    path.split('/').all(|seg| {
        let stem = seg.split('.').next().unwrap_or("").to_ascii_uppercase();
        let numbered = |p: &str| stem.strip_prefix(p).map(|d| d.len() == 1 && matches!(d.as_bytes()[0], b'1'..=b'9')).unwrap_or(false);
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered("COM") || numbered("LPT");
        !reserved && !seg.chars().any(|c| (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*'))
    })
}

/// 依次出现三种标记才算，避免把 Markdown 的 `=======` 误判为冲突。
fn has_markers(t: &str) -> bool {
    let mut stage = 0;
    for l in t.split('\n') {
        match stage {
            0 if l.starts_with("<<<<<<< ") => stage = 1,
            1 if l == "=======" => stage = 2,
            2 if l.starts_with(">>>>>>> ") => return true,
            _ => {}
        }
    }
    false
}

/// 本次新增行中的 TODO / FIXME，行号从 1 开始。
fn new_todos(base: &str, work: &str, sel: Option<&[LineRange]>) -> Vec<(usize, String)> {
    let lines = crate::selection::split_lines(work);
    let picked = |i: usize| sel.map(|s| s.iter().any(|r| r.0 <= i && i < r.1)).unwrap_or(true);
    crate::modules::diff::line_hunks(base, work)
        .into_iter()
        .flat_map(|(_, w)| w.0..w.1)
        .filter(|i| picked(*i))
        .filter_map(|i| TODO.find(lines[i]).map(|m| (i + 1, m.as_str().trim().to_string())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_names() {
        for ok in ["a/b.txt", "com10", "中文 名", "console.log", ".gitignore"] {
            assert!(valid_on_windows(ok), "{ok}");
        }
        for bad in ["aux.c", "x/NUL", "com1.txt", "a:b", "q\"q", "a\\b", "t?"] {
            assert!(!valid_on_windows(bad), "{bad}");
        }
    }

    #[test]
    fn markers_and_todos() {
        assert!(has_markers("a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n"));
        assert!(!has_markers("Title\n=======\ntext\n"));
        assert_eq!(new_todos("a // TODO old\n", "a // TODO old\nb // todo: new\nfixmes\n", None), vec![(2, "todo: new".to_string())]);
        assert!(new_todos("", "TODO", Some(&[])).is_empty());
    }
}
