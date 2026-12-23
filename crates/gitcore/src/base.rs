//! 公共 git 语义：仓库状态、引用解析、变更列表解析、错误分类。
//! 各功能模块应复用这里的函数，不要各自重新解析同样的输出。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::types::*;
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// 拒绝以 `-` 开头等可能被 git 当成选项的引用、URL、远程名。所有来自前端的 rev/ref/url 都要先过这里。
pub fn check_ref(s: &str) -> Result<&str> {
    if s.is_empty() || s.starts_with('-') || s.contains(['\0', '\n', '\r']) {
        return Err(RpcError::invalid(format!("Invalid reference: {s:?}")));
    }
    Ok(s)
}

/// 当前工作树的 git 目录（工作树、子模块时为 `.git` 文件指向的目录）。
pub fn git_dir(root: &Path) -> Result<PathBuf> {
    let dot = root.join(".git");
    if dot.is_dir() {
        return Ok(dot);
    }
    if let Ok(s) = std::fs::read_to_string(&dot) {
        if let Some(p) = s.trim().strip_prefix("gitdir:") {
            return Ok(absolutize(root, p.trim()));
        }
    }
    if root.join("HEAD").is_file() && root.join("objects").is_dir() {
        return Ok(root.to_path_buf());
    }
    Err(RpcError::not_found(format!("Not a git repository: {}", root.display())))
}

/// 多工作树共享的 git 目录（refs、config、objects 所在）。
pub fn common_dir(root: &Path) -> Result<PathBuf> {
    let g = git_dir(root)?;
    match std::fs::read_to_string(g.join("commondir")) {
        Ok(s) => Ok(absolutize(&g, s.trim())),
        Err(_) => Ok(g),
    }
}

fn absolutize(base: &Path, p: &str) -> PathBuf {
    let p = Path::new(p);
    let joined = if p.is_absolute() { p.to_path_buf() } else { base.join(p) };
    // 只做词法归一，避免 Windows 上 canonicalize 产生 \\?\ 前缀。
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

pub async fn rev_parse(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<Option<String>> {
    check_ref(rev)?;
    let o = GitCmd::new(eng, root, "rev-parse").args(["--verify", "--quiet"]).arg(format!("{rev}^{{commit}}")).silent().run().await?;
    Ok(if o.ok() { Some(o.text().trim().to_string()).filter(|s| !s.is_empty()) } else { None })
}

pub async fn head(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    rev_parse(eng, root, "HEAD").await
}

/// 当前分支短名；游离状态为 None。
pub async fn current_branch(eng: &Arc<Engine>, root: &Path) -> Result<Option<String>> {
    if let Ok(s) = std::fs::read_to_string(git_dir(root)?.join("HEAD")) {
        let s = s.trim();
        if let Some(b) = s.strip_prefix("ref: refs/heads/") {
            // reftable 仓库的 HEAD 文件是占位内容 `.invalid`，需要问 git。
            if b != ".invalid" {
                return Ok(Some(b.to_string()));
            }
        } else if !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(None);
        }
    }
    let o = GitCmd::new(eng, root, "symbolic-ref").args(["-q", "--short", "HEAD"]).silent().run().await?;
    Ok(if o.ok() { Some(o.text().trim().to_string()) } else { None })
}

pub async fn previous_head(eng: &Arc<Engine>, root: &Path) -> Result<PreviousHead> {
    Ok(PreviousHead { root: root.to_path_buf(), branch: current_branch(eng, root).await?, hash: head(eng, root).await? })
}

/// 通过 git 目录中的标记文件判断进行中的操作。
pub async fn repo_state(eng: &Arc<Engine>, root: &Path) -> Result<RepoState> {
    let g = git_dir(root)?;
    let has = |n: &str| g.join(n).exists();
    Ok(if has("rebase-merge") {
        RepoState::Rebasing
    } else if has("rebase-apply") {
        if has("rebase-apply/applying") { RepoState::Applying } else { RepoState::Rebasing }
    } else if has("MERGE_HEAD") {
        RepoState::Merging
    } else if has("CHERRY_PICK_HEAD") {
        RepoState::CherryPicking
    } else if has("REVERT_HEAD") {
        RepoState::Reverting
    } else if has("BISECT_LOG") {
        RepoState::Bisecting
    } else if current_branch(eng, root).await?.is_none() {
        RepoState::Detached
    } else {
        RepoState::Normal
    })
}

/// 未解决冲突的文件（去重）。
pub async fn unmerged_files(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "ls-files").args(["-u", "-z"]).silent().run_ok().await?;
    let mut v: Vec<String> = vec![];
    for e in split_z(&o.stdout) {
        if let Some((_, p)) = e.split_once('\t') {
            if v.last().map(|l| l != p).unwrap_or(true) {
                v.push(p.to_string());
            }
        }
    }
    Ok(v)
}

/// 已跟踪文件是否有未提交改动（含暂存区），不看未版本文件。
pub async fn has_local_changes(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let o = GitCmd::new(eng, root, "status").args(["--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty"]).silent().run_ok().await?;
    Ok(!o.stdout.is_empty())
}

/// 按 NUL 切分输出。
pub fn split_z(b: &[u8]) -> Vec<String> {
    b.split(|c| *c == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect()
}

fn status_of(c: &str) -> FileStatus {
    match c.as_bytes().first() {
        Some(b'A') => FileStatus::Added,
        Some(b'D') => FileStatus::Deleted,
        Some(b'R') => FileStatus::Renamed,
        Some(b'C') => FileStatus::Copied,
        Some(b'T') => FileStatus::TypeChanged,
        Some(b'U') => FileStatus::Conflict,
        _ => FileStatus::Modified,
    }
}

/// 解析 `--name-status -z` 的输出（可直接用于 diff / diff-tree / show --format=）。
pub fn parse_name_status(b: &[u8]) -> Vec<FileChange> {
    let mut out = vec![];
    let mut it = split_z(b).into_iter();
    while let Some(code) = it.next() {
        let code = code.trim_start_matches('\n').to_string();
        let st = status_of(&code);
        let Some(first) = it.next() else { break };
        let mut c = FileChange::new(first, st);
        if matches!(st, FileStatus::Renamed | FileStatus::Copied) {
            let Some(new) = it.next() else { break };
            c.old_path = Some(std::mem::replace(&mut c.path, new));
        }
        out.push(c);
    }
    out
}

/// 解析 `--raw --numstat -z` 组合输出，得到状态、子模块标记与增删行数。
pub fn parse_raw_numstat(b: &[u8]) -> Vec<FileChange> {
    let toks = split_z(b);
    let mut out: Vec<FileChange> = vec![];
    let mut i = 0;
    while i < toks.len() {
        let t = toks[i].trim_start_matches('\n');
        if let Some(rest) = t.strip_prefix(':') {
            let f: Vec<&str> = rest.split(' ').collect();
            let code = f.last().copied().unwrap_or("M");
            let st = status_of(code);
            let Some(p) = toks.get(i + 1) else { break };
            let mut c = FileChange::new(p.clone(), st);
            c.submodule = f.iter().take(2).any(|m| *m == "160000");
            i += 2;
            if matches!(st, FileStatus::Renamed | FileStatus::Copied) {
                let Some(new) = toks.get(i) else { break };
                c.old_path = Some(std::mem::replace(&mut c.path, new.clone()));
                c.similarity = code[1..].parse().ok();
                i += 1;
            }
            out.push(c);
        } else {
            // numstat: "add\tdel\tpath"；重命名时 path 为空，后跟两个独立条目。
            let mut f = t.splitn(3, '\t');
            let (a, d, p) = (f.next().unwrap_or(""), f.next().unwrap_or(""), f.next().unwrap_or(""));
            let path = if p.is_empty() {
                i += 2;
                toks.get(i).cloned().unwrap_or_default()
            } else {
                p.to_string()
            };
            i += 1;
            if let Some(c) = out.iter_mut().find(|c| c.path == path) {
                c.additions = a.parse().ok();
                c.deletions = d.parse().ok();
            }
        }
    }
    out
}

/// 供 `--format=` 使用的提交字段，配合 [`parse_log_record`]。记录以 `\x01` 起始、字段以 `\0` 分隔。
/// 调用处必须同时传 `-z` 以外的默认换行分隔，或用 [`parse_log`] 整体解析。
pub const LOG_FORMAT: &str = "%x01%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s%x00";

/// 解析一条由 [`LOG_FORMAT`] 产生的记录（不含起始 `\x01`）。返回提交与记录后面的剩余字节。
pub fn parse_log_record<'a>(root: &Path, rec: &'a [u8]) -> Option<(LogCommit, &'a [u8])> {
    let mut rest = rec;
    let mut f: Vec<String> = Vec::with_capacity(9);
    for _ in 0..9 {
        let i = rest.iter().position(|b| *b == 0)?;
        f.push(String::from_utf8_lossy(&rest[..i]).into_owned());
        rest = &rest[i + 1..];
    }
    let ms = |s: &str| s.parse::<i64>().unwrap_or(0) * 1000;
    let mut it = f.into_iter();
    let mut n = || it.next().unwrap_or_default();
    let hash = n();
    let parents = n().split_whitespace().map(|s| s.to_string()).collect();
    let author = Person { name: n(), email: n() };
    let author_time = ms(&n());
    let committer = Person { name: n(), email: n() };
    let commit_time = ms(&n());
    let subject = n();
    Some((LogCommit { root: root.to_path_buf(), hash, parents, subject, author, author_time, committer, commit_time }, rest))
}

/// 解析 `git log --format=LOG_FORMAT` 的完整输出。
pub fn parse_log(root: &Path, out: &[u8]) -> Vec<LogCommit> {
    out.split(|b| *b == 1).filter(|r| !r.is_empty()).filter_map(|r| parse_log_record(root, r).map(|x| x.0)).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    /// 本地改动会被覆盖。
    LocalChanges(Vec<String>),
    /// 未版本文件会被覆盖。
    Untracked(Vec<String>),
    /// 存在未合并文件，操作被拒绝。
    Unmerged,
    InvalidRef,
    NotFullyMerged,
    MergeConflict,
    UpToDate,
    Other,
}

macro_rules! re {
    ($n:ident, $s:expr) => {
        static $n: Lazy<Regex> = Lazy::new(|| Regex::new($s).unwrap());
    };
}
re!(LOCAL_OLD, r"(?:You have local changes to '(.*)'; cannot switch branches|Your local changes to '(.*)' would be overwritten by merge|Entry '(.*)' not uptodate\. Cannot merge|Entry '(.*)' would be overwritten by merge)");
re!(UNTRACKED_OLD, r"Untracked working tree file '(.*)' would be overwritten by");

/// 识别 git 失败原因，规则取自 IDEA 的 *Detector 类。
pub fn classify(out: &GitOutput) -> Failure {
    let stdout = out.text();
    for stream in [out.stderr.as_str(), stdout.as_str()] {
        if let Some(f) = block(stream, "Your local changes to the following files would be overwritten by", "commit your changes or stash them before", &LOCAL_OLD) {
            return Failure::LocalChanges(f);
        }
        if let Some(f) = block(stream, "The following untracked working tree files would be overwritten by", "Please move or remove them before", &UNTRACKED_OLD) {
            return Failure::Untracked(f);
        }
    }
    let t = out.all_text().to_lowercase();
    if t.contains("you need to resolve your current index first") || t.contains("is not possible because you have unmerged files") {
        Failure::Unmerged
    } else if t.contains("is not fully merged") {
        Failure::NotFullyMerged
    } else if t.contains("automatic merge failed; fix conflicts") {
        Failure::MergeConflict
    } else if t.contains("invalid reference:") || t.contains("did not match any file(s) known to git") {
        Failure::InvalidRef
    } else if t.contains("already up-to-date") || t.contains("already up to date") {
        Failure::UpToDate
    } else {
        Failure::Other
    }
}

fn block(text: &str, start: &str, end: &str, old: &Regex) -> Option<Vec<String>> {
    let mut files = vec![];
    let mut inside = false;
    let mut found = false;
    for l in text.lines() {
        if l.contains(start) {
            inside = true;
            found = true;
        } else if inside {
            if l.contains(end) || (l.contains("Merge with strategy") && l.contains("failed")) || l.contains("No merge strategy handled the merge") {
                inside = false;
            } else if l.starts_with(['\t', ' ']) {
                files.push(l.trim().to_string());
            } else {
                inside = false;
            }
        } else if let Some(c) = old.captures(l) {
            if let Some(m) = c.iter().skip(1).flatten().next() {
                files.push(m.as_str().to_string());
                found = true;
            }
        }
    }
    if let [only] = files.as_slice() {
        // 某些 git 版本把多个文件写在同一行（两个空格开头、空格分隔）。
        if text.lines().any(|l| l.starts_with("  ") && !l.starts_with("   ") && l.trim() == only) && only.contains(' ') {
            files = only.split(' ').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        }
    }
    found.then_some(files)
}

/// 受保护分支匹配：设置里的每项都是整串匹配的正则；`name` 不含远程前缀。
pub fn is_protected(eng: &Engine, name: &str) -> bool {
    eng.settings.get().git.protected_branches.iter().any(|p| Regex::new(&format!("^(?:{p})$")).map(|r| r.is_match(name)).unwrap_or(p == name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn out(stderr: &str) -> GitOutput {
        GitOutput { code: 1, stdout: vec![], stderr: stderr.into() }
    }

    #[test]
    fn classifies_overwrites() {
        let e = "error: Your local changes to the following files would be overwritten by checkout:\n\ta b.txt\n\tdir/中文.txt\nPlease commit your changes or stash them before you switch branches.\nAborting\n";
        assert_eq!(classify(&out(e)), Failure::LocalChanges(vec!["a b.txt".into(), "dir/中文.txt".into()]));
        let e = "error: The following untracked working tree files would be overwritten by merge:\n\tx\nPlease move or remove them before you merge.\n";
        assert_eq!(classify(&out(e)), Failure::Untracked(vec!["x".into()]));
        assert_eq!(classify(&out("error: the branch 'x' is not fully merged.")), Failure::NotFullyMerged);
        assert_eq!(classify(&out("fatal: boom")), Failure::Other);
    }

    /// 逐项触发真实 git 的各种失败，确认按输出能认出来。变基停止的原因由仓库状态判断，见 tests/rewrite.rs。
    #[test]
    fn classifies_real_git_output() {
        let d = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let o = std::process::Command::new("git")
                .args(["-c", "user.name=T", "-c", "user.email=t@e.x", "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false"])
                .args(args)
                .current_dir(d.path())
                .env("LC_ALL", "en_US.UTF-8")
                .env("LANGUAGE", "en_US:en")
                .env("GIT_CONFIG_GLOBAL", d.path().join("none"))
                .env("GIT_EDITOR", ":")
                .output()
                .unwrap();
            GitOutput { code: o.status.code().unwrap_or(-1), stdout: o.stdout, stderr: String::from_utf8_lossy(&o.stderr).into_owned() }
        };
        let kind = |args: &[&str]| classify(&git(args));
        let write = |f: &str, t: &str| std::fs::write(d.path().join(f), t).unwrap();
        let commit = |f: &str, t: &str| {
            write(f, t);
            git(&["add", f]);
            assert!(git(&["commit", "-qm", f]).ok());
        };
        git(&["init", "-q", "-b", "main"]);
        commit("a b", "1\n");
        commit("c", "1\n");
        git(&["checkout", "-qb", "side"]);
        write("c", "side\n");
        commit("a b", "side\n");
        git(&["commit", "-qam", "c"]);
        commit("new 文件", "side\n");
        git(&["config", "core.quotepath", "false"]);
        git(&["checkout", "-q", "main"]);
        assert_eq!(kind(&["merge", "main"]), Failure::UpToDate);
        assert_eq!(kind(&["branch", "-d", "side"]), Failure::NotFullyMerged);
        // 本地改动、未跟踪文件会被覆盖。
        write("a b", "local\n");
        write("c", "local\n");
        let files = || Failure::LocalChanges(vec!["a b".into(), "c".into()]);
        for args in [["checkout", "side"], ["merge", "side"]] {
            assert_eq!(kind(&args), files(), "{args:?}");
        }
        assert!(matches!(kind(&["reset", "--keep", "side"]), Failure::LocalChanges(f) if f == ["a b"]));
        assert!(git(&["rebase", "side"]).stderr.contains("You have unstaged changes"));
        git(&["add", "."]);
        assert!(git(&["rebase", "side"]).stderr.contains("Your index contains uncommitted changes"));
        git(&["reset", "-q", "--hard"]);
        write("new 文件", "local\n");
        for args in [["checkout", "side"], ["merge", "side"]] {
            assert_eq!(kind(&args), Failure::Untracked(vec!["new 文件".into()]), "{args:?}");
        }
        std::fs::remove_file(d.path().join("new 文件")).unwrap();
        // 冲突，以及有未合并文件时拒绝继续。
        commit("c", "main\n");
        assert_eq!(kind(&["merge", "side"]), Failure::MergeConflict);
        assert_eq!(kind(&["checkout", "side"]), Failure::Unmerged);
        assert_eq!(kind(&["merge", "side"]), Failure::Unmerged);
        git(&["merge", "--abort"]);
        assert!(git(&["cherry-pick", "side~1"]).stderr.to_lowercase().contains("after resolving the conflicts"));
        git(&["cherry-pick", "--abort"]);
        let o = git(&["rebase", "side"]);
        assert!(!o.ok() && o.all_text().contains("Merge conflict in") && o.stderr.contains("could not apply"));
        assert!(git(&["rebase", "--continue"]).all_text().contains("must edit all merge conflicts"));
        git(&["rebase", "--abort"]);
        // 取回贮藏时的两种冲突。
        write("c", "stashed\n");
        git(&["add", "c"]);
        git(&["stash"]);
        commit("c", "again\n");
        assert!(git(&["stash", "apply", "--index"]).stderr.contains("onflicts in index"));
        assert!(git(&["stash", "apply"]).all_text().contains("CONFLICT (content)"));
    }

    #[test]
    fn parses_changes() {
        let v = parse_name_status(b"M\0a\0R100\0old\0new\0D\0z\0");
        assert_eq!(v[1].old_path.as_deref(), Some("old"));
        assert_eq!((v[1].path.as_str(), v[2].status), ("new", FileStatus::Deleted));
        let v = parse_raw_numstat(b":100644 100644 aaa bbb M\0a\0:100644 100644 a b R090\0old\0new\0:000000 160000 0 1 A\0sub\x003\t1\ta\x005\t0\t\0old\0new\x001\t0\tsub\0");
        assert_eq!((v[0].additions, v[0].deletions), (Some(3), Some(1)));
        assert_eq!((v[1].path.as_str(), v[1].additions), ("new", Some(5)));
        assert!(v[2].submodule);
    }

    #[test]
    fn rejects_option_like_refs() {
        assert!(check_ref("--upload-pack=x").is_err());
        assert!(check_ref("feature/x").is_ok());
    }
}
