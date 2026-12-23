//! 编辑器桥：把准备好的 todo 与提交消息写进 git 打开的文件，没有准备好的消息则询问用户。
use super::support::shield;
use super::todo::{self, Edit};
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::helper::{EditorSession, Helper};
use crate::task;
use parking_lot::Mutex;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 放在 rebase-merge 内：变基结束或中止时由 git 连同目录一起删除，不会残留到下一次变基；
/// 应用重启后继续变基仍能读到。
const MESSAGES: &str = "gitloom-messages.json";

/// 编辑器处理器里发生的错误。git 只知道“编辑器失败”，真正原因从这里取。
#[derive(Default)]
pub struct Trouble(Mutex<Option<RpcError>>);

impl Trouble {
    pub fn take(&self) -> Option<RpcError> {
        self.0.lock().take()
    }
}

/// keep_messages：没有准备好的消息时沿用 git 给出的原文，不询问用户。
pub fn open(eng: &Arc<Engine>, root: &Path, edit: Edit, keep_messages: bool) -> (EditorSession, Arc<Trouble>) {
    let trouble = Arc::new(Trouble::default());
    let (t, root, ctx, weak) = (trouble.clone(), root.to_path_buf(), task::current(), Arc::downgrade(eng));
    let edit = Arc::new(edit);
    let session = Helper::register_editor(
        eng,
        Arc::new(move |file| {
            let (t, root, ctx, weak, edit) = (t.clone(), root.clone(), ctx.clone(), weak.clone(), edit.clone());
            Box::pin(async move {
                let eng = weak.upgrade().ok_or_else(RpcError::canceled)?;
                // 处理器运行在监听线程的任务里，要把发起命令的取消令牌带过来。
                let r = task::scope(ctx, handle(&eng, &root, &file, &edit, keep_messages)).await;
                r.map_err(|e| {
                    *t.0.lock() = Some(e.clone());
                    e
                })
            })
        }),
    );
    (session, trouble)
}

async fn handle(eng: &Arc<Engine>, root: &Path, file: &PathBuf, edit: &Edit, keep_messages: bool) -> Result<()> {
    if file.file_name().is_some_and(|n| n == "git-rebase-todo") {
        let (text, messages) = todo::render(&std::fs::read_to_string(file)?, edit)?;
        if !messages.is_empty() {
            let dir = file.parent().ok_or_else(|| RpcError::internal("todo without directory"))?;
            crate::util::write_atomic(&dir.join(MESSAGES), &serde_json::to_vec(&messages)?)?;
        }
        return crate::util::write_atomic(file, text.as_bytes());
    }
    let raw = std::fs::read(file)?;
    let current = current_step(root);
    if let Some(m) = current.as_ref().and_then(|(_, h)| saved_message(root, h)) {
        return shield(async { crate::util::write_atomic(file, format!("{m}\n").as_bytes()) }).await;
    }
    let purpose = match current.as_ref().map(|c| c.0.as_str()) {
        Some("reword" | "r") => "reword",
        Some("squash" | "s") => "squash",
        _ => "other",
    };
    let message = strip_generated(&String::from_utf8_lossy(&raw));
    if keep_messages && !message.is_empty() {
        return shield(async { crate::util::write_atomic(file, format!("{message}\n").as_bytes()) }).await;
    }
    let answer = eng.interact("commitMessage", json!({"root": root, "message": message, "purpose": purpose})).await?;
    let text = answer.get("message").and_then(|m| m.as_str()).ok_or_else(|| RpcError::invalid("commitMessage response"))?;
    crate::util::write_atomic(file, format!("{}\n", text.trim_end()).as_bytes())
}

/// 正在执行的 todo 命令与它所属组的根提交。
fn current_step(root: &Path) -> Option<(String, String)> {
    let done = std::fs::read_to_string(base::git_dir(root).ok()?.join("rebase-merge").join("done")).ok()?;
    let mut command: Option<String> = None;
    for line in done.lines().rev() {
        let mut w = line.split_whitespace();
        let Some(cmd) = w.next().filter(|c| !c.starts_with(['#', '\u{1}'])) else { continue };
        let hash = w.find(|x| !matches!(*x, "-C" | "-c"))?.to_string();
        let melds = matches!(cmd, "squash" | "s" | "fixup" | "f");
        if command.is_none() {
            command = Some(cmd.into());
        } else if matches!(cmd, "drop" | "d") {
            continue;
        }
        if !melds {
            return command.map(|c| (c, hash));
        }
    }
    None
}

fn saved_message(root: &Path, hash: &str) -> Option<String> {
    let b = std::fs::read(base::git_dir(root).ok()?.join("rebase-merge").join(MESSAGES)).ok()?;
    let map: Vec<(String, String)> = serde_json::from_slice(&b).ok()?;
    map.into_iter().find(|(h, _)| h.starts_with(hash)).map(|(_, m)| m)
}

/// 去掉 git 写入的注释行，以及 MERGE_MSG 末尾用 `#` 写的冲突列表（操作可能是在命令行里开始的）。
pub fn strip_generated(text: &str) -> String {
    let mut lines: Vec<&str> = text.lines().filter(|l| !l.starts_with('\u{1}')).collect();
    if let Some(i) = lines.iter().rposition(|l| l.trim_end() == "# Conflicts:") {
        if lines[i + 1..].iter().all(|l| l.starts_with('#') || l.trim().is_empty()) {
            lines.truncate(i);
        }
    }
    lines.join("\n").trim_start_matches('\n').trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::strip_generated;

    #[test]
    fn strips_only_generated_text() {
        assert_eq!(strip_generated("# 标题\n\n正文\n\u{1} help\n"), "# 标题\n\n正文");
        assert_eq!(strip_generated("s\n\n# Conflicts:\n#\ta b.txt\n"), "s");
        assert_eq!(strip_generated("s\n\n# Conflicts:\nreal text\n"), "s\n\n# Conflicts:\nreal text");
    }
}
