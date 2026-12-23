//! 仓库根发现：自身、向上找父级、向下有限深度扫描、子模块递归，最后逐个向 git 求证。
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use super::trust::{self, Untrusted};
use crate::modules::repo::read::gitmodules;
use crate::task;
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

const MAX_DEPTH: usize = 4;
/// 误把主目录之类的巨大目录当项目打开时，扫描不能无限进行。
const MAX_ENTRIES: usize = 400_000;
const MAX_SCAN: Duration = Duration::from_secs(10);
const SKIP_DIRS: [&str; 8] = [".git", "node_modules", "bower_components", ".venv", "__pycache__", ".gradle", ".hg", ".svn"];

/// 某个候选根向 git 求证的结果。
#[derive(Debug, Clone, PartialEq)]
pub enum RootCheck {
    Valid,
    /// 所有者不可信；附带 git 建议写入 safe.directory 的路径原文。
    Dubious(String),
    /// 仓库配置会执行命令，用户尚未确认；尚未对它运行过 git。
    Untrusted(Vec<Untrusted>),
    Invalid,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Scan {
    pub roots: Vec<PathBuf>,
    pub dubious: Vec<(PathBuf, String)>,
    pub untrusted: Vec<Untrusted>,
    pub invalid: Vec<PathBuf>,
}

/// 解析符号链接并统一大小写，但不带 Windows 的 `\\?\` 前缀（git 不接受）。
pub fn real_path(p: &Path) -> PathBuf {
    let Ok(c) = std::fs::canonicalize(p) else {
        return std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    };
    if !cfg!(windows) {
        return c;
    }
    let s = c.to_string_lossy();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        // 映射的网络驱动器会被解析成 UNC；保留用户看到的盘符路径。
        let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
        return if abs.to_string_lossy().starts_with(r"\\") { PathBuf::from(format!(r"\\{unc}")) } else { abs };
    }
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

pub fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// 不启动 git 的快速判断：`.git` 目录含 HEAD，或 `.git` 文件指向存在的目录。
pub fn looks_like_root(dir: &Path) -> bool {
    let dot = dir.join(".git");
    match std::fs::metadata(&dot) {
        Ok(m) if m.is_dir() => dot.join("HEAD").symlink_metadata().is_ok(),
        Ok(_) => base::git_dir(dir).map(|g| g.is_dir()).unwrap_or(false),
        Err(_) => false,
    }
}

/// 按规格自动发现 `path` 相关的全部仓库根。
pub async fn detect(eng: &Arc<Engine>, path: &Path) -> Result<Scan> {
    let mut found = BTreeSet::new();
    let mut ignored_by_parent = false;
    if !looks_like_root(path) {
        if let Some(parent) = find_above(path) {
            // 是否被忽略要问父仓库，先确认它可以运行 git。
            if let Some(u) = trust::check(eng, &parent) {
                return Ok(Scan { untrusted: vec![u], ..Default::default() });
            }
            let rel = path.strip_prefix(&parent).unwrap_or(path);
            let o = GitCmd::new(eng, &parent, "check-ignore").arg("-q").paths([rel]).silent().run().await?;
            ignored_by_parent = o.ok();
            if !ignored_by_parent {
                found.insert(parent);
            }
        }
    }
    let start = path.to_path_buf();
    let below = tokio::task::spawn_blocking(move || scan_below(&start, !ignored_by_parent)).await.map_err(|e| RpcError::internal(e.to_string()))?;
    found.extend(below);
    add_submodules(eng, &mut found).await?;
    verify(eng, found.into_iter().collect()).await
}

fn find_above(path: &Path) -> Option<PathBuf> {
    let home = dirs::home_dir().map(|h| real_path(&h));
    path.ancestors().skip(1).take_while(|p| Some(*p) != home.as_deref()).find(|p| looks_like_root(p)).map(Path::to_path_buf)
}

fn scan_below(path: &Path, use_parent_ignores: bool) -> Vec<PathBuf> {
    let started = Instant::now();
    let walk = ignore::WalkBuilder::new(path)
        .hidden(false)
        .ignore(false)
        .parents(use_parent_ignores)
        .follow_links(false)
        .max_depth(Some(MAX_DEPTH))
        .filter_entry(|e| {
            // 类型未知（文件系统不提供）时放行，由下面再判断。
            let dir = e.file_type().map(|t| t.is_dir()).unwrap_or(true);
            dir && (e.depth() == 0 || !SKIP_DIRS.iter().any(|s| e.file_name().eq_ignore_ascii_case(s)))
        })
        .build();
    let mut out = vec![];
    for (n, e) in walk.enumerate() {
        if n > MAX_ENTRIES || started.elapsed() > MAX_SCAN {
            break;
        }
        // 无权限的子目录直接跳过。
        if let Ok(e) = e {
            if looks_like_root(e.path()) {
                out.push(e.path().to_path_buf());
            }
        }
    }
    out
}

/// 子模块可能比扫描深度更深，按 `.gitmodules` 递归补齐。
async fn add_submodules(eng: &Arc<Engine>, found: &mut BTreeSet<PathBuf>) -> Result<()> {
    let mut queue: Vec<PathBuf> = found.iter().cloned().collect();
    while let Some(root) = queue.pop() {
        if trust::check(eng, &root).is_some() {
            continue;
        }
        for m in gitmodules(eng, &root).await? {
            let Ok(p) = crate::util::join_repo_path(&root, &m) else { continue };
            if looks_like_root(&p) {
                let p = real_path(&p);
                // 与 git 相同，不跟随符号链接：仓库里的链接可以指向用户的其他仓库。
                if p.starts_with(real_path(&root)) && found.insert(p.clone()) {
                    queue.push(p);
                }
            }
        }
    }
    Ok(())
}

/// 逐个向 git 求证。保持输入顺序。
pub async fn verify(eng: &Arc<Engine>, roots: Vec<PathBuf>) -> Result<Scan> {
    let checks = map_limited(roots.clone(), 8, {
        let eng = eng.clone();
        move |r| {
            let eng = eng.clone();
            async move { check(&eng, &r).await }
        }
    })
    .await;
    let mut out = Scan::default();
    for (root, c) in roots.into_iter().zip(checks) {
        match c? {
            RootCheck::Valid => out.roots.push(root),
            RootCheck::Dubious(p) => out.dubious.push((root, p)),
            RootCheck::Untrusted(list) => {
                for u in list {
                    if !out.untrusted.iter().any(|o| o.root == u.root) {
                        out.untrusted.push(u);
                    }
                }
            }
            RootCheck::Invalid => out.invalid.push(root),
        }
    }
    Ok(out)
}

pub async fn check(eng: &Arc<Engine>, root: &Path) -> Result<RootCheck> {
    if !looks_like_root(root) {
        return Ok(RootCheck::Invalid);
    }
    if let Some(u) = trust::check(eng, root) {
        return Ok(RootCheck::Untrusted(vec![u]));
    }
    let o = GitCmd::new(eng, root, "rev-parse").arg("--show-toplevel").silent().run().await?;
    if o.ok() {
        // .git 损坏时 git 会继续向上找到父仓库，因此必须比对。
        let top = o.text();
        let same = same_path(Path::new(top.trim_end_matches(['\n', '\r'])), root);
        if !same {
            return Ok(RootCheck::Invalid);
        }
        let nested = if trust::is_open(eng, root) { vec![] } else { trust::check_nested(eng, root).await? };
        return Ok(if nested.is_empty() { RootCheck::Valid } else { RootCheck::Untrusted(nested) });
    }
    // macOS 的 git 垫片在命令行工具缺失或许可未接受时无法运行，不能误报成“没有仓库”。
    if o.stderr.contains("xcrun: error") || o.stderr.contains("xcodebuild -license") {
        return Err(o.to_error("rev-parse"));
    }
    Ok(match dubious_path(&o.stderr) {
        Some(p) => RootCheck::Dubious(if p.is_empty() { root.to_string_lossy().replace('\\', "/") } else { p }),
        None => RootCheck::Invalid,
    })
}

/// 识别 “dubious ownership”，返回 git 建议的路径；能识别但取不到路径时返回空串。
pub fn dubious_path(stderr: &str) -> Option<String> {
    static HINT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)git config --global --add safe\.directory (.+?)\s*$").unwrap());
    static MSG: Lazy<Regex> = Lazy::new(|| Regex::new(r"detected dubious ownership in repository at '(.+)'").unwrap());
    // UNC 路径只有提示行带 git 要求的 %(prefix) 写法，因此优先取提示行。
    if let Some(c) = HINT.captures(stderr) {
        let raw = c[1].trim();
        if let Some(p) = raw.strip_prefix('\'').and_then(|r| r.strip_suffix('\'')) {
            return Some(p.replace(r"'\''", "'").replace(r"'\!'", "!"));
        }
        return Some(raw.to_string());
    }
    MSG.captures(stderr).map(|c| c[1].to_string())
}

/// 限制并发地映射，保持顺序，并把任务上下文（取消、进度）带进子任务。
pub async fn map_limited<T, R, F, Fut>(items: Vec<T>, limit: usize, f: F) -> Vec<Result<R>>
where
    T: Send + 'static,
    R: Send + 'static,
    F: Fn(T) -> Fut,
    Fut: std::future::Future<Output = Result<R>> + Send + 'static,
{
    let sem = Arc::new(Semaphore::new(limit));
    let mut set = JoinSet::new();
    let n = items.len();
    for (i, t) in items.into_iter().enumerate() {
        let (sem, fut) = (sem.clone(), f(t));
        set.spawn(task::scope(task::current(), async move {
            let _permit = sem.acquire().await;
            (i, fut.await)
        }));
    }
    let mut out: Vec<Result<R>> = (0..n).map(|_| Err(RpcError::internal("task failed"))).collect();
    while let Some(r) = set.join_next().await {
        if let Ok((i, r)) = r {
            out[i] = r;
        }
    }
    out
}

/// 显示名：目录名；同名时逐级带上上级目录直到能区分。
pub fn display_names(roots: &[PathBuf]) -> Vec<String> {
    let parts: Vec<Vec<String>> = roots
        .iter()
        .map(|r| r.components().filter(|c| !matches!(c, Component::RootDir)).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect())
        .collect();
    let tail = |i: usize, n: usize| -> String {
        let p = &parts[i];
        p[p.len().saturating_sub(n)..].join("/")
    };
    (0..roots.len())
        .map(|i| {
            let mut n = 1;
            while n < parts[i].len() && (0..roots.len()).any(|j| j != i && tail(j, n) == tail(i, n)) {
                n += 1;
            }
            tail(i, n)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_disambiguated() {
        let v: Vec<PathBuf> = ["/w/a/api", "/w/b/api", "/w/web", "/w/x/b/api"].iter().map(PathBuf::from).collect();
        assert_eq!(display_names(&v), ["a/api", "w/b/api", "web", "x/b/api"]);
    }

    #[test]
    fn dubious_is_recognized() {
        let e = "fatal: detected dubious ownership in repository at '/a b/仓库'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory '/a b/仓库'\n";
        assert_eq!(dubious_path(e).as_deref(), Some("/a b/仓库"));
        let unc = "fatal: detected dubious ownership in repository at '//server/share/r'\n\tgit config --global --add safe.directory '%(prefix)///server/share/r'\n";
        assert_eq!(dubious_path(unc).as_deref(), Some("%(prefix)///server/share/r"));
        let plain = "fatal: detected dubious ownership in repository at 'C:/r'\n\n\tgit config --global --add safe.directory C:/r\n";
        assert_eq!(dubious_path(plain).as_deref(), Some("C:/r"));
        let quoted = "\tgit config --global --add safe.directory '/it'\\''s'\n";
        assert_eq!(dubious_path(quoted).as_deref(), Some("/it's"));
        assert_eq!(dubious_path("fatal: not a git repository"), None);
    }
}
