//! 差异与合并计算。算法移植自 IntelliJ Platform（Apache 2.0）的 `com.intellij.diff.comparison`。
mod by_char;
mod by_line;
mod by_word;
mod chars;
mod fragments;
mod lcs;
mod merge;
mod optimize;
mod splitter;
#[cfg(test)]
mod tests;

use crate::base::{check_ref, parse_raw_numstat, rev_parse};
use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::git::GitCmd;
use crate::rpc;
use crate::types::{ContentRef, FileChange, FileStatus, LineRange};
use chars::{to_u16, Policy, Range};
use fragments::{Chunk3, Fragment, Inner};
use lcs::TooBig;
use merge::ChangeKind;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

impl From<TooBig> for RpcError {
    fn from(_: TooBig) -> Self {
        RpcError::new("tooBig", "Files are too different to compare")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum IgnorePolicy {
    Default,
    Trim,
    IgnoreWhitespace,
    IgnoreWhitespaceEmptyLines,
}

impl IgnorePolicy {
    fn policy(self) -> Policy {
        match self {
            Self::Default => Policy::Default,
            Self::Trim => Policy::Trim,
            Self::IgnoreWhitespace | Self::IgnoreWhitespaceEmptyLines => Policy::Ignore,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum HighlightPolicy {
    Words,
    Lines,
    Split,
    Chars,
    None,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    ignore_policy: IgnorePolicy,
    highlight_policy: HighlightPolicy,
}

#[derive(Serialize)]
struct InnerDto {
    left: LineRange,
    right: LineRange,
}

#[derive(Serialize)]
struct FragmentDto {
    left: LineRange,
    right: LineRange,
    inner: Option<Vec<InnerDto>>,
}

impl From<Fragment> for FragmentDto {
    fn from(f: Fragment) -> Self {
        let pair = |r: Range| InnerDto { left: (r.s1, r.e1), right: (r.s2, r.e2) };
        let l = pair(f.lines);
        Self { left: l.left, right: l.right, inner: f.inner.map(|v| v.into_iter().map(pair).collect()) }
    }
}

#[derive(Serialize)]
struct Inner3Dto {
    left: Vec<LineRange>,
    base: Vec<LineRange>,
    right: Vec<LineRange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MergeChunkDto {
    left: LineRange,
    base: LineRange,
    right: LineRange,
    r#type: &'static str,
    left_changed: bool,
    right_changed: bool,
    resolvable: bool,
    inner: Option<Inner3Dto>,
}

impl From<Chunk3> for MergeChunkDto {
    fn from(c: Chunk3) -> Self {
        let side = |i: usize| (c.range.s[i], c.range.e[i]);
        Self {
            left: side(0),
            base: side(1),
            right: side(2),
            r#type: match c.ty.kind {
                ChangeKind::Inserted => "inserted",
                ChangeKind::Deleted => "deleted",
                ChangeKind::Modified => "modified",
                ChangeKind::Conflict => "conflict",
            },
            left_changed: c.ty.left,
            right_changed: c.ty.right,
            resolvable: c.ty.resolvable,
            inner: c.inner.map(|[left, base, right]| Inner3Dto { left, base, right }),
        }
    }
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "diff.load" => {
            #[derive(Deserialize)]
            struct A {
                left: ContentRef,
                right: ContentRef,
            }
            let a: A = rpc::args(args)?;
            let (mut left, mut right) = tokio::try_join!(super::content::load(eng, &a.left), super::content::load(eng, &a.right))?;
            super::content::align_encodings(&mut left, &mut right);
            Ok(json!({"left": rpc::ok(left)?, "right": rpc::ok(right)?}))
        }
        "diff.compare" => {
            #[derive(Deserialize)]
            struct A {
                left: String,
                right: String,
                options: Options,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(blocking(move || compare(&a.left, &a.right, a.options)).await?)
        }
        "diff.compare3" => {
            #[derive(Deserialize)]
            struct A {
                left: String,
                base: String,
                right: String,
                options: Options,
            }
            let a: A = rpc::args(args)?;
            let words = !matches!(a.options.highlight_policy, HighlightPolicy::Lines | HighlightPolicy::None);
            let chunks = blocking(move || Ok(fragments::compare3([&a.left, &a.base, &a.right], a.options.ignore_policy.policy(), words)?)).await?;
            rpc::ok(chunks.into_iter().map(MergeChunkDto::from).collect::<Vec<_>>())
        }
        "diff.resolveChunk" => {
            // IDEA 的自动解决固定依次尝试“不忽略”与“忽略空白”，与界面当前的忽略策略无关。
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                left: String,
                base: String,
                right: String,
                #[serde(rename = "ignorePolicy")]
                _ignore_policy: IgnorePolicy,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(blocking(move || Ok(resolve(&a.left, &a.base, &a.right))).await?)
        }
        "diff.files" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                root: PathBuf,
                from: String,
                to: Option<String>,
                paths: Option<Vec<String>>,
                #[serde(default)]
                merge_base: bool,
            }
            let a: A = rpc::args(args)?;
            let from = if a.merge_base { merge_base(eng, &a.root, &a.from, a.to.as_deref()).await? } else { a.from };
            rpc::ok(changed_files(eng, &a.root, &from, a.to.as_deref(), a.paths.as_deref()).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

/// 比较是纯 CPU 计算，不占用异步线程。
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| RpcError::internal(e.to_string()))?
}

fn compare(left: &str, right: &str, o: Options) -> Result<Vec<FragmentDto>> {
    let (inner, squash) = match o.highlight_policy {
        HighlightPolicy::None => return Ok(vec![]),
        HighlightPolicy::Lines => (Inner::None, true),
        HighlightPolicy::Words => (Inner::Words, true),
        HighlightPolicy::Split => (Inner::Words, false),
        HighlightPolicy::Chars => (Inner::Chars, true),
    };
    let trim = o.ignore_policy == IgnorePolicy::IgnoreWhitespaceEmptyLines;
    let v = fragments::compare(&to_u16(left), &to_u16(right), o.ignore_policy.policy(), inner, squash, trim)?;
    Ok(v.into_iter().map(FragmentDto::from).collect())
}

fn resolve(left: &str, base: &str, right: &str) -> Option<String> {
    merge::try_resolve(&to_u16(left), &to_u16(base), &to_u16(right)).map(|v| String::from_utf16_lossy(&v))
}

/// 共同祖先；`to` 为空时取工作区所在的 HEAD。
async fn merge_base(eng: &Arc<Engine>, root: &Path, from: &str, to: Option<&str>) -> Result<String> {
    let to = to.unwrap_or("HEAD");
    let out = GitCmd::new(eng, root, "merge-base").arg(check_ref(from)?).arg(check_ref(to)?).silent().run().await?;
    match out.text().lines().next() {
        Some(h) if out.ok() => Ok(h.trim().to_string()),
        _ if out.code == 1 && out.stderr.trim().is_empty() => Err(RpcError::new("noMergeBase", format!("No merge base for {from} and {to}"))),
        _ => Err(out.to_error("merge-base")),
    }
}

/// 命令行可容纳的路径总长度；Windows 上整条命令行上限约 32K。
pub(crate) const MAX_PATHSPEC: usize = 16000;

/// `git diff` 的公共参数：屏蔽用户配置对输出格式的影响。
pub(crate) fn diff_cmd(eng: &Arc<Engine>, root: &Path) -> GitCmd {
    GitCmd::new(eng, root, "diff").env("GIT_LITERAL_PATHSPECS", "1").args(["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=dirty", "-M"])
}

/// 路径本身或其所在目录是否在过滤列表中。
pub(crate) fn path_matches(path: &str, filter: &[String]) -> bool {
    filter.iter().any(|p| {
        let p = p.trim_end_matches('/');
        p.is_empty() || path == p || path.strip_prefix(p).is_some_and(|r| r.starts_with('/'))
    })
}

async fn changed_files(eng: &Arc<Engine>, root: &Path, from: &str, to: Option<&str>, paths: Option<&[String]>) -> Result<Vec<FileChange>> {
    let mut c = diff_cmd(eng, root).args(["--raw", "--numstat", "-z"]).arg(check_ref(from)?);
    if let Some(t) = to {
        c = c.arg(check_ref(t)?);
    }
    let filter = paths.filter(|p| !p.is_empty() && !p.iter().any(|p| p.trim_end_matches('/').is_empty()));
    let short = filter.is_some_and(|p| p.iter().map(|p| p.len() + 1).sum::<usize>() < MAX_PATHSPEC);
    // 没有路径时也要有 `--`，否则与文件同名的引用会被判为有歧义。
    c = c.paths(filter.filter(|_| short).unwrap_or(&[]).to_vec());
    let out = c.silent().run().await?;
    if !out.ok() {
        // 区分“版本不存在”与其他失败，界面据此提示。
        for r in [Some(from), to].into_iter().flatten() {
            if rev_parse(eng, root, r).await?.is_none() && !is_tree(eng, root, r).await? {
                return Err(RpcError::not_found(format!("Unknown revision {r}")));
            }
        }
        return Err(out.to_error("diff"));
    }
    let mut v = parse_raw_numstat(&out.stdout);
    if let (Some(f), false) = (filter, short) {
        v.retain(|c| path_matches(&c.path, f) || c.old_path.as_deref().is_some_and(|p| path_matches(p, f)));
    }
    // 与工作区比较时，冲突文件会同时以 U 和 M 出现，只保留冲突项。
    let unmerged: HashSet<String> = v.iter().filter(|c| c.status == FileStatus::Conflict).map(|c| c.path.clone()).collect();
    let mut seen = HashSet::new();
    v.retain(|c| (c.status == FileStatus::Conflict || !unmerged.contains(&c.path)) && seen.insert(c.path.clone()));
    Ok(v)
}

async fn is_tree(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<bool> {
    Ok(GitCmd::new(eng, root, "rev-parse").args(["--verify", "--quiet", "--end-of-options"]).arg(format!("{rev}^{{tree}}")).silent().run().await?.ok())
}

/// 两段文本的行级改动块（默认策略，不忽略空白）。其他模块依赖此签名，不要改动。
/// 差异过大无法计算时，返回去掉公共首尾后的单个整块。
pub fn line_hunks(left: &str, right: &str) -> Vec<(LineRange, LineRange)> {
    let (a, b) = (to_u16(left), to_u16(right));
    let changes = fragments::compare_lines(&a, &b, Policy::Default).map(|d| d.changes).unwrap_or_else(|TooBig| {
        let (x, y) = (by_line::split(&a), by_line::split(&b));
        vec![chars::expand(Range::new(0, x.len(), 0, y.len()), |i, j| x[i] == y[j])]
    });
    changes.into_iter().map(|r| ((r.s1, r.e1), (r.s2, r.e2))).collect()
}

/// 三方自动合并：没有冲突时返回结果，否则返回 None。
pub fn merge_texts(left: &str, base: &str, right: &str) -> Option<String> {
    let chunks = fragments::compare3([left, base, right], Policy::Default, false).ok()?;
    if chunks.iter().any(|c| c.ty.kind == ChangeKind::Conflict) {
        return None;
    }
    let lines = [left, base, right].map(|t| t.split('\n').collect::<Vec<_>>());
    let mut out: Vec<&str> = vec![];
    let mut at = 0;
    for c in chunks {
        out.extend_from_slice(&lines[1][at..c.range.s[1]]);
        let side = if c.ty.left { 0 } else { 2 };
        out.extend_from_slice(&lines[side][c.range.s[side]..c.range.e[side]]);
        at = c.range.e[1];
    }
    out.extend_from_slice(&lines[1][at..]);
    Some(out.join("\n"))
}
