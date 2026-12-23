//! 部分选择：把“只包含某些行”的选择变成文件内容。部分提交、部分回滚、部分搁置共用。
use crate::error::{Result, RpcError};
use crate::types::LineSelection;

/// 按 `\n` 切行且保留“末尾是否有换行”的信息：`"a\nb"` → ["a","b"]，`"a\nb\n"` → ["a","b",""]。
/// 与 IDEA 的 LineOffsets 一致，行号即编辑器行号。
pub fn split_lines(t: &str) -> Vec<&str> {
    t.split('\n').collect()
}

/// 校验选择仍对应当前工作区内容。
pub fn check_fresh(sel: &LineSelection, work_bytes: &[u8]) -> Result<()> {
    if crate::util::sha1_hex(work_bytes) == sel.work_hash {
        Ok(())
    } else {
        Err(RpcError::new("staleSelection", "File content has changed since the selection was made"))
    }
}
