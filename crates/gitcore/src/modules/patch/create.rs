//! 生成 git 格式补丁。差异由系统 git 计算，这里负责拼出两侧内容并改写头部路径。
use super::parse::{quote, unquote};
use super::PatchSource;
use crate::base::{check_ref, rev_parse, split_z, EMPTY_TREE};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::{store::tracked_blocks, tracker};
use crate::modules::commit::index::write_blob_with;
use crate::modules::content::{self, Object, TextPair};
use crate::modules::diff::{path_matches, MAX_PATHSPEC};
use crate::selection;
use crate::types::CommitItem;
use crate::util::{decode_text, join_repo_path, random_id};
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

pub async fn create(eng: &Arc<Engine>, project: &Arc<Project>, source: PatchSource, reverse: bool, base: Option<PathBuf>) -> Result<String> {
    let roots = project.roots.read().clone();
    let known = |r: &Path| if roots.iter().any(|x| x == r) { Ok(()) } else { Err(RpcError::invalid(format!("Not a repository of this project: {}", r.display()))) };
    let base = base.unwrap_or_else(|| if roots.len() == 1 { roots[0].clone() } else { project.path.clone() });
    if !base.is_absolute() {
        return Err(RpcError::invalid(format!("Not an absolute path: {}", base.display())));
    }
    let mut out = String::new();
    match source {
        PatchSource::Local { items } => {
            let mut by_root: BTreeMap<PathBuf, Vec<CommitItem>> = BTreeMap::new();
            for it in items {
                known(&it.root)?;
                by_root.entry(it.root.clone()).or_default().push(it);
            }
            for (root, items) in by_root {
                let bytes = local(eng, project, &root, &items, reverse).await?;
                out += &finish(&bytes, &root, &base)?;
            }
        }
        PatchSource::Commits { commits } => {
            let mut by_root: Vec<(PathBuf, Vec<String>)> = vec![];
            for c in commits {
                known(&c.root)?;
                check_ref(&c.hash)?;
                match by_root.iter_mut().find(|r| r.0 == c.root) {
                    Some(r) => r.1.push(c.hash),
                    None => by_root.push((c.root, vec![c.hash])),
                }
            }
            let mut messages = vec![];
            let mut body = String::new();
            for (root, hashes) in by_root {
                let hashes = in_order(eng, &root, hashes).await?;
                for h in &hashes {
                    messages.push(GitCmd::new(eng, &root, "log").args(["-1", "--format=%B"]).arg(h).arg("--").silent().run_ok().await?.text().trim().to_string());
                }
                let bytes = commits_diff(eng, &root, &hashes, reverse).await?;
                body += &finish(&bytes, &root, &base)?;
            }
            messages.retain(|m| !m.is_empty());
            if !messages.is_empty() && !body.is_empty() {
                out += &header(&messages.join("\n\n"));
            }
            out += &body;
        }
        PatchSource::Range { root, from, to, paths } => {
            known(&root)?;
            check_ref(&from)?;
            to.as_deref().map(check_ref).transpose()?;
            for r in [Some(&from), to.as_ref()].into_iter().flatten() {
                require(eng, &root, r).await?;
            }
            let bytes = diff(eng, &root, Scope::default(), Some(&from), to.as_deref(), paths.as_deref().unwrap_or(&[]), reverse).await?;
            out += &finish(&bytes, &root, &base)?;
        }
        PatchSource::CommitFiles { root, hash, parent, paths } => {
            known(&root)?;
            check_ref(&hash)?;
            require(eng, &root, &hash).await?;
            let parent = match parent {
                Some(p) => {
                    check_ref(&p)?;
                    require(eng, &root, &p).await?;
                    p
                }
                None => first_parent(eng, &root, &hash).await?,
            };
            let bytes = if paths.is_empty() { vec![] } else { diff(eng, &root, Scope::default(), Some(&parent), Some(&hash), &paths, reverse).await? };
            out += &finish(&bytes, &root, &base)?;
        }
    }
    Ok(out)
}

/// 邮件头形式的提交说明；避免说明里的内容被当成补丁起始行。
fn header(message: &str) -> String {
    let safe: Vec<String> = message
        .lines()
        .map(|l| if ["diff --git ", "--- ", "*** ", "Index: ", "IDEA additional info:"].iter().any(|p| l.starts_with(p)) || l == "---" { format!(" {l}") } else { l.to_string() })
        .collect();
    format!("Subject: [PATCH] {}\n---\n", safe.join("\n"))
}

async fn require(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<()> {
    match rev == EMPTY_TREE || rev_parse(eng, root, rev).await?.is_some() {
        true => Ok(()),
        false => Err(RpcError::not_found(format!("Unknown revision {rev}"))),
    }
}

async fn first_parent(eng: &Arc<Engine>, root: &Path, hash: &str) -> Result<String> {
    let p = format!("{hash}^1");
    Ok(rev_parse(eng, root, &p).await?.unwrap_or_else(|| EMPTY_TREE.to_string()))
}

/// 临时暂存区与临时对象目录：生成补丁不应在用户仓库里留下任何东西。
#[derive(Default)]
struct Scope {
    dir: Option<PathBuf>,
    objects: Option<OsString>,
}

impl Drop for Scope {
    fn drop(&mut self) {
        if let Some(d) = &self.dir {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}

impl Scope {
    async fn new(eng: &Arc<Engine>, root: &Path) -> Result<Self> {
        let objects = GitCmd::new(eng, root, "rev-parse").args(["--git-path", "objects"]).silent().run_ok().await?.text().trim_end_matches(['\n', '\r']).to_string();
        let dir = eng.data_dir.join("tmp").join(format!("patch-{}", random_id()));
        std::fs::create_dir_all(dir.join("objects"))?;
        let objects = root.join(objects);
        // 路径含分隔符时 git 支持 C 风格引号。
        let text = objects.to_string_lossy().replace('\\', "/");
        let sep = if cfg!(windows) { ';' } else { ':' };
        let quoted = if text.contains(sep) || text.starts_with('"') { format!("\"{}\"", text.replace('"', "\\\"")) } else { text };
        Ok(Self { dir: Some(dir), objects: Some(quoted.into()) })
    }

    fn cmd(&self, eng: &Arc<Engine>, root: &Path, name: &str, index: &str) -> GitCmd {
        self.env(GitCmd::new(eng, root, name)).env("GIT_LITERAL_PATHSPECS", "1").env("GIT_INDEX_FILE", self.dir.as_deref().unwrap_or(Path::new("")).join(index)).silent()
    }

    fn env(&self, c: GitCmd) -> GitCmd {
        match (&self.dir, &self.objects) {
            (Some(d), Some(o)) => c.env("GIT_OBJECT_DIRECTORY", d.join("objects")).env("GIT_ALTERNATE_OBJECT_DIRECTORIES", o.clone()),
            _ => c,
        }
    }

    async fn write_tree(&self, eng: &Arc<Engine>, root: &Path, index: &str) -> Result<String> {
        Ok(self.cmd(eng, root, "write-tree", index).run_ok().await?.text().trim().to_string())
    }
}

/// `from`/`to` 之间的补丁。`paths` 非空时只保留涉及这些路径的文件，重命名的两侧都会带上。
async fn diff(eng: &Arc<Engine>, root: &Path, scope: Scope, from: Option<&str>, to: Option<&str>, paths: &[String], reverse: bool) -> Result<Vec<u8>> {
    let out = diff_with(eng, root, &scope, from, to, paths, reverse, &[]).await?;
    let odd = opaque(&out);
    if odd.is_empty() {
        return Ok(out);
    }
    let dir = eng.data_dir.join("tmp").join(format!("patch-{}", random_id()));
    std::fs::create_dir_all(&dir)?;
    let attributes = dir.join("attributes");
    let _tmp = Scope { dir: Some(dir), objects: None };
    let config = as_binary(eng, root, &odd, &attributes).await?;
    diff_with(eng, root, &scope, from, to, paths, reverse, &config).await
}

/// `config`：额外的 `-c` 配置。
#[allow(clippy::too_many_arguments)]
async fn diff_with(eng: &Arc<Engine>, root: &Path, scope: &Scope, from: Option<&str>, to: Option<&str>, paths: &[String], reverse: bool, config: &[String]) -> Result<Vec<u8>> {
    let cmd = || {
        let mut c = scope.env(GitCmd::new(eng, root, "diff")).env("GIT_LITERAL_PATHSPECS", "1").config("diff.noprefix=false").config("diff.mnemonicPrefix=false").config("diff.suppressBlankEmpty=false").args([
            "-M",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "--diff-algorithm=myers",
            "--inter-hunk-context=0",
        ]);
        for r in [from, to].into_iter().flatten() {
            c = c.arg(r);
        }
        for x in config {
            c = c.config(x.clone());
        }
        c.silent()
    };
    if paths.iter().any(|p| p.trim_end_matches('/').is_empty()) || paths.is_empty() {
        return patch_of(cmd(), reverse).paths([""; 0]).run_ok().await.map(|o| o.stdout);
    }
    // 只给新路径会把重命名拆成新增，因此先按完整结果找出要带上的旧路径。
    let all = cmd().args(["--name-status", "-z", "--"]).run_ok().await?;
    let mut wanted: Vec<String> = vec![];
    for c in crate::base::parse_name_status(&all.stdout) {
        if path_matches(&c.path, paths) || c.old_path.as_deref().is_some_and(|p| path_matches(p, paths)) {
            wanted.extend(c.old_path);
            wanted.push(c.path);
        }
    }
    if wanted.is_empty() {
        return Ok(vec![]);
    }
    // 路径太多时命令行放不下，改为整体输出后过滤。
    if wanted.iter().map(|p| p.len() + 1).sum::<usize>() > MAX_PATHSPEC {
        let full = patch_of(cmd(), reverse).paths([""; 0]).run_ok().await?.stdout;
        return Ok(filter_sections(&full, paths));
    }
    Ok(patch_of(cmd(), reverse).paths(wanted).run_ok().await?.stdout)
}

/// 调用者须接着用 `paths` 补上 `--`，否则与文件同名的引用会有歧义。
fn patch_of(c: GitCmd, reverse: bool) -> GitCmd {
    let c = c.args(["-p", "-U3", "--binary", "--full-index"]);
    // `-R` 会连前缀一起对调，先反着给才能得到通常的 a/ b/。
    if reverse {
        c.args(["-R", "--src-prefix=b/", "--dst-prefix=a/"])
    } else {
        c.args(["--src-prefix=a/", "--dst-prefix=b/"])
    }
}

/// 解码补丁文件，保留原始换行：补丁行里的 `\r` 是内容的一部分。
/// 各文件的编码可能不同，因此逐个文件解码；仍有字节无法还原时报错，否则替代字符会被当作内容写进工作区。
pub fn decode(bytes: &[u8]) -> Result<String> {
    let whole = decode_text(bytes);
    if !whole.lossy && (whole.bom || whole.encoding == "UTF-8") {
        return Ok(super::decode_raw(bytes, &whole.encoding));
    }
    // 路径、说明常是 UTF-8，混在一起会让猜测落空，只看不是 UTF-8 的行。
    let odd: Vec<&[u8]> = bytes.split(|b| *b == b'\n').filter(|l| std::str::from_utf8(l).is_err()).collect();
    let hint = if whole.bom || odd.is_empty() { whole.encoding } else { decode_text(&odd.join(&b'\n')).encoding };
    let sections = sections(bytes);
    let intro = &bytes[..bytes.len() - sections.iter().map(|s| s.len()).sum::<usize>()];
    let d = content::decode_as(intro, &hint);
    if d.lossy {
        return Err(lossy());
    }
    let mut out = super::decode_raw(intro, &d.encoding);
    for s in sections {
        // 路径与内容的编码可能不同：git 按原样输出 UTF-8 路径。
        let (raw_names, body) = s.split_at(head_len(s));
        let encoding = encoding_of(body, Some(&hint)).ok_or_else(lossy)?;
        let names = content::decode_as(raw_names, &encoding);
        if names.lossy {
            return Err(lossy());
        }
        // 带有 `Index:` 与分隔线的补丁由本应用或 IDEA 生成，编码已按需记在附加段里，文件本身可能整体转过码。
        if encoding != "UTF-8" && !out.trim_end_matches(['\r', '\n']).ends_with("=====") {
            out += &charset_info(&encoding);
        }
        out += &super::decode_raw(raw_names, &names.encoding);
        out += &super::decode_raw(body, &encoding);
    }
    Ok(out)
}

fn lossy() -> RpcError {
    RpcError::new("lossyText", "The patch contains bytes that cannot be represented as text")
}

/// IDEA 记录文件编码的附加段。补丁文本本身不带编码，新建文件时据此还原字节。
fn charset_info(encoding: &str) -> String {
    format!("IDEA additional info:\nSubsystem: com.intellij.openapi.diff.impl.patch.CharsetEP\n<+>{encoding}\n")
}

/// 补丁块的编码；无法用一种编码无损表示时返回 None。`hint` 为整个补丁文件的编码，给出时放宽判断。
fn encoding_of(body: &[u8], hint: Option<&str>) -> Option<String> {
    let lines = |skip: u8| -> Vec<&[u8]> { body.split(|b| *b == b'\n').filter(|l| matches!(l.first(), Some(b' ' | b'+' | b'-')) && l[0] != skip).map(|l| &l[1..]).collect() };
    let all = lines(0);
    let text = all.join(&b'\n');
    if std::str::from_utf8(&text).is_ok() {
        return Some("UTF-8".into());
    }
    let d = hint.map_or_else(|| decode_text(&text), |h| content::decode_as(&text, h));
    if d.lossy {
        return None;
    }
    // 解码不报错不等于正确：同时有 UTF-8 行时，它们会被按另一种编码读成乱码。
    // 双字节编码的短行可能碰巧是合法的双字节 UTF-8，因此只认三字节以上的字符。
    let single = encoding_rs::Encoding::for_label(d.encoding.as_bytes()).is_some_and(|e| e.is_single_byte());
    let utf8 = |l: &[u8]| !l.is_ascii() && std::str::from_utf8(l).is_ok_and(|s| s.chars().all(|c| c.is_ascii() || single || c as u32 >= 0x800));
    if all.iter().any(|l| utf8(l)) {
        return None;
    }
    if hint.is_none() {
        // 内容太短时猜测不可靠，不能据此认为两侧编码不同。
        let sides = [b'+', b'-'].map(|s| lines(s).join(&b'\n'));
        let long = sides.iter().all(|s| s.iter().filter(|b| !b.is_ascii()).count() >= 32);
        if long && decode_text(&sides[0]).encoding != decode_text(&sides[1]).encoding {
            return None;
        }
    }
    Some(d.encoding)
}

/// 补丁中无法作为文本输出的文件，含重命名的两侧路径。
pub fn opaque(bytes: &[u8]) -> Vec<String> {
    sections(bytes)
        .into_iter()
        .filter(|s| encoding_of(&s[head_len(s)..], None).is_none())
        .flat_map(|s| {
            let (a, b, _) = names(s);
            [a, b]
        })
        .collect()
}

/// 让 git 把这些文件当作二进制输出，字节才能原样还原。返回所需的 `-c` 配置，其中 `core.attributesFile` 指向写好的 `file`。
pub async fn as_binary(eng: &Arc<Engine>, root: &Path, paths: &[String], file: &Path) -> Result<Vec<String>> {
    // 代替了用户级的属性文件，要带上其中原有的内容。
    let global = GitCmd::new(eng, root, "var").arg("GIT_ATTR_GLOBAL").silent().run().await?;
    let mut out = if global.ok() { std::fs::read(global.text().trim_end_matches(['\n', '\r'])).unwrap_or_default() } else { vec![] };
    for p in paths {
        let mut literal = String::from("/");
        for c in p.chars() {
            if matches!(c, '*' | '?' | '[' | '\\') {
                literal.push('\\');
            }
            literal.push(c);
        }
        let q = quote(&literal);
        out.extend(if q.starts_with('"') { format!("\n{q} -diff") } else { format!("\n\"{q}\" -diff") }.into_bytes());
    }
    out.push(b'\n');
    std::fs::write(file, out)?;
    let mut config = vec![format!("core.attributesFile={}", file.display())];
    // 仓库自己的属性优先级更高。其中的 `diff=java` 之类会按文本比较，只能改驱动本身。
    let names: String = paths.iter().flat_map(|p| [p.as_str(), "\0"]).collect();
    let set = GitCmd::new(eng, root, "check-attr").args(["-z", "--stdin", "diff"]).stdin(names).silent().run_ok().await?;
    for v in split_z(&set.stdout).chunks_exact(3).map(|c| &c[2]).filter(|v| !matches!(v.as_str(), "set" | "unset" | "unspecified")) {
        config.push(format!("diff.{v}.binary=true"));
    }
    Ok(config)
}

/// 每个文件一段；第一个文件之前的说明不包含在内。
fn sections(bytes: &[u8]) -> Vec<&[u8]> {
    const START: &[u8] = b"diff --git ";
    let mut starts: Vec<usize> = (0..bytes.len()).filter(|&i| (i == 0 || bytes[i - 1] == b'\n') && bytes[i..].starts_with(START)).collect();
    starts.push(bytes.len());
    starts.windows(2).map(|w| &bytes[w[0]..w[1]]).collect()
}

fn filter_sections(bytes: &[u8], paths: &[String]) -> Vec<u8> {
    let mut out = vec![];
    for s in sections(bytes) {
        let (a, b, _) = names(s);
        if path_matches(&a, paths) || path_matches(&b, paths) {
            out.extend_from_slice(s);
        }
    }
    out
}

/// 补丁块之前的头部长度。
fn head_len(section: &[u8]) -> usize {
    let mut end = 0;
    for l in section.split_inclusive(|b| *b == b'\n') {
        if l.starts_with(b"@@ ") || l.starts_with(b"GIT binary patch") || l.starts_with(b"Binary files ") {
            break;
        }
        end += l.len();
    }
    end
}

/// 头部的旧、新路径与头部长度。
fn names(section: &[u8]) -> (String, String, usize) {
    let end = head_len(section);
    let head = String::from_utf8_lossy(&section[..end]);
    // 头部由 git 生成，必然可解析；补一个空 hunk 让 `---`/`+++` 段完整。
    let text = if head.contains("\n--- ") { format!("{head}@@ -0,0 +0,0 @@\n") } else { head.into_owned() };
    match super::parse::parse_all(&text).ok().and_then(|v| v.into_iter().next()) {
        Some(p) => {
            let (o, n) = (p.file.old_path, p.file.new_path);
            let a = o.clone().or_else(|| n.clone()).unwrap_or_default();
            (a, n.or(o).unwrap_or_default(), end)
        }
        None => (String::new(), String::new(), end),
    }
}

/// 把 git 输出整理成最终文本：路径换成相对 `base`，加上 `Index:` 行，内容解码为文本。
pub(super) fn finish(bytes: &[u8], root: &Path, base: &Path) -> Result<String> {
    let prefix = Rebase::new(root, base)?;
    let mut out = String::with_capacity(bytes.len() + 256);
    for s in sections(bytes) {
        let (a, b, end) = names(s);
        let (a, b) = (prefix.map(&a), prefix.map(&b));
        let (qa, qb) = (quote(&format!("a/{a}")), quote(&format!("b/{b}")));
        // git 在含空格的名字后加制表符，便于其他工具识别文件名结尾。
        let tab = |n: &str| if n.contains(' ') { "\t" } else { "" };
        let body = &s[end..];
        let encoding = encoding_of(body, None).ok_or_else(lossy)?;
        out += &format!("Index: {}\n", quote(&b));
        if encoding != "UTF-8" {
            out += &charset_info(&encoding);
        }
        out += &format!("{}\n", "=".repeat(67));
        let head = String::from_utf8_lossy(&s[..end]);
        for (i, l) in head.split_terminator('\n').enumerate() {
            out += &match () {
                _ if i == 0 => format!("diff --git {qa} {qb}"),
                _ if l.starts_with("rename from ") => format!("rename from {}", quote(&a)),
                _ if l.starts_with("rename to ") => format!("rename to {}", quote(&b)),
                _ if l.starts_with("copy from ") => format!("copy from {}", quote(&a)),
                _ if l.starts_with("copy to ") => format!("copy to {}", quote(&b)),
                _ if l.starts_with("--- ") && unquote(l[4..].trim_end()) != "/dev/null" => format!("--- {qa}{}", tab(&a)),
                _ if l.starts_with("+++ ") && unquote(l[4..].trim_end()) != "/dev/null" => format!("+++ {qb}{}", tab(&b)),
                _ => l.to_string(),
            };
            out.push('\n');
        }
        out += &super::decode_raw(body, &encoding);
    }
    Ok(out)
}

/// 仓库内路径 → 相对补丁基准目录的路径。
struct Rebase {
    up: usize,
    /// 基准目录在仓库内时，需要从路径上去掉的部分。
    inside: Vec<String>,
    /// 仓库在基准目录内时，需要加上的部分。
    outside: Vec<String>,
}

impl Rebase {
    fn new(root: &Path, base: &Path) -> Result<Self> {
        let parts = |p: &Path| p.components().filter(|c| !matches!(c, Component::CurDir)).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>();
        let relate = |r: &Path, b: &Path| {
            let (r, b) = (parts(r), parts(b));
            let n = r.iter().zip(&b).take_while(|(x, y)| x == y).count();
            (r[n..].to_vec(), b[n..].to_vec(), n)
        };
        let mut v = relate(root, base);
        if !v.0.is_empty() && !v.1.is_empty() {
            // 可能只是写法不同（符号链接、Windows 大小写或短名）。
            if let (Ok(r), Ok(b)) = (root.canonicalize(), base.canonicalize()) {
                v = relate(&r, &b);
            }
        }
        if v.2 == 0 {
            return Err(RpcError::invalid(format!("Base path is on a different drive: {}", base.display())));
        }
        let up = if v.0.is_empty() { 0 } else { v.1.len() };
        Ok(Self { up, inside: if v.0.is_empty() { v.1 } else { vec![] }, outside: v.0 })
    }

    fn map(&self, path: &str) -> String {
        if self.inside.is_empty() {
            let mut p = vec![".."; self.up];
            p.extend(self.outside.iter().map(String::as_str));
            p.push(path);
            return p.join("/");
        }
        let segs: Vec<&str> = path.split('/').collect();
        let n = segs.iter().zip(&self.inside).take_while(|(a, b)| *a == b).count().min(segs.len() - 1);
        let mut p = vec![".."; self.inside.len() - n];
        p.extend(&segs[n..]);
        p.join("/")
    }
}

const INDEX: &str = "index";

/// 把这些对象登记到临时暂存区。
async fn update(scope: &Scope, eng: &Arc<Engine>, root: &Path, lines: &[(&Object, &str)]) -> Result<()> {
    let info: String = lines.iter().map(|(o, p)| format!("{} {}\t{p}\0", o.mode, o.oid)).collect();
    if !info.is_empty() {
        scope.cmd(eng, root, "update-index", INDEX).args(["--add", "--replace", "-z", "--index-info"]).stdin(info).run_ok().await?;
    }
    Ok(())
}

/// 本地改动：在临时暂存区里以 HEAD 为底叠加选中的内容，再与 HEAD 比较。
async fn local(eng: &Arc<Engine>, project: &Arc<Project>, root: &Path, items: &[CommitItem], reverse: bool) -> Result<Vec<u8>> {
    let scope = Scope::new(eng, root).await?;
    let head = rev_parse(eng, root, "HEAD").await?.unwrap_or_else(|| EMPTY_TREE.to_string());
    scope.cmd(eng, root, "read-tree", INDEX).arg(&head).run_ok().await?;

    let nul = |v: &[&str]| v.iter().flat_map(|p| p.bytes().chain([0])).collect::<Vec<u8>>();
    let removed: Vec<&str> = items.iter().filter_map(|i| i.old_path.as_deref()).filter(|p| !items.iter().any(|i| i.path == *p)).collect();
    if !removed.is_empty() {
        scope.cmd(eng, root, "update-index", INDEX).args(["--force-remove", "-z", "--stdin"]).stdin(nul(&removed)).run_ok().await?;
    }
    for it in items {
        join_repo_path(root, &it.path)?;
    }
    let whole: Vec<&str> = items.iter().filter(|i| i.selection.is_none()).map(|i| i.path.as_str()).collect();
    if !whole.is_empty() {
        scope.cmd(eng, root, "update-index", INDEX).args(["--add", "--remove", "--replace", "-z", "--stdin"]).stdin(nul(&whole)).run_ok().await?;
        if cfg!(windows) {
            keep_index_modes(eng, root, &scope, INDEX, &whole).await?;
        }
    }
    let mut lines = vec![];
    for it in items {
        let Some(sel) = &it.selection else { continue };
        let abs = join_repo_path(root, &it.path)?;
        let io = |e: std::io::Error| if e.kind() == std::io::ErrorKind::NotFound { RpcError::not_found(it.path.clone()) } else { e.into() };
        let whole_only = || RpcError::new("notPartial", format!("{} can only be included as a whole", it.path));
        if !std::fs::symlink_metadata(&abs).map_err(io)?.is_file() {
            return Err(whole_only());
        }
        let work = std::fs::read(&abs).map_err(io)?;
        selection::check_fresh(sel, &work)?;
        let old = it.old_path.as_deref().unwrap_or(&it.path);
        let entry = content::tree_entry(eng, root, "HEAD", old).await?;
        if entry.as_ref().is_some_and(|o| !o.mode.starts_with("100")) {
            return Err(whole_only());
        }
        let base = match &entry {
            Some(o) => content::object_bytes(eng, root, old, o).await?,
            None => vec![],
        };
        if let Some(o) = entry.as_ref().filter(|_| old != it.path) {
            // 换行是否转换取决于该路径在暂存区里的内容，重命名后的新路径此时还没有条目。
            update(&scope, eng, root, &[(o, &it.path)]).await?;
        }
        let pair = TextPair::new(base, work).ok_or_else(whole_only)?;
        // 相邻的行分属不同变更列表时，按已拆分的块合成才能保持行序。
        let blocks = tracked_blocks(project, root, &it.path, &pair.base.text, &pair.work.text).unwrap_or_else(|| tracker::whole(&pair.base.text, &pair.work.text, ""));
        let composed = tracker::compose(selection::split_lines(&pair.base.text).len(), &blocks, sel, true);
        let bytes = content::compose_onto_base(&pair, &composed.lines)?;
        let oid = write_blob_with(|c| scope.cmd(eng, root, c, INDEX), &it.path, bytes).await?;
        lines.push((Object { mode: entry.map_or("100644".to_string(), |e| e.mode), oid }, it.path.as_str()));
    }
    update(&scope, eng, root, &lines.iter().map(|(o, p)| (o, *p)).collect::<Vec<_>>()).await?;
    let tree = scope.write_tree(eng, root, INDEX).await?;
    diff(eng, root, scope, Some(&head), Some(&tree), &[], reverse).await
}

/// Windows 工作区没有可执行位，新增文件的模式以用户暂存区为准。
async fn keep_index_modes(eng: &Arc<Engine>, root: &Path, scope: &Scope, index: &str, paths: &[&str]) -> Result<()> {
    let staged = GitCmd::new(eng, root, "ls-files").args(["-s", "-z"]).silent().run_ok().await?;
    let exec: Vec<String> = split_z(&staged.stdout).into_iter().filter_map(|l| l.strip_prefix("100755 ").and_then(|l| l.split_once('\t')).map(|(_, p)| p.to_string())).filter(|p| paths.contains(&p.as_str())).collect();
    if !exec.is_empty() {
        let names: String = exec.iter().flat_map(|p| [p.as_str(), "\0"]).collect();
        scope.cmd(eng, root, "update-index", index).args(["--chmod=+x", "-z", "--stdin"]).stdin(names).run_ok().await?;
    }
    Ok(())
}

/// 按历史顺序（祖先在前）排列提交并去重。提交时间可能相同或倒挂，只能依赖拓扑序。
async fn in_order(eng: &Arc<Engine>, root: &Path, hashes: Vec<String>) -> Result<Vec<String>> {
    let mut full = vec![];
    for h in hashes {
        let id = rev_parse(eng, root, &h).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision {h}")))?;
        if !full.contains(&id) {
            full.push(id);
        }
    }
    if full.len() < 2 {
        return Ok(full);
    }
    // 选中的提交可能很多，经 stdin 传入以免超出 Windows 命令行长度。
    let mut revs = full.join("\n");
    if let Some(b) = crate::modules::rewrite::common_ancestor(eng, root, &full).await? {
        // stdin 里 `--not` 自 git 2.42 才支持，`^提交` 一直可用；基准自身也要列出，因此逐个排除它的父提交。
        let parents = GitCmd::new(eng, root, "rev-list").args(["--parents", "-1", &b, "--"]).silent().run_ok().await?.text();
        parents.split_whitespace().skip(1).for_each(|p| revs += &format!("\n^{p}"));
    }
    let list = GitCmd::new(eng, root, "rev-list").args(["--topo-order", "--reverse", "--stdin"]).stdin(revs + "\n").silent().run_ok().await?.text();
    let pos: HashMap<&str, usize> = list.lines().enumerate().map(|(i, l)| (l.trim(), i)).collect();
    full.sort_by_key(|h| pos.get(h.as_str()).copied().unwrap_or(0));
    Ok(full)
}

#[derive(Debug, Clone, PartialEq)]
struct Entry {
    mode: String,
    id: String,
    path: String,
}

/// 多个提交合成一个补丁：每个文件取最早一次改动之前与最后一次改动之后的内容。
async fn commits_diff(eng: &Arc<Engine>, root: &Path, hashes: &[String], reverse: bool) -> Result<Vec<u8>> {
    if let [h] = hashes {
        let parent = first_parent(eng, root, h).await?;
        return diff(eng, root, Scope::default(), Some(&parent), Some(h), &[], reverse).await;
    }
    let mut files: Vec<(Option<Entry>, Option<Entry>)> = vec![];
    for h in hashes {
        let parent = first_parent(eng, root, h).await?;
        let raw = GitCmd::new(eng, root, "diff-tree").args(["-r", "--raw", "-z", "-M", "--no-abbrev", "--no-commit-id"]).arg(&parent).arg(h).arg("--").silent().run_ok().await?;
        for (old, new) in parse_raw(&split_z(&raw.stdout)) {
            let seen = files.iter_mut().find(|f| match (&f.1, &old) {
                (Some(a), Some(o)) => a.path == o.path,
                // 先删除后又加回来的文件。
                (None, None) => f.0.as_ref().map(|b| &b.path) == new.as_ref().map(|n| &n.path),
                _ => false,
            });
            match seen {
                Some(f) => f.1 = new,
                None => files.push((old, new)),
            }
        }
    }
    let scope = Scope::new(eng, root).await?;
    let mut trees = vec![];
    for (name, side) in [("before", 0), ("after", 1)] {
        let mut info = vec![];
        for f in files.iter().filter(|f| f.0 != f.1) {
            if let Some(e) = if side == 0 { &f.0 } else { &f.1 } {
                info.extend(format!("{} {}\t{}\0", e.mode, e.id, e.path).into_bytes());
            }
        }
        scope.cmd(eng, root, "read-tree", name).arg("--empty").run_ok().await?;
        scope.cmd(eng, root, "update-index", name).args(["-z", "--index-info"]).stdin(info).run_ok().await?;
        trees.push(scope.write_tree(eng, root, name).await?);
    }
    diff(eng, root, scope, Some(&trees[0]), Some(&trees[1]), &[], reverse).await
}

/// 解析 `--raw -z`：`:mode mode id id status` 后跟一个或两个路径。
fn parse_raw(v: &[String]) -> Vec<(Option<Entry>, Option<Entry>)> {
    let mut out = vec![];
    let mut it = v.iter();
    while let Some(meta) = it.next() {
        let m: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        let (&[m1, m2, i1, i2, st], Some(p1)) = (&m[..], it.next()) else { break };
        let moved = st.starts_with(['R', 'C']);
        let p2 = if moved { it.next().unwrap_or(p1) } else { p1 };
        let e = |mode: &str, id: &str, path: &String| (mode != "000000").then(|| Entry { mode: mode.into(), id: id.into(), path: path.clone() });
        out.push((if st.starts_with('C') { None } else { e(m1, i1, p1) }, e(m2, i2, p2)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rebase_paths() {
        #[cfg(unix)]
        let p = |s: &str| PathBuf::from(s);
        #[cfg(windows)]
        let p = |s: &str| PathBuf::from(format!("C:{}", s.replace('/', "\\")));
        let map = |r: &str, b: &str, f: &str| Rebase::new(&p(r), &p(b)).unwrap().map(f);
        assert_eq!(map("/w/repo", "/w/repo", "a/b.txt"), "a/b.txt");
        assert_eq!(map("/w/repo", "/w", "a/b.txt"), "repo/a/b.txt");
        assert_eq!(map("/w/repo", "/w/repo/a", "a/b.txt"), "b.txt");
        assert_eq!(map("/w/repo", "/w/repo/a/c", "a/b.txt"), "../b.txt");
        assert_eq!(map("/w/repo", "/w/repo/a", "x.txt"), "../x.txt");
        assert_eq!(map("/w/r1", "/w/r2", "x.txt"), "../r1/x.txt");
    }
}
