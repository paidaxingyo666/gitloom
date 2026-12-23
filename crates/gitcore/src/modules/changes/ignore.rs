//! 写入忽略规则：候选文件与追加规则。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::FileId;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Target {
    pub label: String,
    pub path: PathBuf,
    pub exists: bool,
    pub kind: &'static str,
}

/// 对全部所选文件都适用的忽略文件：同级或上级目录中已有的 .gitignore（一个都没有时给出仓库根的，
/// 除非它是符号链接），以及 info/exclude。文件跨仓库时没有共同候选。
pub async fn targets(eng: &Arc<Engine>, files: &[FileId]) -> Result<Vec<Target>> {
    let Some(first) = files.first() else { return Ok(vec![]) };
    let root = &first.root;
    if files.iter().any(|f| f.root != *root) {
        return Ok(vec![]);
    }
    let mut common: Option<Vec<&str>> = None;
    for f in files {
        crate::util::join_repo_path(root, &f.path)?;
        let p = f.path.trim_end_matches('/');
        let dir: Vec<&str> = p.rsplit_once('/').map(|x| x.0.split('/').collect()).unwrap_or_default();
        common = Some(match common {
            None => dir,
            Some(c) => c.iter().zip(&dir).take_while(|(a, b)| a == b).map(|x| *x.0).collect(),
        });
    }
    let common = common.unwrap_or_default();
    let mut out = vec![];
    for n in (0..=common.len()).rev() {
        let rel: String = common[..n].iter().map(|s| format!("{s}/")).collect::<String>() + ".gitignore";
        let abs = crate::util::join_repo_path(root, &rel)?;
        // git 2.32 起不读取符号链接形式的 .gitignore，追加的规则不会生效。
        if abs.symlink_metadata().is_ok_and(|m| m.is_file()) {
            out.push(Target { label: rel, path: abs, exists: true, kind: "gitignore" });
        }
    }
    if out.is_empty() && root.join(".gitignore").symlink_metadata().is_err() {
        out.push(Target { label: ".gitignore".into(), path: root.join(".gitignore"), exists: false, kind: "gitignore" });
    }
    let o = GitCmd::new(eng, root, "rev-parse").args(["--git-path", "info/exclude"]).silent().run_ok().await?;
    let text = o.text();
    let ex = root.join(crate::modules::repo::read::native(text.trim_end_matches(['\r', '\n'])));
    let exists = ex.is_file();
    out.push(Target { label: ".git/info/exclude".into(), path: ex, exists, kind: "exclude" });
    Ok(out)
}

/// 转义在 gitignore 中有特殊含义的字符。规则以 `/` 开头，因此行首的 `#`、`!` 已无歧义。
fn escape(p: &str) -> String {
    let mut out = String::new();
    for c in p.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    let kept = out.trim_end_matches(' ').len();
    let spaces = out.len() - kept;
    out.truncate(kept);
    out + &"\\ ".repeat(spaces)
}

/// 只允许写入 [`targets`] 给出的文件。调用者须持有写锁。
pub async fn add(eng: &Arc<Engine>, files: &[FileId], target: &Path) -> Result<()> {
    let t = targets(eng, files).await?.into_iter().find(|t| t.path == target).ok_or_else(|| RpcError::invalid("Not an applicable ignore file"))?;
    let root = &files[0].root;
    let prefix = if t.kind == "exclude" { "" } else { t.label.trim_end_matches(".gitignore") };
    let old = if t.exists { std::fs::read(&t.path)? } else { vec![] };
    let eol = if old.windows(2).any(|w| w == b"\r\n") { "\r\n" } else { "\n" };
    let mut text = String::new();
    if !old.is_empty() && old.last() != Some(&b'\n') {
        text.push_str(eol);
    }
    for f in files {
        if f.path.contains(['\n', '\r']) {
            return Err(RpcError::invalid("File name contains a line break and cannot be expressed as an ignore rule"));
        }
        let is_dir = f.path.ends_with('/') || crate::util::join_repo_path(root, &f.path)?.is_dir();
        let rel = f.path.trim_end_matches('/');
        let rel = rel.strip_prefix(prefix).unwrap_or(rel);
        text.push('/');
        text.push_str(&escape(rel));
        if is_dir {
            text.push('/');
        }
        text.push_str(eol);
    }
    let mut data = old;
    data.extend_from_slice(text.as_bytes());
    // info/exclude 可能是指向公共规则的符号链接，直接改名覆盖会把链接换成普通文件。
    let link = t.path.symlink_metadata().is_ok_and(|m| m.is_symlink());
    let path = if link { std::fs::canonicalize(&t.path)? } else { t.path };
    crate::modules::content::write_worktree(&path, &data)
}

#[cfg(test)]
mod tests {
    #[test]
    fn escapes_special_characters() {
        assert_eq!(super::escape("a [1]*.txt"), "a \\[1\\]\\*.txt");
        assert_eq!(super::escape("x  "), "x\\ \\ ");
        assert_eq!(super::escape("中文 \"q\""), "中文 \"q\"");
    }
}
