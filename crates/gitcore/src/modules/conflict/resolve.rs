//! 改变冲突状态的操作：整文件采用一侧、写入合并结果、恢复冲突。
use super::*;
use crate::modules::changes::rollback::{endangered, Source};
use crate::modules::changes::status::run_on_paths_ok;
use crate::modules::diff::line_hunks;
use crate::types::{RepoChangeKind, RootError};
use crate::util;
use std::collections::{BTreeMap, HashSet};

/// 稀疏检出的仓库里，git 2.34 起 add/rm 稀疏范围外的冲突文件必须加 --sparse。
async fn needs_sparse(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let c = GitCmd::new(eng, root, "config").args(["--bool", "core.sparseCheckout"]).silent().run().await?;
    if c.text().trim() != "true" {
        return Ok(false);
    }
    let v = GitCmd::new(eng, root, "version").silent().run_ok().await?.text();
    let mut n = v.trim_start_matches("git version ").split('.').map(|s| s.parse::<u32>().unwrap_or(0));
    Ok((n.next().unwrap_or(0), n.next().unwrap_or(0)) >= (2, 34))
}

async fn add(eng: &Arc<Engine>, root: &Path, paths: &[String], sparse: bool) -> Result<()> {
    let mut args = vec!["--ignore-errors", "-A", "-f"];
    args.extend(sparse.then_some("--sparse"));
    run_on_paths_ok(eng, root, "add", &args, paths).await
}

fn by_root(files: Vec<FileId>) -> Result<BTreeMap<PathBuf, Vec<String>>> {
    let mut m: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for f in files {
        util::join_repo_path(&f.root, &f.path)?;
        let v = m.entry(f.root).or_default();
        if !v.contains(&f.path) {
            v.push(f.path);
        }
    }
    Ok(m)
}

fn changed(eng: &Engine, root: &Path, paths: Vec<String>) {
    eng.notify_repo_changed(root, &[RepoChangeKind::Worktree, RepoChangeKind::Index], Some(paths));
}

/// 逐仓库执行；某仓库失败不影响其余仓库，取消则立即停止。
fn collect(errors: &mut Vec<RootError>, root: &Path, r: Result<()>) -> Result<()> {
    match r {
        Ok(()) => Ok(()),
        Err(e) if e.is_canceled() => Err(e),
        Err(e) => {
            errors.push(RootError::new(root, e.message));
            Ok(())
        }
    }
}

fn skipped(root: &Path, files: Vec<String>, reason: &str) -> RootError {
    RootError { files: Some(files), ..RootError::new(root, "No unresolved conflict").reason(reason) }
}

/// `git checkout` 写回冲突文件时会清掉占着位置的未跟踪文件。命中时登记错误，调用者不得继续。
async fn blocked(eng: &Arc<Engine>, root: &Path, paths: &[String], errors: &mut Vec<RootError>) -> Result<bool> {
    let files = endangered(eng, root, paths, Source::Any, true).await?;
    if files.is_empty() {
        return Ok(false);
    }
    errors.push(RootError { files: Some(files), ..RootError::new(root, "Nothing was changed because these files would be overwritten").reason("wouldOverwrite") });
    Ok(true)
}

pub(super) async fn accept(eng: &Arc<Engine>, files: Vec<FileId>, side: Side, reversed: Option<bool>) -> Result<Vec<RootError>> {
    let mut errors = vec![];
    for (root, paths) in by_root(files)? {
        let _lock = eng.write_lock(&root).await?;
        let r = accept_root(eng, &root, &paths, side, reversed, &mut errors).await;
        changed(eng, &root, paths);
        collect(&mut errors, &root, r)?;
    }
    Ok(errors)
}

async fn accept_root(eng: &Arc<Engine>, root: &Path, paths: &[String], side: Side, reversed: Option<bool>, errors: &mut Vec<RootError>) -> Result<()> {
    let reversed = reversed_or_detect(eng, root, reversed).await?;
    let wanted: HashSet<&String> = paths.iter().collect();
    let conflicts: Vec<Unmerged> = read_unmerged(eng, root).await?.into_iter().filter(|u| wanted.contains(&u.path)).collect();
    // 其他途径已经解决的文件不能再动，否则会用旧版本覆盖用户的结果。
    let missing: Vec<String> = paths.iter().filter(|p| !conflicts.iter().any(|u| u.path == **p)).cloned().collect();
    if !missing.is_empty() {
        errors.push(skipped(root, missing, "notConflicted"));
    }
    let (mut keep, mut delete, mut unlink, mut modules) = (vec![], vec![], vec![], vec![]);
    for u in &conflicts {
        match u.side(side, reversed) {
            // checkout/add 对子模块只会登记它当前检出的提交，这里直接写入所选一侧的提交；不触碰子模块目录。
            Some(s) if s.mode == SUBMODULE_MODE => modules.push(format!("{},{},{}", s.mode, s.oid, u.path)),
            Some(_) => keep.push(u.path.clone()),
            None if u.has_mode(SUBMODULE_MODE) => unlink.push(u.path.clone()),
            None => delete.push(u.path.clone()),
        }
    }
    if blocked(eng, root, &keep, errors).await? {
        return Ok(());
    }
    for m in modules {
        GitCmd::new(eng, root, "update-index").arg("--cacheinfo").arg(m).run_ok().await?;
    }
    let flag = if (side == Side::Yours) != reversed { "--ours" } else { "--theirs" };
    run_on_paths_ok(eng, root, "checkout", &[flag], &keep).await?;
    let sparse = needs_sparse(eng, root).await?;
    add(eng, root, &keep, sparse).await?;
    let mut rm = vec!["-q"];
    rm.extend(sparse.then_some("--sparse"));
    run_on_paths_ok(eng, root, "rm", &rm, &delete).await?;
    rm.push("--cached");
    run_on_paths_ok(eng, root, "rm", &rm, &unlink).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ResolveArgs {
    file: FileId,
    text: String,
    encoding: String,
    bom: bool,
    eol: String,
    #[serde(default)]
    expected_hash: Option<String>,
}

fn encode(a: &ResolveArgs, current: Option<&[u8]>) -> Result<Vec<u8>> {
    let enc = encoding_rs::Encoding::for_label(a.encoding.as_bytes()).ok_or_else(|| RpcError::invalid(format!("Unknown encoding {}", a.encoding)))?;
    // encoding_rs 会把无法表示的字符悄悄替换成 `&#...;`，宁可报错也不写坏文件。
    if enc != encoding_rs::UTF_16LE && enc != encoding_rs::UTF_16BE && enc.encode(&a.text).2 {
        return Err(RpcError::new("unencodable", format!("Text cannot be represented in {}", enc.name())));
    }
    let text = a.text.replace("\r\n", "\n");
    let text = match (a.eol.as_str(), current) {
        ("mixed", Some(cur)) => {
            let skip = encoding_rs::Encoding::for_bom(cur).map(|b| b.1).unwrap_or(0);
            keep_line_endings(&enc.decode_without_bom_handling(&cur[skip..]).0, &text)
        }
        _ => text,
    };
    Ok(util::encode_text(&text, &a.encoding, a.bom, &a.eol))
}

/// 混合换行的文件：未改动的行保留各自原来的行尾，新行用出现最多的行尾。
fn keep_line_endings(old_raw: &str, new: &str) -> String {
    let mut old = String::new();
    let mut ends: Vec<&'static str> = vec![];
    let mut it = old_raw.chars().peekable();
    while let Some(c) = it.next() {
        let e = match c {
            '\r' if it.peek() == Some(&'\n') => {
                it.next();
                "\r\n"
            }
            '\r' => "\r",
            '\n' => "\n",
            _ => {
                old.push(c);
                continue;
            }
        };
        old.push('\n');
        ends.push(e);
    }
    let common = ["\n", "\r\n", "\r"].into_iter().max_by_key(|e| ends.iter().filter(|x| x == &e).count()).unwrap_or("\n");
    let lines: Vec<&str> = new.split('\n').collect();
    let mut eol = vec![common; lines.len()];
    let (mut o, mut n) = (0, 0);
    let mut same = |o: usize, n: usize, len: usize| (0..len).for_each(|i| eol[n + i] = ends.get(o + i).copied().unwrap_or(common));
    for (ho, hn) in line_hunks(&old, new) {
        same(o, n, hn.0 - n);
        (o, n) = (ho.1, hn.1);
    }
    same(o, n, lines.len() - n);
    let mut out = String::with_capacity(new.len() + lines.len());
    for (i, l) in lines.iter().enumerate() {
        out.push_str(l);
        if i + 1 < lines.len() {
            out.push_str(eol[i]);
        }
    }
    out
}

/// 原子写文件会换掉 inode，需要手动保留可执行位（文件缺失时取暂存区记录的模式）。
#[cfg(unix)]
fn restore_mode(path: &Path, old: Option<&std::fs::Metadata>, u: &Unmerged) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(m) = old {
        std::fs::set_permissions(path, m.permissions())?;
    } else if u.has_mode("100755") {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}
#[cfg(not(unix))]
fn restore_mode(_: &Path, _: Option<&std::fs::Metadata>, _: &Unmerged) -> Result<()> {
    Ok(())
}

pub(super) async fn resolve(eng: &Arc<Engine>, a: ResolveArgs) -> Result<()> {
    let root = &a.file.root;
    let abs = util::join_repo_path(root, &a.file.path)?;
    let _lock = eng.write_lock(root).await?;
    let u = find(eng, &a.file).await?;
    let meta = std::fs::symlink_metadata(&abs).ok();
    if u.has_mode(SUBMODULE_MODE) || u.has_mode(SYMLINK_MODE) || meta.as_ref().is_some_and(|m| !m.is_file()) {
        return Err(RpcError::new("notMergeable", format!("Cannot merge as text: {}", a.file.path)));
    }
    let old = if meta.is_some() { Some(std::fs::read(&abs)?) } else { None };
    if let Some(h) = &a.expected_hash {
        if util::sha1_hex(old.as_deref().unwrap_or_default()) != *h {
            return Err(RpcError::new("fileChanged", format!("File has changed on disk: {}", a.file.path)));
        }
    }
    let data = encode(&a, old.as_deref())?;
    crate::modules::content::write_worktree(&abs, &data)?;
    let r = async {
        restore_mode(&abs, meta.as_ref(), &u)?;
        let sparse = needs_sparse(eng, root).await?;
        add(eng, root, std::slice::from_ref(&a.file.path), sparse).await
    }
    .await;
    if r.is_err() {
        // 没能标记为已解决：放回带冲突标记的原文件，否则用户无法重新合并。
        match &old {
            Some(o) => {
                let _ = crate::modules::content::write_worktree(&abs, o);
                let _ = restore_mode(&abs, meta.as_ref(), &u);
            }
            None => {
                let _ = std::fs::remove_file(&abs);
            }
        }
    }
    changed(eng, root, vec![a.file.path.clone()]);
    r
}

pub(super) async fn restore(eng: &Arc<Engine>, files: Vec<FileId>) -> Result<Vec<RootError>> {
    let mut errors = vec![];
    for (root, paths) in by_root(files)? {
        let _lock = eng.write_lock(&root).await?;
        let r = restore_root(eng, &root, &paths, &mut errors).await;
        changed(eng, &root, paths);
        collect(&mut errors, &root, r)?;
    }
    Ok(errors)
}

async fn restore_root(eng: &Arc<Engine>, root: &Path, paths: &[String], errors: &mut Vec<RootError>) -> Result<()> {
    let undo = GitCmd::new(eng, root, "ls-files").args(["--resolve-undo", "-z"]).silent().run_ok().await?;
    let known: BTreeMap<String, Unmerged> =
        parse_unmerged(&undo.stdout).into_iter().chain(read_unmerged(eng, root).await?).map(|u| (u.path.clone(), u)).collect();
    // 没有冲突记录的文件上 `checkout -m` 等同普通 checkout，会丢掉本地改动，必须先排除。
    let unknown: Vec<String> = paths.iter().filter(|p| !known.contains_key(*p)).cloned().collect();
    if !unknown.is_empty() {
        errors.push(skipped(root, unknown, "notRestorable"));
    }
    let (mut both, mut index_only, mut ours, mut theirs) = (vec![], vec![], vec![], vec![]);
    for u in paths.iter().filter_map(|p| known.get(p)) {
        if u.ours.is_some() && u.theirs.is_some() && !u.has_mode(SUBMODULE_MODE) {
            both.push(u.path.clone());
            continue;
        }
        index_only.push(u.path.clone());
        // 一侧已删除时工作区保留的是未删除的一侧。
        if !u.has_mode(SUBMODULE_MODE) {
            match (&u.ours, &u.theirs) {
                (Some(_), None) => ours.push(u.path.clone()),
                (None, Some(_)) => theirs.push(u.path.clone()),
                _ => {}
            }
        }
    }
    let written: Vec<String> = [&both, &ours, &theirs].into_iter().flatten().cloned().collect();
    if blocked(eng, root, &written, errors).await? {
        return Ok(());
    }
    run_on_paths_ok(eng, root, "checkout", &["-m"], &both).await?;
    // `checkout -m` 要求两侧都存在，其余组合先恢复暂存区的 stage 再取回文件。
    run_on_paths_ok(eng, root, "update-index", &["--unresolve"], &index_only).await?;
    run_on_paths_ok(eng, root, "checkout", &["--ours"], &ours).await?;
    run_on_paths_ok(eng, root, "checkout", &["--theirs"], &theirs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_endings_survive() {
        assert_eq!(keep_line_endings("a\r\nb\nc\r\nd", "a\nb\nX\nc\nd\n"), "a\r\nb\nX\r\nc\r\nd\r\n");
        assert_eq!(keep_line_endings("a\rb\r", "a\nz\n"), "a\rz\r");
    }
}
