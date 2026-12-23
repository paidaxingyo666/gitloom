//! 搁置与补丁文件之间的转换。
use super::apply::TempDir;
use super::capture::{self, work_path, LINK};
use super::store::{Entry, HunkRec, Meta, Side, Store, Writer, SYNC_LIMIT};
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::content::encode_like;
use crate::modules::patch::{self, FilePatch, Parsed, PatchHunk, PatchLine};
use crate::types::FileStatus;
use crate::util;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 递归收集 `.patch` / `.diff`；直接选中的文件不限扩展名。
pub fn collect(paths: &[String]) -> Vec<PathBuf> {
    fn walk(d: &Path, out: &mut Vec<PathBuf>) {
        let mut v: Vec<_> = std::fs::read_dir(d).into_iter().flatten().flatten().collect();
        v.sort_by_key(|e| e.file_name());
        for e in v {
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => walk(&p, out),
                Ok(t) if t.is_file() && p.extension().is_some_and(|x| x.eq_ignore_ascii_case("patch") || x.eq_ignore_ascii_case("diff")) => out.push(p),
                _ => {}
            }
        }
    }
    let mut out = vec![];
    for p in paths.iter().map(PathBuf::from) {
        if p.is_dir() {
            walk(&p, &mut out);
        } else {
            out.push(p);
        }
    }
    out
}

/// 导入一个补丁文件为一份搁置；不含任何改动时返回 None。`only` 为补丁中的序号，缺省取全部。
pub async fn import(eng: &Arc<Engine>, project: &Project, store: &Store, file: &Path, only: Option<&[usize]>, description: Option<&str>) -> Result<Option<String>> {
    let text = patch::decode(&std::fs::read(file)?)?;
    let mut parsed = patch::parse_all(&text)?;
    if let Some(only) = only {
        let mut n = 0;
        parsed.retain(|_| {
            n += 1;
            only.contains(&(n - 1))
        });
    }
    if parsed.is_empty() {
        return Ok(None);
    }
    let w = store.writer(parsed.len() <= SYNC_LIMIT)?;
    let mut files = vec![];
    for (n, p) in parsed.iter().enumerate() {
        files.push(import_file(eng, project, &w, n, p).await?);
    }
    let time = std::fs::metadata(file)?.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
    let description = description.map(str::to_string).or_else(|| file.file_stem().map(|s| s.to_string_lossy().replace('_', " "))).unwrap_or_default();
    let meta = Meta { version: 1, description, time: time.unwrap_or_else(util::now_ms), recycled: false, deleted: false, to_delete: false, files };
    w.commit(&meta).map(Some)
}

async fn import_file(eng: &Arc<Engine>, project: &Project, w: &Writer, n: usize, p: &Parsed) -> Result<Entry> {
    let fp = &p.file;
    let new = fp.new_path.clone().or_else(|| fp.old_path.clone()).ok_or_else(|| RpcError::invalid("Patch without file name"))?;
    let old = fp.old_path.clone().unwrap_or_else(|| new.clone());
    let (root, prefix) = locate(project, &old)?;
    let strip = |p: &str| p.strip_prefix(&prefix).unwrap_or(p).to_string();
    let (path, src) = (strip(&new), strip(&old));
    work_path(&root, &path)?;
    work_path(&root, &src)?;
    if [p.old_mode, p.new_mode].contains(&Some(0o160000)) {
        return Err(RpcError::new("unsupported", format!("Submodule changes cannot be shelved: {path}")));
    }
    let mut e = Entry { root: root.clone(), path: path.clone(), status: fp.status, binary: fp.binary, ..Default::default() };
    if fp.status == FileStatus::Renamed && src != path {
        e.old_path = Some(src.clone());
    }
    e.hunks = (!fp.binary).then(|| fp.hunks.iter().map(to_rec).collect());
    e.binary_patch = fp.binary.then(|| fp.raw.clone());
    let head = head_side(eng, &root, &src).await?;
    let (old_mode, new_mode) = modes(p, head.as_ref().map(|h| h.0.as_str()));
    let work = capture::read_work(&root, &src).ok().flatten().filter(|f| f.link == (old_mode == LINK)).map(|f| f.bytes);
    let head = head.filter(|h| (h.0 == LINK) == (old_mode == LINK)).map(|h| h.1);
    let mut sides: Option<(Option<Vec<u8>>, Option<Vec<u8>>)> = None;
    if fp.binary {
        let cands = if fp.status == FileStatus::Added { vec![None] } else { vec![head, work] };
        for c in cands {
            if c.is_none() && fp.status != FileStatus::Added {
                continue;
            }
            if let Some(b) = apply_binary(eng, &root, &e, c.as_deref(), &fp.raw).await? {
                sides = Some((c, (fp.status != FileStatus::Deleted).then_some(b)));
                break;
            }
        }
    } else {
        let whole = |old: bool| p.whole_bytes(old).ok_or_else(|| RpcError::new("unencodable", format!("The content cannot be represented in the encoding recorded in the patch: {path}")));
        match fp.status {
            FileStatus::Added => sides = Some((None, Some(whole(false)?))),
            FileStatus::Deleted => {
                // 工作区可能是 CRLF，优先用仓库里等价的内容作基准。
                let b = [head, work].into_iter().flatten().find(|b| patch::apply_bytes(p, b).is_some_and(|r| r.is_empty()));
                sides = Some((Some(b.map_or_else(|| whole(true), Ok)?), None));
            }
            _ => {
                for c in [head, work].into_iter().flatten() {
                    if let Some(b) = patch::apply_bytes(p, &c) {
                        // 二进制文件的纯重命名与改模式在补丁里没有二进制段。
                        e.binary = util::is_binary(&c);
                        sides = Some((Some(c), Some(b)));
                        break;
                    }
                }
            }
        }
    }
    e.additions = (!fp.binary).then(|| count(fp, |l| matches!(l, PatchLine::Add(_))));
    e.deletions = (!fp.binary).then(|| count(fp, |l| matches!(l, PatchLine::Remove(_))));
    if let Some((b, p)) = sides {
        let side = |x: Option<Vec<u8>>, mode: &str, ext: &str| -> Result<Option<Side>> { x.map(|b| Ok(Side { mode: mode.to_string(), blob: w.write(&format!("{n}.{ext}"), &b)? })).transpose() };
        e.base = side(b, &old_mode, "base")?;
        e.patched = side(p, &new_mode, "patched")?;
        e.hunks = None;
        e.binary_patch = None;
    } else {
        e.patch_modes = Some((old_mode, new_mode));
    }
    Ok(e)
}

/// 补丁两侧的文件模式。补丁没有改动模式时以 HEAD 的为准，只有写明的变化才算变化。
fn modes(p: &Parsed, head: Option<&str>) -> (String, String) {
    let name = |m: u32| match m & 0o170000 {
        0o120000 => LINK,
        _ if m & 0o111 != 0 => "100755",
        _ => "100644",
    };
    let (old, new) = (p.old_mode.map(name), p.new_mode.map(name));
    let same = match (old, new) {
        (Some(a), Some(b)) if a != b => return (a.into(), b.into()),
        (a, b) => a.or(b),
    };
    let head = head.filter(|h| p.file.status != FileStatus::Added && same.is_none_or(|s| (s == LINK) == (*h == LINK)));
    let m = head.or(same).filter(|m| same.is_some() || *m != LINK).unwrap_or("100644");
    (m.into(), m.into())
}

fn count(fp: &FilePatch, f: impl Fn(&PatchLine) -> bool) -> u32 {
    fp.hunks.iter().flat_map(|h| &h.lines).filter(|l| f(l)).count() as u32
}

/// 补丁路径属于哪个仓库：先看文件存在于哪个根，再按相对项目目录解释，最后落到第一个根。
fn locate(project: &Project, path: &str) -> Result<(PathBuf, String)> {
    let roots = project.roots.read().clone();
    let has = |r: &Path, p: &str| work_path(r, p).is_ok_and(|p| std::fs::symlink_metadata(p).is_ok());
    if let Some(r) = roots.iter().find(|r| has(r, path)) {
        return Ok((r.clone(), String::new()));
    }
    let mut rel: Vec<(PathBuf, String)> = roots
        .iter()
        .filter_map(|r| r.strip_prefix(&project.path).ok().map(|p| (r.clone(), p.to_string_lossy().replace('\\', "/"))))
        .filter(|(_, p)| !p.is_empty())
        .map(|(r, p)| (r, format!("{p}/")))
        .filter(|(_, p)| path.starts_with(p.as_str()))
        .collect();
    rel.sort_by_key(|(_, p)| std::cmp::Reverse(p.len()));
    if let Some(x) = rel.into_iter().next() {
        return Ok(x);
    }
    roots.first().map(|r| (r.clone(), String::new())).ok_or_else(|| RpcError::invalid("Project has no repositories"))
}

async fn head_side(eng: &Arc<Engine>, root: &Path, path: &str) -> Result<Option<(String, Vec<u8>)>> {
    if crate::base::head(eng, root).await?.is_none() {
        return Ok(None);
    }
    let o = GitCmd::new(eng, root, "ls-tree").args(["-z", "HEAD"]).env("GIT_LITERAL_PATHSPECS", "1").paths([path]).silent().run_ok().await?;
    let t = o.text();
    let Some((m, _)) = t.split_once('\t') else { return Ok(None) };
    let f: Vec<&str> = m.split(' ').collect();
    if f.len() < 3 || f[1] != "blob" {
        return Ok(None);
    }
    Ok(Some((f[0].to_string(), capture::smudged(eng, root, f[0], f[2], path).await?)))
}

fn to_rec(h: &PatchHunk) -> HunkRec {
    let line = |l: &PatchLine| match l {
        PatchLine::Context(s) => (' ', s.clone()),
        PatchLine::Add(s) => ('+', s.clone()),
        PatchLine::Remove(s) => ('-', s.clone()),
    };
    HunkRec {
        old_start: h.old_start,
        old_lines: h.old_lines,
        new_start: h.new_start,
        new_lines: h.new_lines,
        lines: h.lines.iter().map(line).collect(),
        old_no_newline: h.old_no_newline,
        new_no_newline: h.new_no_newline,
    }
}

fn to_patch(e: &Entry) -> FilePatch {
    let line = |(c, s): &(char, String)| match c {
        '+' => PatchLine::Add(s.clone()),
        '-' => PatchLine::Remove(s.clone()),
        _ => PatchLine::Context(s.clone()),
    };
    FilePatch {
        old_path: e.old_path.clone().or_else(|| (e.status != FileStatus::Added).then(|| e.path.clone())),
        new_path: (e.status != FileStatus::Deleted).then(|| e.path.clone()),
        status: e.status,
        binary: e.binary,
        hunks: e
            .hunks
            .iter()
            .flatten()
            .map(|h| PatchHunk {
                old_start: h.old_start,
                old_lines: h.old_lines,
                new_start: h.new_start,
                new_lines: h.new_lines,
                lines: h.lines.iter().map(line).collect(),
                old_no_newline: h.old_no_newline,
                new_no_newline: h.new_no_newline,
            })
            .collect(),
        raw: String::new(),
    }
}

/// 把补丁块应用到内容上，保持其编码与换行。对不上，或内容、编码无法无损写回时返回 None。
pub fn apply_hunks(content: &[u8], e: &Entry) -> Option<Vec<u8>> {
    // 没有内容改动的重命名与改模式对二进制文件同样适用。
    if e.hunks.as_ref().is_some_and(|h| h.is_empty()) {
        return Some(content.to_vec());
    }
    if util::is_binary(content) {
        return None;
    }
    let d = util::decode_text(content);
    let r = patch::apply_to_text(&d.text, &to_patch(e))?;
    encode_like(&r, &d.encoding, d.bom, &d.eol, Some(content)).ok()
}

/// 补丁块对不上本地内容时，三方合并所需的 `(base, patched)`。
pub fn guess_sides(text: &str, e: &Entry) -> (String, String) {
    patch::guess_sides(text, &to_patch(e))
}

/// 只由补丁块拼出的前后内容。整文件新增/删除时即为完整内容，否则用于展示与手动合并。
pub fn fragments(e: &Entry) -> (String, String) {
    to_patch(e).fragments()
}

/// 使用独立暂存区与对象目录，不触碰用户仓库。
fn isolated(eng: &Arc<Engine>, root: &Path, tmp: &TempDir, cmd: &str) -> Result<GitCmd> {
    let objects = tmp.0.join("objects");
    std::fs::create_dir_all(&objects)?;
    Ok(GitCmd::new(eng, root, cmd)
        .env("GIT_INDEX_FILE", tmp.0.join("index"))
        .env("GIT_OBJECT_DIRECTORY", objects)
        .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", crate::base::common_dir(root)?.join("objects"))
        .silent())
}

/// 把 `GIT binary patch` 应用到 `base`；不匹配返回 None。文件被删除时返回空内容。
pub async fn apply_binary(eng: &Arc<Engine>, root: &Path, e: &Entry, base: Option<&[u8]>, raw: &str) -> Result<Option<Vec<u8>>> {
    // 统一放到固定文件名下应用，避免路径转义与原补丁前缀的干扰。
    let Some(at) = raw.find("GIT binary patch") else { return Ok(None) };
    let tmp = TempDir::new(eng)?;
    let mut head = String::from("diff --git a/f b/f\n");
    // git 用完整的 index 行校验二进制补丁，缺失时无法安全应用。
    let Some(index_line) = raw[..at].lines().find(|l| l.starts_with("index ")).map(|l| l.split(' ').take(2).collect::<Vec<_>>().join(" ")) else { return Ok(None) };
    match (e.status, base) {
        (FileStatus::Added, _) => head.push_str(&format!("new file mode 100644\n{index_line}\n")),
        (FileStatus::Deleted, _) => head.push_str(&format!("deleted file mode 100644\n{index_line}\n")),
        _ => head.push_str(&format!("{index_line} 100644\n")),
    }
    if let Some(b) = base {
        let oid = isolated(eng, root, &tmp, "hash-object")?.args(["-w", "--stdin"]).stdin(b).run_ok().await?.text().trim().to_string();
        isolated(eng, root, &tmp, "update-index")?.args(["-z", "--index-info"]).stdin(format!("100644 {oid}\tf\0")).run_ok().await?;
    }
    let body = &raw[at..];
    let o = isolated(eng, root, &tmp, "apply")?.args(["--cached", "--binary", "--whitespace=nowarn", "-"]).stdin(format!("{head}{body}{}", if body.ends_with('\n') { "" } else { "\n" })).run().await?;
    if !o.ok() {
        return Ok(None);
    }
    if e.status == FileStatus::Deleted {
        return Ok(Some(vec![]));
    }
    Ok(Some(isolated(eng, root, &tmp, "cat-file")?.args(["blob", ":f"]).run_ok().await?.stdout))
}

/// 导出为 git 格式补丁（含二进制、模式与重命名），内容按仓库内的规范形式（换行经 clean 过滤）。
pub async fn export(eng: &Arc<Engine>, project: &Project, store: &Store, id: &str, entries: &[Entry], base: Option<&Path>) -> Result<String> {
    let mut roots: BTreeMap<&Path, Vec<&Entry>> = BTreeMap::new();
    for e in entries {
        roots.entry(&e.root).or_default().push(e);
    }
    let many = roots.len() > 1;
    let mut out = String::new();
    for (root, es) in roots {
        if !root.is_dir() {
            return Err(RpcError::not_found(format!("Repository does not exist: {}", root.display())));
        }
        let tmp = TempDir::new(eng)?;
        let mut trees = vec![];
        for patched in [false, true] {
            let _ = std::fs::remove_file(tmp.0.join("index"));
            let mut info = vec![];
            for e in es.iter().filter(|e| !e.patch_only()) {
                let (side, path) = if patched { (&e.patched, &e.path) } else { (&e.base, e.old_path.as_ref().unwrap_or(&e.path)) };
                let Some(s) = side else { continue };
                let mut c = isolated(eng, root, &tmp, "hash-object")?.args(["-w", "--stdin"]);
                if s.mode != LINK {
                    c = c.arg(format!("--path={path}"));
                }
                let oid = c.stdin(store.read(id, &s.blob)?).run_ok().await?.text().trim().to_string();
                info.extend(format!("{} {oid}\t{path}\0", s.mode).bytes());
            }
            if info.is_empty() {
                // 空输入不会创建暂存区文件，直接得到空树。
                isolated(eng, root, &tmp, "read-tree")?.arg("--empty").run_ok().await?;
            } else {
                isolated(eng, root, &tmp, "update-index")?.args(["-z", "--index-info"]).stdin(info).run_ok().await?;
            }
            trees.push(isolated(eng, root, &tmp, "write-tree")?.run_ok().await?.text().trim().to_string());
        }
        let rel = if many && base.is_none() { root.strip_prefix(&project.path).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default() } else { String::new() };
        let rel = if rel.is_empty() { rel } else { format!("{rel}/") };
        let diff = |config: Vec<String>| -> Result<GitCmd> {
            let c = isolated(eng, root, &tmp, "diff-tree")?;
            let c = config.into_iter().fold(c, |c, x| c.config(x));
            Ok(c.args(["-r", "-p", "--binary", "--full-index", "--no-ext-diff", "--no-textconv"])
                // rename from/to 行不带前缀，多仓库时会丢失所属目录。
                .arg(if rel.is_empty() { "-M" } else { "--no-renames" })
                .args([format!("--src-prefix=a/{rel}"), format!("--dst-prefix=b/{rel}")])
                .args(trees.clone()))
        };
        let mut body = diff(vec![])?.run_ok().await?.stdout;
        let odd = patch::opaque(&body);
        if !odd.is_empty() {
            let names: Vec<String> = odd.iter().map(|p| p.strip_prefix(&rel).unwrap_or(p).to_string()).collect();
            body = diff(patch::as_binary(eng, root, &names, &tmp.0.join("attributes")).await?)?.run_ok().await?.stdout;
        }
        for e in es.iter().filter(|e| e.patch_only()) {
            body.extend(format_hunks(e, &rel).into_bytes());
        }
        match base {
            Some(b) => out.push_str(&patch::rebase(&body, root, b)?),
            None => out.push_str(&patch::decode(&body)?),
        }
    }
    Ok(out)
}

fn format_hunks(e: &Entry, rel: &str) -> String {
    let old = e.old_path.as_ref().unwrap_or(&e.path);
    let mut s = format!("diff --git a/{rel}{old} b/{rel}{}\n", e.path);
    if let Some((old, new)) = e.patch_modes.as_ref().filter(|(old, new)| old != new) {
        s.push_str(&format!("old mode {old}\nnew mode {new}\n"));
    }
    if e.old_path.is_some() {
        s.push_str(&format!("rename from {rel}{old}\nrename to {rel}{}\n", e.path));
    }
    if let Some(raw) = &e.binary_patch {
        s.push_str(raw.find("index ").or_else(|| raw.find("GIT binary patch")).map(|i| &raw[i..]).unwrap_or(raw));
        return s;
    }
    if e.hunks.as_ref().is_some_and(|h| !h.is_empty()) {
        s.push_str(&format!("--- a/{rel}{old}\n+++ b/{rel}{}\n", e.path));
    }
    for h in e.hunks.iter().flatten() {
        let start = |s: usize, n: usize| if n == 0 { s } else { s + 1 };
        s.push_str(&format!("@@ -{},{} +{},{} @@\n", start(h.old_start, h.old_lines), h.old_lines, start(h.new_start, h.new_lines), h.new_lines));
        let last = |c: char| h.lines.iter().rposition(|l| l.0 != c);
        let (old_end, new_end) = (last('+'), last('-'));
        for (i, (c, l)) in h.lines.iter().enumerate() {
            s.push_str(&format!("{c}{l}\n"));
            if (h.old_no_newline && Some(i) == old_end) || (h.new_no_newline && Some(i) == new_end) {
                s.push_str("\\ No newline at end of file\n");
            }
        }
    }
    s
}
