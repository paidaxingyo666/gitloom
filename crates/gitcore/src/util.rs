//! 通用工具：URL 脱敏、文本解码/编码、原子写文件、稳定 id。
use crate::error::{Result, RpcError};
use base64::Engine as _;
use once_cell::sync::Lazy;
use regex::Regex;
use sha1::{Digest, Sha1};
use std::path::Path;

static URL_USER: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)((?:https?|ftps?)://)([^/\s?#:]*)(:[^/\s]*)?@").unwrap());

/// 遮住地址里的凭据。只有用户名时它往往就是访问令牌（`https://ghp_xxx@github.com`），因此整段遮住。
pub fn mask_url_password(s: &str) -> String {
    URL_USER
        .replace_all(s, |c: &regex::Captures| match c.get(3) {
            Some(p) if p.len() > 1 => format!("{}{}:***@", &c[1], &c[2]),
            _ => format!("{}***@", &c[1]),
        })
        .into_owned()
}

/// 解码后的文本。`text` 的换行统一为 `\n`，原始换行记在 `eol`，写回时用 [`encode_text`] 还原。
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecodedText {
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    /// "lf" | "crlf" | "cr" | "mixed" | "none"
    pub eol: String,
    /// 有字节无法还原（混有其他编码、非法序列等）；用 `text` 写回会毁掉没改过的行。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub lossy: bool,
}

/// 与 git 相同的启发式：前 8000 字节出现 NUL 视为二进制（UTF-16/32 BOM 例外）。
pub fn is_binary(bytes: &[u8]) -> bool {
    if encoding_rs::Encoding::for_bom(bytes).is_some() {
        return false;
    }
    bytes.iter().take(8000).any(|b| *b == 0)
}

pub fn decode_text(bytes: &[u8]) -> DecodedText {
    let (enc, bom_len) = match encoding_rs::Encoding::for_bom(bytes) {
        Some((e, n)) => (e, n),
        None if std::str::from_utf8(bytes).is_ok() => (encoding_rs::UTF_8, 0),
        None => {
            let mut d = chardetng::EncodingDetector::new();
            d.feed(bytes, true);
            (d.guess(None, true), 0)
        }
    };
    let body = &bytes[bom_len..];
    let (raw, bad) = enc.decode_without_bom_handling(body);
    // 部分旧编码有重复码位，解码不报错也未必能还原，因此实际编码一次来确认。
    let lossy = bad || (enc.output_encoding() == enc && enc != encoding_rs::UTF_8 && enc.encode(&raw).0 != body);
    let crlf = raw.matches("\r\n").count();
    let lf = raw.matches('\n').count() - crlf;
    let cr = raw.matches('\r').count() - crlf;
    let kinds = [crlf, lf, cr].iter().filter(|n| **n > 0).count();
    let eol = match (kinds, crlf > 0, lf > 0) {
        (0, ..) => "none",
        (1, true, _) => "crlf",
        (1, _, true) => "lf",
        (1, ..) => "cr",
        _ => "mixed",
    };
    let text = if crlf + cr > 0 { raw.replace("\r\n", "\n").replace('\r', "\n") } else { raw.into_owned() };
    DecodedText { text, encoding: enc.name().to_string(), bom: bom_len > 0, eol: eol.into(), lossy }
}

/// 把 `\n` 文本按指定编码、BOM、换行写回字节。`mixed` 按 `\n` 写出。
pub fn encode_text(text: &str, encoding: &str, bom: bool, eol: &str) -> Vec<u8> {
    let text = match eol {
        "crlf" => text.replace('\n', "\r\n"),
        "cr" => text.replace('\n', "\r"),
        _ => text.to_string(),
    };
    let enc = encoding_rs::Encoding::for_label(encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8);
    let mut out = Vec::with_capacity(text.len() + 4);
    if enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE {
        // encoding_rs 不编码 UTF-16，这里手写。
        let be = enc == encoding_rs::UTF_16BE;
        if bom {
            out.extend_from_slice(if be { &[0xFE, 0xFF] } else { &[0xFF, 0xFE] });
        }
        for u in text.encode_utf16() {
            out.extend_from_slice(&if be { u.to_be_bytes() } else { u.to_le_bytes() });
        }
        return out;
    }
    if bom && enc == encoding_rs::UTF_8 {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(&enc.encode(&text).0);
    out
}

pub fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn sha1_hex(data: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn random_id() -> String {
    format!("{:016x}", rand::random::<u64>())
}

/// 先写临时文件再改名，避免中途崩溃留下半个文件。
pub fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    let tmp = path.with_extension(format!("tmp{}", random_id()));
    std::fs::write(&tmp, data)?;
    #[cfg(unix)]
    if let Ok(m) = std::fs::metadata(path) {
        // 改名会换掉 inode，需带上原权限，否则可执行位丢失。
        let _ = std::fs::set_permissions(&tmp, m.permissions());
    }
    if let Err(e) = replace_file(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// 改名覆盖目标。Windows 上杀毒、索引等程序会短暂占用文件，此时稍等再试（合计约 1 秒）。
pub fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    const DELAYS: [u64; 6] = [10, 30, 60, 150, 300, 450];
    let mut delays = DELAYS.iter();
    loop {
        match std::fs::rename(from, to) {
            Err(e) if is_busy(&e) => match delays.next() {
                Some(ms) => std::thread::sleep(std::time::Duration::from_millis(*ms)),
                None => return Err(e),
            },
            r => return r,
        }
    }
}

/// 读取本应用保存的文件。只有文件不存在才返回 None；其他失败若当作“没有数据”，随后的保存会抹掉用户的数据。
pub fn read_data(path: &Path) -> Result<Option<Vec<u8>>> {
    let mut left = 5;
    loop {
        match std::fs::read(path) {
            Ok(b) => return Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            // ERROR_SHARING_VIOLATION：杀毒、备份等程序短暂独占，稍后再试。
            Err(e) if cfg!(windows) && e.raw_os_error() == Some(32) && left > 0 => {
                left -= 1;
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => return Err(RpcError::new("dataUnreadable", format!("Cannot read {}: {e}", path.display())).with(serde_json::json!({ "path": path }))),
        }
    }
}

/// 同 [`read_data`]，解析为 JSON。内容损坏时先留下 `.json.bak` 副本再当作没有数据；副本写不出来则报错，不能任其被覆盖。
pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    let Some(b) = read_data(path)? else { return Ok(None) };
    match serde_json::from_slice(&b) {
        Ok(v) => Ok(Some(v)),
        Err(_) => {
            std::fs::write(path.with_extension("json.bak"), &b)?;
            Ok(None)
        }
    }
}

/// 删除已处理完的记录文件。被其他程序占着删不掉时改写成 `empty`；留着旧内容，下次会把同一件事再做一遍。
pub fn discard(path: &Path, empty: &[u8]) -> Result<()> {
    match std::fs::remove_file(path) {
        // 占用者常常只禁止删除与改名（Windows 上多数程序打开文件时如此），这时仍可就地清空。
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => write_atomic(path, empty)
            .or_else(|e| std::fs::write(path, empty).map_err(|_| e))
            .map_err(|e| RpcError::new("recordNotCleared", format!("The operation is finished, but its record could not be removed. Delete it manually: {} ({})", path.display(), e.message)).with(serde_json::json!({ "path": path }))),
        _ => Ok(()),
    }
}

/// 命令行参数每批的总长度上限：Windows 上整条命令约 32K 字符，余量留给可执行文件路径与 -c 参数。
const ARGS_LIMIT: usize = 10_000;

/// 按总长度把参数分批。单个参数再长也自成一批，不会丢弃。
pub fn batches<T>(items: &[T], len: impl Fn(&T) -> usize) -> Vec<&[T]> {
    let mut out = vec![];
    let (mut start, mut total) = (0, 0);
    for (i, x) in items.iter().enumerate() {
        // 引号与空格。
        let n = len(x) + 3;
        if total + n > ARGS_LIMIT && i > start {
            out.push(&items[start..i]);
            (start, total) = (i, 0);
        }
        total += n;
    }
    if start < items.len() {
        out.push(&items[start..]);
    }
    out
}

fn is_busy(e: &std::io::Error) -> bool {
    // ERROR_ACCESS_DENIED、ERROR_SHARING_VIOLATION
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32))
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 该路径分量在某种文件系统上会落到 `.git`。规则同 git 的 is_hfs_dotgit / is_ntfs_dotgit。
pub fn is_dotgit(name: &str) -> bool {
    // HFS+ 比较文件名时忽略这些字符。
    let ignored = |c: &char| matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}');
    let s: String = name.chars().filter(|c| !ignored(c)).collect();
    // Windows 会忽略结尾的点和空格，`:` 之后是数据流名，`git~1` 是 `.git` 的短文件名。
    let s = s.split(':').next().unwrap_or("").trim_end_matches(['.', ' ']).to_lowercase();
    s == ".git" || s == "git~1"
}

/// 仓库内相对路径（`/` 分隔）转本机绝对路径。拒绝逃逸到仓库外的路径。
pub fn join_repo_path(root: &Path, rel: &str) -> Result<std::path::PathBuf> {
    let mut p = root.to_path_buf();
    for part in rel.split('/').filter(|s| !s.is_empty() && *s != ".") {
        let absolute = part.contains(':') && cfg!(windows);
        if part == ".." || absolute || (cfg!(windows) && part.contains('\\')) {
            return Err(RpcError::invalid(format!("Path escapes repository: {rel}")));
        }
        p.push(part);
    }
    Ok(p)
}

/// 仅大小写不同的两个相对路径是否指向同一个磁盘文件（不区分大小写的文件系统上改大小写时如此）。
pub fn is_case_alias(root: &Path, a: &str, b: &str) -> bool {
    if a == b || a.to_lowercase() != b.to_lowercase() {
        return a == b;
    }
    let (Ok(a), Ok(b)) = (join_repo_path(root, a), join_repo_path(root, b)) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let id = |p: &Path| std::fs::symlink_metadata(p).map(|m| (m.dev(), m.ino()));
        matches!((id(&a), id(&b)), (Ok(x), Ok(y)) if x == y)
    }
    #[cfg(not(unix))]
    matches!((std::fs::canonicalize(&a), std::fs::canonicalize(&b)), (Ok(x), Ok(y)) if x == y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_roundtrip() {
        let gbk = encoding_rs::GBK.encode("第一行中文内容\r\n第二行也是中文\r\n").0.into_owned();
        let d = decode_text(&gbk);
        assert_eq!((d.encoding.as_str(), d.eol.as_str()), ("GBK", "crlf"));
        assert_eq!(encode_text(&d.text, &d.encoding, d.bom, &d.eol), gbk);

        let utf16 = [0xFF, 0xFE, b'a', 0, b'\n', 0];
        let d = decode_text(&utf16);
        assert_eq!(d.text, "a\n");
        assert_eq!(encode_text(&d.text, &d.encoding, d.bom, &d.eol), utf16);
    }

    #[test]
    fn lossy_decoding_is_reported() {
        let mut mixed = b"\xEF\xBB\xBFhead\n\xD6\xD0\xCE\xC4\n".to_vec();
        assert!(decode_text(&mixed).lossy);
        mixed.truncate(8);
        assert!(!decode_text(&mixed).lossy);
        // 单独的代理项、奇数长度。
        assert!(decode_text(&[0xFF, 0xFE, 0x00, 0xD8, b'a', 0]).lossy);
        assert!(decode_text(&[0xFF, 0xFE, b'a', 0, b'b']).lossy);
        // 不报错但还原不出原字节的旧编码同样算有损；能还原的不算。
        for text in ["中文内容测试一下\n", "第二行"] {
            assert!(!decode_text(&encoding_rs::GBK.encode(text).0).lossy);
        }
        assert!(!decode_text(b"caf\xe9 cr\xe8me\n").lossy);
    }

    #[test]
    fn long_argument_lists_are_split() {
        let v: Vec<String> = (0..1000).map(|i| format!("dir/{i:0>60}")).collect();
        let b = batches(&v, String::len);
        assert!(b.len() > 1 && b.iter().all(|b| b.iter().map(|s| s.len() + 3).sum::<usize>() <= ARGS_LIMIT));
        assert_eq!(b.concat(), v);
        assert_eq!(batches(&["x".repeat(ARGS_LIMIT * 2), "y".into()], String::len).len(), 2);
        assert!(batches(&[""; 0], |s| s.len()).is_empty());
    }

    #[test]
    fn dotgit_spellings() {
        for n in [".git", ".GIT", ".git.", ".git ", "git~1", "GIT~1", ".git::$INDEX_ALLOCATION", ".g\u{200c}it", "\u{feff}.git", ".git\u{202e}", ".g\u{206a}i\u{200f}t"] {
            assert!(is_dotgit(n), "{n:?}");
        }
        for n in [".gitignore", "git", ".git2", "git~2", "\u{200c}", ""] {
            assert!(!is_dotgit(n), "{n:?}");
        }
    }

    #[test]
    fn masks_and_guards() {
        for (url, masked) in [
            ("https://u:secret@h/x", "https://u:***@h/x"),
            ("https://u:se@cret@h/x", "https://u:***@h/x"),
            ("git clone -- https://ghp_TOKEN@h/x.git x", "git clone -- https://***@h/x.git x"),
            ("https://:token@h/x", "https://:***@h/x"),
            ("https://token:@h/x", "https://***@h/x"),
            ("clone of 'http://b:S3@h/x' and 'http://c:S4@h/y'", "clone of 'http://b:***@h/x' and 'http://c:***@h/y'"),
            ("https://h/a@b https://h/x?q=a@b", "https://h/a@b https://h/x?q=a@b"),
            ("https://h:8080/a ssh://git@h/x git@h:x", "https://h:8080/a ssh://git@h/x git@h:x"),
        ] {
            assert_eq!(mask_url_password(url), masked);
        }
        assert!(join_repo_path(Path::new("/r"), "../etc").is_err());
        assert_eq!(join_repo_path(Path::new("/r"), "a/b").unwrap(), Path::new("/r").join("a").join("b"));
    }
}
