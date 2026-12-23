//! 补丁解析、生成与应用。
mod apply;
mod create;
pub use create::decode;
mod matching;
mod parse;
pub use parse::{parse_all, Parsed};
mod run;
pub use run::apply_bytes;
pub mod snapshot;
#[cfg(test)]
mod tests;

use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::rpc;
use crate::types::{CommitItem, FileStatus};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PatchSource {
    Local { items: Vec<CommitItem> },
    Commits { commits: Vec<CommitId> },
    Range { root: PathBuf, from: String, to: Option<String>, paths: Option<Vec<String>> },
    CommitFiles { root: PathBuf, hash: String, parent: Option<String>, paths: Vec<String> },
}

#[derive(Debug, Clone, Deserialize)]
struct CommitId {
    root: PathBuf,
    hash: String,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "patch.create" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                project: String,
                source: PatchSource,
                #[serde(default)]
                reverse: bool,
                base_path: Option<PathBuf>,
            }
            let a: A = rpc::args(args)?;
            let project = eng.project(&a.project)?;
            Ok(json!({"text": create::create(eng, &project, a.source, a.reverse, a.base_path).await?}))
        }
        "patch.save" => {
            #[derive(Deserialize)]
            struct A {
                path: PathBuf,
                text: String,
                encoding: Option<String>,
            }
            let a: A = rpc::args(args)?;
            if !a.path.is_absolute() {
                return Err(RpcError::invalid(format!("Not an absolute path: {}", a.path.display())));
            }
            let label = a.encoding.as_deref().unwrap_or("UTF-8");
            let enc = encoding_rs::Encoding::for_label(label.as_bytes()).ok_or_else(|| RpcError::invalid(format!("Unknown encoding: {label}")))?;
            // UTF-16 能表示任何字符，但需要 BOM 才能被识别；encoding_rs 对它的 encode 实际输出 UTF-8。
            let utf16 = enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE;
            if !utf16 && enc.encode(&a.text).2 {
                return Err(RpcError::new("unencodable", format!("The patch contains characters that cannot be represented in {}", enc.name())));
            }
            crate::util::write_atomic(&a.path, &crate::util::encode_text(&a.text, label, utf16, "lf"))?;
            Ok(Value::Null)
        }
        "patch.readFile" => {
            #[derive(Deserialize)]
            struct A {
                path: PathBuf,
            }
            let a: A = rpc::args(args)?;
            let bytes = std::fs::read(&a.path).map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => RpcError::not_found(a.path.display().to_string()),
                _ => e.into(),
            })?;
            Ok(json!({"text": decode(&bytes)?}))
        }
        "patch.parse" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                text: String,
                #[serde(default)]
                reverse: bool,
            }
            let a: A = rpc::args(args)?;
            let project = eng.project(&a.project)?;
            rpc::ok(run::preview(eng, &project, &a.text, a.reverse).await?)
        }
        "patch.check" | "patch.preview" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                text: String,
                files: Vec<run::CheckFile>,
                #[serde(default)]
                reverse: bool,
            }
            let mut a: A = rpc::args(args)?;
            let project = eng.project(&a.project)?;
            if cmd == "patch.check" {
                return run::recheck(eng, &project, &a.text, &a.files, a.reverse).await;
            }
            let f = a.files.pop().ok_or_else(|| RpcError::invalid("No file to preview"))?;
            rpc::ok(run::preview_file(eng, &project, &a.text, f, a.reverse).await?)
        }
        "patch.rollback" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                snapshot: String,
                #[serde(default)]
                written: Vec<snapshot::Written>,
            }
            let a: A = rpc::args(args)?;
            let project = eng.project(&a.project)?;
            Ok(json!({"skipped": snapshot::rollback(eng, &project, &a.snapshot, &a.written).await?}))
        }
        "patch.apply" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                text: String,
                files: Vec<run::ApplyFile>,
                #[serde(default)]
                reverse: bool,
                changelist: Option<String>,
            }
            let a: A = rpc::args(args)?;
            let project = eng.project(&a.project)?;
            rpc::ok(run::apply(eng, &project, &a.text, &a.files, a.reverse, a.changelist.as_deref()).await?)
        }
        _ => rpc::unknown(cmd),
    }
}

/// 把仓库内的 git 补丁改写为相对 `base` 目录。
pub fn rebase(bytes: &[u8], root: &std::path::Path, base: &std::path::Path) -> Result<String> {
    create::finish(bytes, root, base)
}

pub use create::{as_binary, opaque};

/// 按编码解码并去掉 BOM，不改动换行。
fn decode_raw(bytes: &[u8], encoding: &str) -> String {
    let enc = encoding_rs::Encoding::for_label(encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8);
    enc.decode_with_bom_removal(bytes).0.into_owned()
}

#[derive(Debug, Clone, PartialEq)]
pub enum PatchLine {
    Context(String),
    Add(String),
    Remove(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct PatchHunk {
    /// 从 0 开始的起始行与行数。
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<PatchLine>,
    /// 旧/新内容末尾没有换行。
    pub old_no_newline: bool,
    pub new_no_newline: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FilePatch {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub status: FileStatus,
    pub binary: bool,
    pub hunks: Vec<PatchHunk>,
    /// `GIT binary patch` 的原始文本，供 git apply 使用。含 `diff --git` 头，可直接作为一个完整补丁；
    /// 文本补丁为空。
    pub raw: String,
}

impl FilePatch {
    /// 只由补丁块拼出的前后内容。整文件新增/删除时即为完整内容。
    pub fn fragments(&self) -> (String, String) {
        fragments(&self.hunks)
    }
}

fn fragments(hunks: &[PatchHunk]) -> (String, String) {
    let (mut old, mut new) = (String::new(), String::new());
    for h in hunks {
        for l in &h.lines {
            let (s, in_old, in_new) = match l {
                PatchLine::Context(s) => (s, true, true),
                PatchLine::Remove(s) => (s, true, false),
                PatchLine::Add(s) => (s, false, true),
            };
            for (on, t) in [(in_old, &mut old), (in_new, &mut new)] {
                if on {
                    t.push_str(s);
                    t.push('\n');
                }
            }
        }
        if h.old_no_newline && old.ends_with('\n') {
            old.pop();
        }
        if h.new_no_newline && new.ends_with('\n') {
            new.pop();
        }
    }
    (old, new)
}

#[cfg(test)]
fn parse_patch(text: &str) -> Result<Vec<FilePatch>> {
    Ok(parse::parse_all(text)?.into_iter().map(|p| p.file).collect())
}

/// 把单文件补丁应用到文本；上下文有偏移时容错搜索。无法应用返回 None。
pub fn apply_to_text(base: &str, patch: &FilePatch) -> Option<String> {
    if patch.binary {
        return None;
    }
    apply::apply(base, &patch.hunks).0
}

/// 无法直接应用时，三方合并所需的 `(base, patched)`。
pub fn guess_sides(text: &str, patch: &FilePatch) -> (String, String) {
    apply::guess_sides(text, &patch.hunks)
}
