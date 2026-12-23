//! 文件内容的统一读取（工作区、暂存区、任意版本、搁置）与写回。
mod text;

use crate::engine::Engine;
use crate::error::{Result, RpcError, RpcResult};
use crate::git::GitCmd;
use crate::modules::changes::status::{SUBMODULE_MODE, SYMLINK_MODE};
use crate::rpc;
use crate::types::{ContentRef, FileId, RepoChangeKind};
use crate::util::{decode_text, is_binary, sha1_hex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use text::{compose_bytes, compose_onto_base, decode_as, encode_like, encode_strict};

/// 超过该大小不载入完整文本，只给开头的预览。
pub const MAX_TEXT: u64 = 20 * 1024 * 1024;
const PREVIEW: usize = 2500 * 1024;
/// 对象超过该大小时连预览也不取：git 只能整个输出，会占用过多内存。
const MAX_OBJECT: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContentPayload {
    pub exists: bool,
    pub binary: bool,
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    /// 有字节无法按该编码还原，只能查看不能编辑。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub lossy: bool,
    pub size: u64,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveArgs {
    file: FileId,
    text: String,
    encoding: String,
    bom: bool,
    eol: String,
    expected_hash: Option<String>,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "content.load" => {
            #[derive(Deserialize)]
            struct A {
                #[serde(rename = "ref")]
                r: ContentRef,
            }
            rpc::ok(load(eng, &rpc::args::<A>(args)?.r).await?)
        }
        "content.save" => {
            let a: SaveArgs = rpc::args(args)?;
            let hash = {
                let _g = eng.write_lock(&a.file.root).await?;
                save(&a)?
            };
            eng.notify_repo_changed(&a.file.root, &[RepoChangeKind::Worktree], Some(vec![a.file.path.clone()]));
            Ok(json!({ "hash": hash }))
        }
        "content.copy" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                from: ContentRef,
                file: FileId,
                expected_hash: Option<String>,
            }
            let a: A = rpc::args(args)?;
            let bytes = load_bytes(eng, &a.from).await?;
            {
                let _g = eng.write_lock(&a.file.root).await?;
                let abs = crate::util::join_repo_path(&a.file.root, &a.file.path)?;
                check_expected(&abs, a.expected_hash.as_deref())?;
                write_worktree(&abs, &bytes)?;
            }
            eng.notify_repo_changed(&a.file.root, &[RepoChangeKind::Worktree], Some(vec![a.file.path.clone()]));
            Ok(json!({ "hash": sha1_hex(&bytes) }))
        }
        _ => rpc::unknown(cmd),
    }
}

/// 读取任意内容引用。供差异比较等模块复用。
pub async fn load(eng: &Arc<Engine>, r: &ContentRef) -> Result<ContentPayload> {
    match r {
        ContentRef::Empty => Ok(missing()),
        ContentRef::Text { text, .. } => {
            let d = decode_text(text.as_bytes());
            Ok(ContentPayload { exists: true, text: d.text, eol: d.eol, size: text.len() as u64, hash: sha1_hex(text.as_bytes()), ..missing() })
        }
        ContentRef::Worktree { root, path } => load_worktree(eng, root, path).await,
        ContentRef::Index { root, path, stage } => {
            let stage = stage.unwrap_or(0);
            if stage > 3 {
                return Err(RpcError::invalid(format!("Invalid index stage {stage}")));
            }
            match index_entry(eng, root, path, stage).await? {
                Some(o) => load_object(eng, root, path, &o).await,
                None => Ok(missing()),
            }
        }
        ContentRef::Revision { root, rev, path } => match tree_entry(eng, root, rev, path).await? {
            Some(o) => load_object(eng, root, path, &o).await,
            None => Ok(missing()),
        },
        ContentRef::Shelf { project, shelf_id, root, path, side } => {
            Ok(match crate::modules::shelf::load_content(eng, project, shelf_id, root, path, side).await? {
                Some(b) => payload(&b, Some(path)),
                None => missing(),
            })
        }
    }
}

/// 原始字节，不限大小与类型。只支持普通文件，符号链接与子模块没有可复制的内容。
async fn load_bytes(eng: &Arc<Engine>, r: &ContentRef) -> Result<Vec<u8>> {
    let gone = || RpcError::not_found("Content not found");
    let (root, path, object) = match r {
        ContentRef::Index { root, path, stage } => (root, path, index_entry(eng, root, path, stage.unwrap_or(0)).await?),
        ContentRef::Revision { root, rev, path } => (root, path, tree_entry(eng, root, rev, path).await?),
        ContentRef::Worktree { root, path } => {
            let abs = crate::util::join_repo_path(root, path)?;
            let meta = std::fs::symlink_metadata(&abs).map_err(|_| gone())?;
            return if meta.is_file() { Ok(std::fs::read(&abs)?) } else { Err(RpcError::invalid(format!("Not a regular file: {path}"))) };
        }
        ContentRef::Shelf { project, shelf_id, root, path, side } => {
            return crate::modules::shelf::load_content(eng, project, shelf_id, root, path, side).await?.ok_or_else(gone);
        }
        ContentRef::Empty | ContentRef::Text { .. } => return Err(RpcError::invalid("Unsupported source")),
    };
    let o = object.ok_or_else(gone)?;
    if o.mode == SUBMODULE_MODE || o.mode == SYMLINK_MODE {
        return Err(RpcError::invalid(format!("Not a regular file: {path}")));
    }
    object_bytes(eng, root, path, &o).await
}

fn missing() -> ContentPayload {
    ContentPayload { encoding: "UTF-8".into(), eol: "none".into(), ..Default::default() }
}

fn payload(bytes: &[u8], path: Option<&str>) -> ContentPayload {
    let mut p = ContentPayload { exists: true, size: bytes.len() as u64, hash: sha1_hex(bytes), ..missing() };
    p.binary = is_binary(bytes);
    if p.size > MAX_TEXT {
        p.too_large = true;
        if !p.binary {
            fill_text(&mut p, preview(bytes));
        }
        return p;
    }
    if p.binary {
        p.image_data_url = image_mime(bytes, path).map(|m| format!("data:{m};base64,{}", crate::util::base64(bytes)));
        return p;
    }
    fill_text(&mut p, bytes);
    p
}

fn fill_text(p: &mut ContentPayload, bytes: &[u8]) {
    let d = decode_text(bytes);
    p.text = d.text;
    p.encoding = d.encoding;
    p.bom = d.bom;
    p.eol = d.eol;
    p.lossy = d.lossy;
}

/// 两侧各自猜出的旧式编码不同时，按内容较多的一侧重新解码另一侧：
/// 短文本容易猜错，不统一会让未改动的行也显示为改动。
pub fn align_encodings(a: &mut ContentPayload, b: &mut ContentPayload) {
    let guessed = |p: &ContentPayload| p.exists && !p.binary && !p.bom && !p.text.is_empty() && p.encoding != "UTF-8";
    if a.encoding == b.encoding || !guessed(a) || !guessed(b) {
        return;
    }
    let (from, to) = if a.size >= b.size { (a, b) } else { (b, a) };
    let Ok(bytes) = encode_strict(&to.text, &to.encoding, false, "lf") else { return };
    let d = decode_as(&bytes, &from.encoding);
    if d.encoding == from.encoding {
        to.text = d.text;
        to.encoding = d.encoding;
        to.lossy = d.lossy;
    }
}

/// 在行边界截断，免得切开一个字符或让最后一行看似有改动。
fn preview(bytes: &[u8]) -> &[u8] {
    let head = &bytes[..bytes.len().min(PREVIEW)];
    head.iter().rposition(|b| *b == b'\n').map_or(head, |i| &head[..=i])
}

/// 优先看文件头，扩展名可能是错的；没有可靠文件头的格式才看扩展名。
fn image_mime(b: &[u8], path: Option<&str>) -> Option<&'static str> {
    let ext = path.and_then(|p| p.rsplit_once('.')).map(|x| x.1.to_ascii_lowercase()).unwrap_or_default();
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.len() > 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.len() > 12 && &b[4..8] == b"ftyp" && matches!(&b[8..12], b"avif" | b"avis") {
        Some("image/avif")
    } else if b.starts_with(b"BM") && ext == "bmp" {
        Some("image/bmp")
    } else if b.starts_with(&[0, 0, 1, 0]) && ext == "ico" {
        Some("image/x-icon")
    } else {
        None
    }
}

async fn load_worktree(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<ContentPayload> {
    let abs = crate::util::join_repo_path(root, path)?;
    let Ok(meta) = std::fs::symlink_metadata(&abs) else { return Ok(missing()) };
    if meta.file_type().is_symlink() {
        let mut p = payload(link_target(&abs)?.as_bytes(), None);
        p.is_symlink = true;
        return Ok(p);
    }
    if meta.is_dir() {
        // 子模块以“一行提交哈希”参与比较，与父仓库中记录的指针对应。
        // 先确认它自己是仓库，否则 git 会向上找到父仓库的 HEAD。
        if path.is_empty() || !abs.join(".git").exists() {
            return Ok(missing());
        }
        return Ok(crate::base::head(eng, &abs).await?.map(|h| submodule(&h)).unwrap_or_else(missing));
    }
    if meta.len() > MAX_TEXT {
        let head = read_head(&abs)?;
        let mut p = ContentPayload { exists: true, too_large: true, size: meta.len(), hash: hash_file(&abs)?, binary: is_binary(&head), ..missing() };
        if !p.binary {
            fill_text(&mut p, preview(&head));
        }
        return Ok(p);
    }
    Ok(payload(&std::fs::read(&abs)?, Some(path)))
}

fn link_target(abs: &Path) -> Result<String> {
    let t = std::fs::read_link(abs)?.to_string_lossy().into_owned();
    // git 在链接 blob 里总是用正斜杠。
    Ok(if cfg!(windows) { t.replace('\\', "/") } else { t })
}

fn submodule(hash: &str) -> ContentPayload {
    let mut p = payload(format!("{hash}\n").as_bytes(), None);
    p.submodule_commit = Some(hash.to_string());
    p
}

fn hash_file(p: &Path) -> Result<String> {
    use sha1::Digest;
    use std::io::Read;
    let mut f = std::fs::File::open(p)?;
    let (mut h, mut buf) = (sha1::Sha1::new(), vec![0u8; 1 << 20]);
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        h.update(&buf[..n]);
    }
}

fn read_head(p: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut v = vec![];
    std::fs::File::open(p)?.take(PREVIEW as u64).read_to_end(&mut v)?;
    Ok(v)
}

/// 对象库中的一个条目。
#[derive(Debug, Clone, PartialEq)]
pub struct Object {
    pub mode: String,
    pub oid: String,
}

pub async fn index_entry(eng: &Arc<Engine>, root: &Path, path: &str, stage: u8) -> Result<Option<Object>> {
    let o = GitCmd::new(eng, root, "ls-files").args(["-s", "-z"]).paths([path]).env("GIT_LITERAL_PATHSPECS", "1").silent().run_ok().await?;
    for e in crate::base::split_z(&o.stdout) {
        let Some((meta, p)) = e.split_once('\t') else { continue };
        let f: Vec<&str> = meta.split(' ').collect();
        if p == path && f.len() == 3 && f[2] == stage.to_string() {
            return Ok(Some(Object { mode: f[0].into(), oid: f[1].into() }));
        }
    }
    Ok(None)
}

pub async fn tree_entry(eng: &Arc<Engine>, root: &Path, rev: &str, path: &str) -> Result<Option<Object>> {
    crate::base::check_ref(rev)?;
    let t = GitCmd::new(eng, root, "rev-parse").args(["--verify", "--quiet", "--end-of-options"]).arg(format!("{rev}^{{tree}}")).silent().run().await?;
    if !t.ok() {
        // 空仓库的 HEAD 不存在是正常状态，其余解析失败要让用户知道。
        if rev == "HEAD" {
            return Ok(None);
        }
        return Err(RpcError::not_found(format!("Unknown revision {rev}")));
    }
    let tree = t.text().trim().to_string();
    let o = GitCmd::new(eng, root, "ls-tree").args(["-z", "--full-tree", tree.as_str()]).paths([path]).env("GIT_LITERAL_PATHSPECS", "1").silent().run_ok().await?;
    for e in crate::base::split_z(&o.stdout) {
        let Some((meta, p)) = e.split_once('\t') else { continue };
        let f: Vec<&str> = meta.split(' ').collect();
        if p == path && f.len() == 3 && f[1] != "tree" {
            return Ok(Some(Object { mode: f[0].into(), oid: f[2].into() }));
        }
    }
    Ok(None)
}

async fn load_object(eng: &Arc<Engine>, root: &Path, path: &str, o: &Object) -> Result<ContentPayload> {
    if o.mode == SUBMODULE_MODE {
        return Ok(submodule(&o.oid));
    }
    let size: u64 = GitCmd::new(eng, root, "cat-file").args(["-s", o.oid.as_str()]).silent().run_ok().await?.text().trim().parse().unwrap_or(0);
    if size > MAX_OBJECT {
        // 不为算哈希载入整个大对象；对象 id 足以判断两侧是否相同。
        return Ok(ContentPayload { exists: true, too_large: true, size, hash: o.oid.clone(), ..missing() });
    }
    let mut p = payload(&object_bytes(eng, root, path, o).await?, Some(path));
    p.is_symlink = o.mode == SYMLINK_MODE;
    Ok(p)
}

/// 读取对象并按检出规则转换（换行、编码、LFS 等），使其可与工作区文件直接比较。
/// 过滤器失败（例如未安装 git-lfs 且标为 required）时返回原始内容，如实显示指针。
pub async fn object_bytes(eng: &Arc<Engine>, root: &Path, path: &str, o: &Object) -> Result<Vec<u8>> {
    if o.mode != SYMLINK_MODE {
        let r = GitCmd::new(eng, root, "cat-file").args(["--filters".to_string(), format!("--path={path}"), o.oid.clone()]).silent().run().await?;
        if r.ok() {
            return Ok(r.stdout);
        }
    }
    Ok(GitCmd::new(eng, root, "cat-file").args(["blob", o.oid.as_str()]).silent().run_ok().await?.stdout)
}

/// 一次取得文件的基准与工作区内容，用于按块归属、部分提交、部分回滚。
pub struct TextPair {
    pub base_raw: Vec<u8>,
    pub work_raw: Vec<u8>,
    pub base: crate::util::DecodedText,
    pub work: crate::util::DecodedText,
}

impl TextPair {
    /// 任意一侧是二进制或过大时返回 None。
    pub fn new(base_raw: Vec<u8>, work_raw: Vec<u8>) -> Option<Self> {
        if base_raw.len() as u64 > MAX_TEXT || work_raw.len() as u64 > MAX_TEXT || is_binary(&base_raw) || is_binary(&work_raw) {
            return None;
        }
        let work = decode_text(&work_raw);
        let base = decode_as(&base_raw, &work.encoding);
        Some(Self { base_raw, work_raw, base, work })
    }
}

fn check_expected(abs: &Path, expected: Option<&str>) -> Result<Option<Vec<u8>>> {
    let changed = || RpcError::new("fileChanged", "File has been changed on disk");
    let meta = std::fs::symlink_metadata(abs).ok();
    if meta.as_ref().map(|m| !m.is_file()).unwrap_or(false) {
        return Err(RpcError::invalid(format!("Not a regular file: {}", abs.display())));
    }
    let old = if meta.is_some() { Some(std::fs::read(abs)?) } else { None };
    match (&old, expected.filter(|e| !e.is_empty())) {
        (None, None) => Ok(None),
        (Some(b), Some(e)) if sha1_hex(b) == e => Ok(old),
        _ => Err(changed()),
    }
}

fn save(a: &SaveArgs) -> Result<String> {
    let abs = crate::util::join_repo_path(&a.file.root, &a.file.path)?;
    if abs == a.file.root {
        return Err(RpcError::invalid("Empty path"));
    }
    let old = check_expected(&abs, a.expected_hash.as_deref())?;
    let bytes = encode_like(&a.text, &a.encoding, a.bom, &a.eol, old.as_deref())?;
    write_worktree(&abs, &bytes)?;
    Ok(sha1_hex(&bytes))
}

/// 覆盖工作区文件：先写同目录临时文件再改名，并保留原权限位。
/// Windows 上目标被其他程序打开而无法改名时退回原地写入。
pub fn write_worktree(abs: &Path, data: &[u8]) -> Result<()> {
    let dir = abs.parent().ok_or_else(|| RpcError::invalid("No parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let tmp: PathBuf = dir.join(format!(".gitloom-tmp-{}", crate::util::random_id()));
    let staged = std::fs::write(&tmp, data).and_then(|_| match std::fs::metadata(abs) {
        Ok(m) => std::fs::set_permissions(&tmp, m.permissions()),
        Err(_) => Ok(()),
    });
    // 临时文件都写不下（如磁盘已满）时绝不能去截断原文件。
    if let Err(e) = staged {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    if std::fs::rename(&tmp, abs).is_err() {
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(abs, data)?;
    }
    Ok(())
}
