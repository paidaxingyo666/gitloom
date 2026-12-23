//! `git status --porcelain=v2 -z` 的读取与解析，以及“相对 HEAD 的改动”合并规则。
use crate::engine::Engine;
use crate::error::Result;
use crate::git::{GitCmd, GitOutput};
use crate::types::{FileChange, FileStatus};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

pub const NULL_MODE: &str = "000000";
pub const SUBMODULE_MODE: &str = "160000";
pub const SYMLINK_MODE: &str = "120000";

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    /// 索引相对 HEAD、工作区相对索引的状态，`.` 表示无变化。
    pub x: char,
    pub y: char,
    pub sub: String,
    pub mode_head: String,
    pub mode_index: String,
    pub mode_work: String,
    pub oid_head: String,
    pub oid_index: String,
    pub path: String,
    pub orig: Option<String>,
    pub unmerged: bool,
}

impl Entry {
    pub fn is_submodule(&self) -> bool {
        self.sub.starts_with('S')
    }
    /// 子模块内部有未提交内容但指针没变：父仓库无从提交，改动显示在子模块自己的根下。
    fn only_dirty_submodule(&self) -> bool {
        self.is_submodule() && self.x == '.' && self.sub.as_bytes().get(1) != Some(&b'C')
    }
    pub fn intent_to_add(&self) -> bool {
        self.x == '.' && self.y == 'A'
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Status {
    pub entries: Vec<Entry>,
    pub untracked: Vec<String>,
    pub ignored: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct Opts {
    pub untracked: bool,
    pub ignored: bool,
    pub renames: bool,
}
pub const TRACKED: Opts = Opts { untracked: false, ignored: false, renames: true };

pub async fn read(eng: &Arc<Engine>, root: &Path, o: Opts) -> Result<Status> {
    let out = GitCmd::new(eng, root, "status")
        .args(["--porcelain=v2", "-z"])
        .arg(if o.renames { "--find-renames" } else { "--no-renames" })
        .arg(if o.untracked { "--untracked-files=all" } else { "--untracked-files=no" })
        .arg(if o.ignored { "--ignored=matching" } else { "--ignored=no" })
        .silent()
        .run_ok()
        .await?;
    Ok(parse(&out.stdout))
}

pub fn parse(b: &[u8]) -> Status {
    let mut st = Status::default();
    let toks = crate::base::split_z(b);
    let mut it = toks.iter();
    while let Some(t) = it.next() {
        // fsmonitor 的启动提示可能混在 stdout 开头。
        let t = match t.split_once('\n') {
            Some((l, rest)) if l.starts_with("starting fsmonitor-daemon in ") => rest,
            _ => t.as_str(),
        };
        let Some((kind, rest)) = t.split_once(' ') else { continue };
        let fields = match kind {
            "?" => {
                st.untracked.push(rest.to_string());
                continue;
            }
            "!" => {
                st.ignored.push(rest.to_string());
                continue;
            }
            "1" => 8,
            "2" => 9,
            "u" => 10,
            _ => continue,
        };
        let f: Vec<&str> = rest.splitn(fields, ' ').collect();
        if f.len() < fields {
            continue;
        }
        let mut xy = f[0].chars();
        let (x, y) = (xy.next().unwrap_or('.'), xy.next().unwrap_or('.'));
        let unmerged = kind == "u";
        st.entries.push(Entry {
            x,
            y,
            sub: f[1].into(),
            mode_head: f[2].into(),
            mode_index: f[3].into(),
            mode_work: if unmerged { f[5] } else { f[4] }.into(),
            oid_head: if unmerged { f[6] } else { f[5] }.into(),
            oid_index: if unmerged { f[7] } else { f[6] }.into(),
            path: f[fields - 1].into(),
            orig: if kind == "2" { it.next().cloned() } else { None },
            unmerged,
        });
    }
    st
}

/// 一处相对 HEAD 的改动，附带读取基准内容所需的信息。
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub change: FileChange,
    pub oid_head: String,
    pub mode_index: String,
    pub mode_work: String,
}

impl Change {
    /// 前后版本都存在的普通文件：只有这类文件支持按块归属。
    pub fn trackable(&self) -> bool {
        matches!(self.change.status, FileStatus::Modified | FileStatus::Renamed)
            && !self.change.submodule
            && self.mode_index != SYMLINK_MODE
            && self.mode_work != SYMLINK_MODE
    }
}

/// 索引与工作区状态合并成一条相对 HEAD 的状态。None 表示不显示。
fn combine(e: &Entry) -> Option<FileStatus> {
    use FileStatus::*;
    if e.unmerged || e.only_dirty_submodule() {
        return None;
    }
    let in_head = e.mode_head != NULL_MODE;
    match (e.x, e.y) {
        ('.', 'M') => Some(Modified),
        ('.', 'T') => Some(TypeChanged),
        ('.', 'D') => in_head.then_some(Deleted),
        ('.', 'A' | 'C') => Some(Added),
        ('.', 'R') => Some(Renamed),
        ('M', 'D') | ('T', 'D') | ('D', '.') | ('R', 'D') => Some(Deleted),
        ('M', _) => Some(Modified),
        ('T', _) => Some(TypeChanged),
        ('A' | 'C', 'D') => None,
        ('A' | 'C', _) => Some(Added),
        ('D', _) => Some(Modified),
        ('R', _) => Some(Renamed),
        _ => None,
    }
}

/// 相对 HEAD 的改动列表（不含冲突文件）。
pub async fn local_changes(eng: &Arc<Engine>, root: &Path, st: &Status) -> Result<Vec<Change>> {
    // 索引和工作区都改过时，工作区可能已改回 HEAD 的内容，此时不算改动。
    let both: Vec<String> = st.entries.iter().filter(|e| !e.unmerged && matches!(e.x, 'M' | 'T') && matches!(e.y, 'M' | 'T')).map(|e| e.path.clone()).collect();
    let mut differ: HashSet<String> = HashSet::new();
    if !both.is_empty() {
        for o in run_on_paths(eng, root, "diff", &["HEAD", "--name-only", "-z", "--no-renames", "--no-ext-diff"], &both, true).await? {
            if !o.ok() {
                return Err(o.to_error("diff"));
            }
            differ.extend(crate::base::split_z(&o.stdout));
        }
    }
    let both: HashSet<&String> = both.iter().collect();
    let mut out = vec![];
    for e in &st.entries {
        let Some(status) = combine(e) else { continue };
        if both.contains(&e.path) && !differ.contains(&e.path) {
            continue;
        }
        let mut c = FileChange::new(e.path.clone(), status);
        c.submodule = e.is_submodule();
        match (status, e.x, &e.orig) {
            (FileStatus::Renamed, _, o) => c.old_path = o.clone(),
            (FileStatus::Deleted, 'R', Some(o)) => c.path = o.clone(),
            _ => {}
        }
        out.push(Change { change: c, oid_head: e.oid_head.clone(), mode_index: e.mode_index.clone(), mode_work: e.mode_work.clone() });
    }
    out.sort_by(|a, b| a.change.path.cmp(&b.change.path));
    Ok(out)
}

/// 对大量路径分批执行同一命令。路径按字面处理，文件名里的 `*`、`[`、`:` 不会被当作模式。
/// 返回每批的输出；某批失败后不再继续。
pub async fn run_on_paths(eng: &Arc<Engine>, root: &Path, command: &str, args: &[&str], paths: &[String], silent: bool) -> Result<Vec<GitOutput>> {
    run_batched(|| GitCmd::new(eng, root, command).args(args.iter().copied()), paths, silent).await
}

/// 同 [`run_on_paths`]，命令由调用者构造（例如使用另一个索引文件）。
pub async fn run_batched(cmd: impl Fn() -> GitCmd, paths: &[String], silent: bool) -> Result<Vec<GitOutput>> {
    let mut outs = vec![];
    for b in crate::util::batches(paths, String::len) {
        let mut c = cmd().paths(b.iter().cloned()).env("GIT_LITERAL_PATHSPECS", "1");
        if silent {
            c = c.silent();
        }
        let o = c.run().await?;
        let ok = o.ok();
        outs.push(o);
        if !ok {
            break;
        }
    }
    Ok(outs)
}

/// 同 [`run_on_paths`]，任一批失败即返回 git 错误。
pub async fn run_on_paths_ok(eng: &Arc<Engine>, root: &Path, command: &str, args: &[&str], paths: &[String]) -> Result<()> {
    match run_on_paths(eng, root, command, args, paths, false).await?.last() {
        Some(o) if !o.ok() => Err(o.to_error(command)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(x: char, y: char) -> Entry {
        let head = if x == 'A' || (x == '.' && y == 'A') { NULL_MODE } else { "100644" };
        Entry { x, y, sub: "N...".into(), mode_head: head.into(), mode_index: "100644".into(), mode_work: "100644".into(), oid_head: "a".into(), oid_index: "b".into(), path: "p".into(), orig: None, unmerged: false }
    }

    #[test]
    fn combines_like_idea() {
        use FileStatus::*;
        for (xy, want) in [
            (".M", Some(Modified)), (".T", Some(TypeChanged)), (".D", Some(Deleted)), (".A", Some(Added)), (".R", Some(Renamed)),
            ("M.", Some(Modified)), ("MM", Some(Modified)), ("MT", Some(Modified)), ("MD", Some(Deleted)),
            ("A.", Some(Added)), ("AM", Some(Added)), ("AT", Some(Added)), ("AD", None),
            ("D.", Some(Deleted)), ("DA", Some(Modified)),
            ("R.", Some(Renamed)), ("RM", Some(Renamed)), ("RT", Some(Renamed)), ("RD", Some(Deleted)),
            ("T.", Some(TypeChanged)), ("TM", Some(TypeChanged)), ("TT", Some(TypeChanged)), ("TD", Some(Deleted)),
        ] {
            let c: Vec<char> = xy.chars().collect();
            assert_eq!(combine(&entry(c[0], c[1])), want, "{xy}");
        }
    }

    #[test]
    fn parses_porcelain_v2() {
        let s = "1 .M N... 100644 100644 100644 aa bb 带 空格\"x\0\
                 2 R. N... 100644 100644 100644 aa aa R100 new name\0old name\0\
                 u UD N... 100644 100644 000000 100644 1 2 3 conf lict\0\
                 1 .M S.M. 160000 160000 160000 c c sub\0? a b\0! ig/\0";
        let st = parse(s.as_bytes());
        assert_eq!(st.entries[0].path, "带 空格\"x");
        assert_eq!((st.entries[1].path.as_str(), st.entries[1].orig.as_deref()), ("new name", Some("old name")));
        assert!(st.entries[2].unmerged && st.entries[2].path == "conf lict");
        assert_eq!(combine(&st.entries[3]), None);
        assert_eq!((st.untracked, st.ignored), (vec!["a b".to_string()], vec!["ig/".to_string()]));
    }
}
