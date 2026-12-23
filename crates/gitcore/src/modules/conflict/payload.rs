//! 契约 `ContentPayload` 的可序列化结构。
use crate::error::Result;
use crate::util;
use serde::Serialize;
use std::path::Path;

const MAX_TEXT: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContentPayload {
    pub exists: bool,
    pub binary: bool,
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub size: usize,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub too_large: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_symlink: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submodule_commit: Option<String>,
}

fn image_mime(path: &str) -> Option<&'static str> {
    Some(match path.rsplit('.').next()?.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

impl ContentPayload {
    pub fn missing() -> Self {
        Self {
            exists: false,
            binary: false,
            text: String::new(),
            encoding: "UTF-8".into(),
            bom: false,
            eol: "none".into(),
            size: 0,
            hash: util::sha1_hex(b""),
            image_data_url: None,
            too_large: false,
            is_symlink: false,
            submodule_commit: None,
        }
    }

    pub fn submodule(commit: &str) -> Self {
        Self { exists: true, submodule_commit: Some(commit.into()), ..Self::missing() }
    }

    pub fn from_bytes(data: &[u8], path: &str, is_symlink: bool) -> Self {
        let mut p = Self { exists: true, size: data.len(), hash: util::sha1_hex(data), is_symlink, ..Self::missing() };
        p.too_large = data.len() > MAX_TEXT;
        p.binary = util::is_binary(data);
        let text = (!p.binary && !p.too_large).then(|| util::decode_text(data));
        // 无法无损还原的文本合并后会写坏没改过的行，按二进制处理，只能整体选一侧。
        p.binary |= text.as_ref().is_some_and(|d| d.lossy);
        if p.binary {
            p.image_data_url = image_mime(path).filter(|_| !p.too_large).map(|m| format!("data:{m};base64,{}", util::base64(data)));
        } else if let Some(d) = text {
            (p.text, p.encoding, p.bom, p.eol) = (d.text, d.encoding, d.bom, d.eol);
        }
        p
    }
}

pub fn load_worktree(root: &Path, path: &str) -> Result<ContentPayload> {
    let abs = util::join_repo_path(root, path)?;
    let Ok(meta) = std::fs::symlink_metadata(&abs) else { return Ok(ContentPayload::missing()) };
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&abs)?;
        return Ok(ContentPayload::from_bytes(target.to_string_lossy().as_bytes(), path, true));
    }
    if meta.is_dir() {
        // 子模块冲突时工作区是目录。
        let head = crate::base::git_dir(&abs).ok().and_then(|g| std::fs::read_to_string(g.join("HEAD")).ok());
        return Ok(ContentPayload {
            exists: true,
            submodule_commit: head.map(|h| h.trim().to_string()).filter(|h| h.bytes().all(|c| c.is_ascii_hexdigit())),
            ..ContentPayload::missing()
        });
    }
    Ok(ContentPayload::from_bytes(&std::fs::read(&abs)?, path, false))
}
