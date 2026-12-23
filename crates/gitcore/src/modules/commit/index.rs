//! 提交时的索引操作：在临时索引上隔离无关暂存、写入选中的内容，提交成功后同步到真实索引。
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::changes::status::{self, Change, Entry, NULL_MODE, SUBMODULE_MODE, SYMLINK_MODE};
use crate::modules::changes::store::{self, Committed};
use crate::modules::changes::{find_change, tracker};
use crate::modules::content::{self, TextPair};
use crate::selection::split_lines;
use crate::types::{CommitItem, FileId, FileStatus, RepoChangeKind, RepoState};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// 准备提交用的临时索引，位于 git 目录下。真实索引在提交成功之前始终不动：
/// 失败、取消、应用崩溃都不需要恢复，期间其他程序的暂存也不会被覆盖。
pub struct Staging {
    root: PathBuf,
    dir: PathBuf,
    /// 比较的起点：提交前的 HEAD，尚无提交时为空树。
    base: String,
    /// 为 true 时丢弃目录；同步失败时保留，由 [`recover`] 补做。
    discard: bool,
}

/// 崩溃后补做同步所需的信息。
#[derive(Serialize, Deserialize, Default)]
struct Saved {
    base: String,
    /// 不属于本次提交、真实索引里原样保留的路径。
    keep: BTreeSet<String>,
}

const PREFIX: &str = "commit-";
const PENDING: &str = "pending-";
/// 复制时的索引，之后不再变化。
const ORIGINAL: &str = "original";
const SAVED: &str = "state.json";

fn holder(root: &Path) -> Result<PathBuf> {
    Ok(crate::base::git_dir(root)?.join("gitloom"))
}

fn index_cmd(eng: &Arc<Engine>, root: &Path, command: &str, index: Option<&Path>) -> GitCmd {
    let c = GitCmd::new(eng, root, command);
    match index {
        Some(p) => c.env("GIT_INDEX_FILE", p.as_os_str()),
        None => c,
    }
}

impl Staging {
    pub async fn new(eng: &Arc<Engine>, root: &Path, head: Option<&str>) -> Result<Self> {
        let index = crate::base::git_dir(root)?.join("index");
        wait_unlocked(&index).await?;
        recover_held(eng, root).await?;
        let base = match head {
            Some(h) => h.to_string(),
            None => GitCmd::new(eng, root, "hash-object").args(["-t", "tree", "--stdin"]).stdin(vec![]).silent().run_ok().await?.text().trim().to_string(),
        };
        let dir = holder(root)?.join(format!("{PREFIX}{}-{}", std::process::id(), crate::util::random_id()));
        std::fs::create_dir_all(&dir)?;
        let s = Self { root: root.to_path_buf(), dir, base, discard: true };
        match std::fs::File::open(&index) {
            Ok(mut f) => {
                let mut data = vec![];
                // git 用索引的修改时间判断“同一秒内又被改过”的文件，副本必须带上原来的时间，
                // 否则刚修改的文件会被误认为没有变化。
                let time = f.metadata()?.modified()?;
                std::io::Read::read_to_end(&mut f, &mut data)?;
                for name in [ORIGINAL, "index"] {
                    let mut c = std::fs::File::create(s.dir.join(name))?;
                    std::io::Write::write_all(&mut c, &data)?;
                    c.set_modified(time)?;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        Ok(s)
    }

    pub fn index(&self) -> PathBuf {
        self.dir.join("index")
    }

    fn cmd(&self, eng: &Arc<Engine>, command: &str) -> GitCmd {
        index_cmd(eng, &self.root, command, Some(&self.index()))
    }

    /// 把工作区内容加入临时索引。
    pub async fn add(&self, eng: &Arc<Engine>, paths: &[String]) -> Result<()> {
        let outs = status::run_batched(|| self.cmd(eng, "add").args(["--ignore-errors", "-A", "-f"]), paths, false).await?;
        match outs.last() {
            Some(o) if !o.ok() => Err(o.to_error("add")),
            _ => Ok(()),
        }
    }

    /// 开始提交前调用：此后即使应用崩溃，也能在 git 完成提交后补做同步。
    pub fn save(&self, keep: BTreeSet<String>) -> Result<()> {
        let data = serde_json::to_vec(&Saved { base: self.base.clone(), keep }).map_err(|e| RpcError::internal(e.to_string()))?;
        crate::util::write_atomic(&self.dir.join(SAVED), &data)
    }

    /// 提交成功后更新真实索引。须在不可取消的上下文中调用。
    pub async fn finish(mut self, eng: &Arc<Engine>) -> Result<()> {
        let r = sync(eng, &self.root, &self.dir).await;
        if r.is_err() {
            let to = holder(&self.root)?.join(format!("{PENDING}{}", crate::util::random_id()));
            self.discard = std::fs::rename(&self.dir, to).is_err();
        }
        r
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if self.discard {
            remove(&self.dir);
        }
    }
}

fn remove(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
    // 只有空目录才删得掉。
    let _ = dir.parent().map(std::fs::remove_dir);
}

/// 其他 git 进程正在写索引时等它完成，否则会基于旧内容提交。
async fn wait_unlocked(index: &Path) -> Result<()> {
    let lock = index.with_file_name("index.lock");
    for _ in 0..40 {
        if !lock.exists() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let msg = format!("Unable to create '{}': File exists.\nAnother git process seems to be running in this repository, or the lock file may be stale", lock.display());
    Err(RpcError::new("indexLocked", msg))
}

/// 一侧的模式与对象；未合并的条目用模式 `U` 表示。
type Side = (String, String);

/// 索引与 `base` 的不同之处：路径 → (base 中, 索引中)。
async fn staged(eng: &Arc<Engine>, root: &Path, base: &str, index: Option<&Path>) -> Result<BTreeMap<String, (Side, Side)>> {
    let o = index_cmd(eng, root, "diff-index", index).args(["--cached", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", base, "--"]).silent().run_ok().await?;
    let mut out = BTreeMap::new();
    let mut toks = crate::base::split_z(&o.stdout).into_iter();
    while let (Some(meta), Some(path)) = (toks.next(), toks.next()) {
        let f: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        let [m1, m2, o1, o2, code] = f[..] else { return Err(RpcError::internal(format!("Unexpected diff-index output: {meta}"))) };
        let mode = if code.starts_with('U') { "U" } else { m2 };
        out.insert(path, ((m1.into(), o1.into()), (mode.into(), o2.into())));
    }
    Ok(out)
}

/// 把临时索引里发生的变化搬到真实索引。只动变化过的路径，且期间又被别人改过的路径以别人的为准。
async fn sync(eng: &Arc<Engine>, root: &Path, dir: &Path) -> Result<()> {
    let saved: Saved = serde_json::from_slice(&std::fs::read(dir.join(SAVED))?).map_err(|e| RpcError::internal(e.to_string()))?;
    let old = staged(eng, root, &saved.base, Some(&dir.join(ORIGINAL))).await?;
    let new = staged(eng, root, &saved.base, Some(&dir.join("index"))).await?;
    let changed: Vec<(&String, &Side, &Side)> = old
        .keys()
        .chain(new.keys().filter(|p| !old.contains_key(*p)))
        .filter(|p| !saved.keep.contains(*p))
        .filter_map(|p| {
            let (o, n) = (old.get(p), new.get(p));
            let base = &o.or(n)?.0;
            let (o, n) = (o.map_or(base, |x| &x.1), n.map_or(base, |x| &x.1));
            (o != n).then_some((p, o, n))
        })
        .collect();
    if changed.is_empty() {
        return Ok(());
    }
    let index = crate::base::git_dir(root)?.join("index");
    for attempt in 0.. {
        let now = staged(eng, root, &saved.base, None).await?;
        let mut lines: Vec<IndexLine> = changed
            .iter()
            .filter(|(p, o, _)| match now.get(*p) {
                Some(x) => x.1 == **o,
                None => old.get(*p).or(new.get(*p)).is_some_and(|x| x.0 == **o),
            })
            .map(|(p, _, n)| line(&n.0, &n.1, p))
            .collect();
        lines.sort_by_key(|l| l.mode != "0");
        match update_index(eng, root, &lines).await {
            Ok(()) => {
                // 新条目没有文件状态信息；不补上的话，之后每次查询状态都要重新读取并过滤这些文件。
                let paths: Vec<String> = lines.into_iter().filter(|l| l.mode != "0").map(|l| l.path).collect();
                let _ = status::run_batched(|| GitCmd::new(eng, root, "add").arg("--refresh"), &paths, true).await;
                return Ok(());
            }
            Err(e) if attempt >= 4 || !e.message.contains("index.lock") => return Err(e),
            Err(_) => wait_unlocked(&index).await?,
        }
    }
    Ok(())
}

/// 补做上次没有完成的同步（应用在提交途中被强制结束，或索引当时被锁住）。
/// 供读取状态前顺带调用：索引正被占用或补做失败时留待下次。
pub async fn recover(eng: &Arc<Engine>, root: &Path) {
    let locked = || crate::base::git_dir(root).map(|g| g.join("index.lock").exists()).unwrap_or(true);
    if leftovers(root).is_empty() || eng.is_write_locked(root) || locked() {
        return;
    }
    let done = match eng.write_lock(root).await {
        Ok(_g) => recover_held(eng, root).await.unwrap_or(false),
        Err(_) => false,
    };
    if done {
        eng.notify_repo_changed(root, &[RepoChangeKind::Index], None);
    }
}

fn leftovers(root: &Path) -> Vec<PathBuf> {
    let Some(d) = holder(root).ok().and_then(|p| std::fs::read_dir(p).ok()) else { return vec![] };
    let own = format!("{PREFIX}{}-", std::process::id());
    d.flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with(PENDING) || n.starts_with(PREFIX) && !n.starts_with(&own)
        })
        .map(|e| e.path())
        .collect()
}

/// 调用者须持有写锁。
async fn recover_held(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let mut done = false;
    for dir in leftovers(root) {
        let saved = std::fs::read(dir.join(SAVED)).ok().and_then(|b| serde_json::from_slice::<Saved>(&b).ok());
        let head = crate::base::head(eng, root).await?;
        // HEAD 已前移且内容就是临时索引，说明那次提交已经完成。
        let landed = match (&saved, &head) {
            (Some(s), Some(h)) if *h != s.base => staged(eng, root, h, Some(&dir.join("index"))).await?.is_empty(),
            _ => false,
        };
        if landed {
            sync(eng, root, &dir).await?;
            done = true;
        }
        // 没有完成的可能仍在运行（钩子耗时很长，或属于另一个应用进程），过一天才清理。
        let old = std::fs::metadata(&dir).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > Duration::from_secs(24 * 3600));
        if landed || old {
            remove(&dir);
        }
    }
    Ok(done)
}

/// 一个文件的提交方式。
#[derive(Debug, Default)]
pub struct PlanItem {
    /// 提交后存在的路径。
    after: Option<String>,
    /// 提交后要从索引移除的路径（删除、重命名的原路径）。
    before: Option<String>,
    /// 部分提交：直接写入索引的内容与文件模式。
    content: Option<(Vec<u8>, String)>,
}

#[derive(Default)]
pub struct Plan {
    pub items: Vec<PlanItem>,
    pub partial: Vec<Committed>,
}

impl Plan {
    /// 提交涉及的全部路径（含重命名两侧），其余暂存内容都视为无关。
    fn paths(&self) -> BTreeSet<&str> {
        self.items.iter().flat_map(|i| [i.after.as_deref(), i.before.as_deref()]).flatten().collect()
    }
}

/// 计算如何提交所选条目。只读；选择过期时返回 `staleSelection`。
pub async fn plan(eng: &Arc<Engine>, project: &Arc<Project>, root: &Path, items: &[CommitItem]) -> Result<Plan> {
    if items.iter().any(|i| i.selection.is_some()) {
        store::refresh_root(eng, project, root).await?;
    }
    let st = status::read(eng, root, status::TRACKED).await?;
    let changes = status::local_changes(eng, root, &st).await?;
    let mut out = Plan::default();
    for it in items {
        let abs = crate::util::join_repo_path(root, &it.path)?;
        if abs == root {
            return Err(RpcError::invalid("Empty path"));
        }
        let change = find_change(&changes, &it.path, it.old_path.as_deref());
        let (after, before) = paths_of(root, it, change)?;
        if it.selection.is_some() && after.is_none() {
            // 取得选择之后文件被删了；照常处理会变成提交整个文件的删除。
            return Err(RpcError::new("staleSelection", format!("{} no longer exists", it.path)));
        }
        let mut p = PlanItem { after, before, content: None };
        if let (Some(sel), Some(after)) = (&it.selection, p.after.clone()) {
            let is_link = std::fs::symlink_metadata(&abs).map(|m| m.file_type().is_symlink()).unwrap_or(false);
            let id = FileId { root: root.to_path_buf(), path: after.clone() };
            let fb = store::file_blocks(eng, project, &id, true).await?;
            // 选择只对文本有意义；悄悄改成整文件提交会带上用户没选的内容。
            let Some(pair) = fb.pair.as_ref().filter(|_| !is_link) else {
                return Err(RpcError::new("notPartial", format!("{after} can only be committed as a whole")));
            };
            crate::selection::check_fresh(sel, &pair.work_raw)?;
            let c = tracker::compose(split_lines(&pair.base.text).len(), &fb.blocks, sel, true);
            if !c.any && p.before.is_none() {
                continue;
            }
            if !c.remaining.is_empty() {
                let mode = file_mode(&st.entries, change, &after, &abs);
                out.partial.push(committed(&after, pair, &c));
                p.content = Some((content::compose_onto_base(pair, &c.lines)?, mode));
            }
        }
        out.items.push(p);
    }
    Ok(out)
}

fn committed(path: &str, pair: &TextPair, c: &tracker::Composed) -> Committed {
    Committed { path: path.to_string(), base_text: tracker::render(&c.lines, &pair.base.text, &pair.work.text), remaining: c.remaining.clone() }
}

fn paths_of(root: &Path, it: &CommitItem, change: Option<&Change>) -> Result<(Option<String>, Option<String>)> {
    let on_disk = |p: &str| crate::util::join_repo_path(root, p).map(|a| std::fs::symlink_metadata(a).is_ok());
    Ok(match change {
        Some(c) if c.change.status == FileStatus::Deleted => (None, Some(c.change.path.clone())),
        Some(c) => {
            // 前端记录的旧路径在 git 看来可能不构成重命名（改动过大），仍应一并删除。
            let old = c.change.old_path.clone().or_else(|| it.old_path.clone().filter(|o| *o != c.change.path && !on_disk(o).unwrap_or(true)));
            (Some(c.change.path.clone()), old)
        }
        None if on_disk(&it.path)? => (Some(it.path.trim_end_matches('/').to_string()), it.old_path.clone().filter(|o| *o != it.path && !on_disk(o).unwrap_or(true))),
        None => (None, Some(it.path.clone())),
    })
}

/// 部分提交沿用索引里的可执行位；Windows 上文件系统没有该信息。
fn file_mode(entries: &[Entry], change: Option<&Change>, path: &str, abs: &Path) -> String {
    let e = entries.iter().find(|e| e.path == path);
    let known = |m: &str| m != NULL_MODE && m != SYMLINK_MODE && !m.is_empty();
    for m in [e.map(|e| e.mode_index.as_str()), change.map(|c| c.mode_index.as_str()), e.map(|e| e.mode_head.as_str()), change.map(|c| c.mode_work.as_str())].into_iter().flatten() {
        if known(m) {
            return m.to_string();
        }
    }
    default_mode(abs)
}

pub fn default_mode(abs: &Path) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::metadata(abs).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false) {
            return "100755".into();
        }
    }
    let _ = abs;
    "100644".into()
}

/// 写入 blob，经过 clean 过滤器与换行转换，结果与 `git add` 相同。`index` 为 None 时参照真实索引。
pub async fn write_blob(eng: &Arc<Engine>, root: &Path, path: &str, data: Vec<u8>, index: Option<&Path>) -> Result<String> {
    write_blob_with(|c| index_cmd(eng, root, c, index), path, data).await
}

/// 同 [`write_blob`]，由调用者构造 git 命令，用于自带暂存区或对象目录的场合。
pub async fn write_blob_with(cmd: impl Fn(&str) -> GitCmd, path: &str, data: Vec<u8>) -> Result<String> {
    let mut c = cmd("hash-object").args(["-w", "--stdin"]);
    c = match keeps_crlf(&cmd, path, &data).await? {
        Keep::Convert => c.arg(format!("--path={path}")),
        Keep::Raw => c.arg("--no-filters"),
        Keep::Filtered => c.config("core.autocrlf=false").arg(format!("--path={path}")),
    };
    Ok(c.stdin(data).run_ok().await?.text().trim().to_string())
}

enum Keep {
    Convert,
    Raw,
    /// 不转换换行，但还要经过 clean 过滤器等。
    Filtered,
}

/// 换行由 git 自动判断的文件，若索引里已是 CRLF，`git add` 不会转换；`hash-object` 不看索引，要另行处理。
async fn keeps_crlf(cmd: &impl Fn(&str) -> GitCmd, path: &str, data: &[u8]) -> Result<Keep> {
    let crlf = |b: &[u8]| b.windows(2).any(|w| w == b"\r\n");
    if !crlf(data) {
        return Ok(Keep::Convert);
    }
    let names = ["text", "crlf", "eol", "filter", "ident", "working-tree-encoding"];
    let o = cmd("check-attr").arg("-z").args(names).paths([path]).silent().run_ok().await?;
    let attrs = crate::base::split_z(&o.stdout);
    let unset = |n: &str| attrs.chunks(3).any(|a| a.len() == 3 && a[1] == n && a[2] == "unspecified");
    let auto = attrs.chunks(3).any(|a| a.len() == 3 && a[1] == "text" && a[2] == "auto");
    if !auto && !(unset("text") && unset("crlf") && unset("eol")) {
        return Ok(Keep::Convert);
    }
    let stored = cmd("cat-file").args(["blob".to_string(), format!(":{path}")]).silent().run().await?;
    if !stored.ok() || !crlf(&stored.stdout) || crate::util::is_binary(&stored.stdout) {
        return Ok(Keep::Convert);
    }
    Ok(if unset("filter") && unset("ident") && unset("working-tree-encoding") { Keep::Raw } else { Keep::Filtered })
}

/// `update-index --index-info` 的一行；模式为 0 表示移除。
pub struct IndexLine {
    pub mode: String,
    pub oid: String,
    pub path: String,
}

pub async fn update_index(eng: &Arc<Engine>, root: &Path, lines: &[IndexLine]) -> Result<()> {
    index_info(GitCmd::new(eng, root, "update-index"), lines).await
}

async fn index_info(cmd: GitCmd, lines: &[IndexLine]) -> Result<()> {
    if lines.is_empty() {
        return Ok(());
    }
    let mut data = vec![];
    for l in lines {
        data.extend_from_slice(format!("{} {}\t{}\0", l.mode, l.oid, l.path).as_bytes());
    }
    cmd.args(["-z", "--index-info"]).stdin(data).run_ok().await.map(|_| ())
}

fn line(mode: &str, oid: &str, path: &str) -> IndexLine {
    let removed = mode == NULL_MODE;
    IndexLine { mode: if removed { "0".into() } else { mode.into() }, oid: if removed { "0".repeat(oid.len().max(40)) } else { oid.into() }, path: path.into() }
}

/// 按计划准备临时索引，使其恰好等于“HEAD + 所选改动”。
pub async fn stage(eng: &Arc<Engine>, plan: &Plan, to: &Staging) -> Result<()> {
    let root = &to.root;
    let now = staged(eng, root, &to.base, Some(&to.index())).await?;
    let unmerged: Vec<&String> = now.iter().filter(|(_, (_, i))| i.0 == "U").map(|(p, _)| p).collect();
    if !unmerged.is_empty() {
        return Err(RpcError::new("unresolvedConflicts", "Committing is not possible because you have unmerged files.").with(serde_json::json!({ "files": unmerged })));
    }
    let mine = plan.paths();
    let unrelated: Vec<(&String, &Side)> = now.iter().filter(|(p, _)| !mine.contains(p.as_str())).map(|(p, x)| (p, &x.0)).collect();
    let mut lines: Vec<IndexLine> = unrelated.iter().map(|(p, head)| line(&head.0, &head.1, p)).collect();
    // 先移除旧路径再加入新路径：仅大小写变化的重命名、文件与目录互换都依赖这个顺序。
    let after: BTreeSet<&str> = plan.items.iter().filter_map(|i| i.after.as_deref()).collect();
    lines.extend(plan.items.iter().filter_map(|i| i.before.as_deref()).filter(|b| !after.contains(b)).map(|p| line(NULL_MODE, &"0".repeat(to.base.len()), p)));
    for i in &plan.items {
        if let (Some((data, mode)), Some(p)) = (&i.content, &i.after) {
            let oid = write_blob(eng, root, p, data.clone(), Some(&to.index())).await?;
            lines.push(IndexLine { mode: mode.clone(), oid, path: p.clone() });
        }
    }
    index_info(to.cmd(eng, "update-index"), &lines).await?;
    let kept = kept_submodules(eng, root, plan, &now).await?;
    let add: Vec<String> = plan.items.iter().filter(|i| i.content.is_none()).filter_map(|i| i.after.clone()).filter(|p| !kept.contains(p)).collect();
    to.add(eng, &add).await?;
    to.save(unrelated.into_iter().map(|(p, _)| p.clone()).collect())
}

/// 指针以索引为准的子模块。合并等操作与解决冲突只更新索引里的指针，不动子模块目录，
/// 此时再 `git add` 会把指针改回目录里检出的旧提交。
async fn kept_submodules(eng: &Arc<Engine>, root: &Path, plan: &Plan, staged: &BTreeMap<String, (Side, Side)>) -> Result<Vec<String>> {
    use RepoState::*;
    let mut out = vec![];
    for p in plan.items.iter().filter_map(|i| i.after.as_ref()) {
        let Some((head, _)) = staged.get(p).filter(|(_, i)| i.0 == SUBMODULE_MODE) else { continue };
        let busy = matches!(crate::base::repo_state(eng, root).await?, Merging | CherryPicking | Reverting | Rebasing | Applying);
        // 其他情况下，检出的提交与 HEAD 记录的相同说明用户没有动过目录，能提交的只有索引里的指针。
        let abs = crate::util::join_repo_path(root, p)?;
        if busy || !abs.join(".git").exists() || crate::base::head(eng, &abs).await?.as_deref() == Some(&head.1) {
            out.push(p.clone());
        }
    }
    Ok(out)
}
