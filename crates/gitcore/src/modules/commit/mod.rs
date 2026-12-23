//! 提交与提交前检查。
mod check;
mod history;
pub mod index;
mod prepare;
mod squash;

use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError, RpcResult};
use crate::git::{clean_error, GitCmd, GitOutput};
use crate::modules::changes::store;
use crate::rpc;
use crate::types::{CommitItem, FileId, Person, RepoChangeKind, RepoState, RootError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommitOptions {
    #[serde(default)]
    pub amend: bool,
    pub author: Option<String>,
    #[serde(default)]
    pub sign_off: bool,
    /// 字符串为 key id，空串为默认 key，false 为不签名，缺省遵循配置。
    #[serde(default)]
    pub gpg_sign: Value,
    #[serde(default)]
    pub no_verify: bool,
    /// 作者日期，git 可识别的格式。
    pub date: Option<String>,
    /// 与 `amend` 同用：修正更早的提交而不是最后一次。
    pub amend_commit: Option<String>,
    #[serde(default)]
    pub allow_empty: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Done {
    pub root: PathBuf,
    pub hash: String,
    pub subject: String,
    pub files_count: usize,
}

#[derive(Serialize, Default)]
pub struct ListsOutcome {
    pub deleted: Vec<String>,
    pub emptied: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub committed: Vec<Done>,
    pub errors: Vec<RootError>,
    pub output: String,
    pub changelists: ListsOutcome,
}

impl CommitResult {
    pub fn add_output(&mut self, s: &str) {
        let s = s.trim_end();
        if !s.is_empty() {
            if !self.output.is_empty() {
                self.output.push('\n');
            }
            self.output.push_str(s);
        }
    }
    /// 取消且尚无任何提交时整体按取消返回；否则作为该仓库的错误保留已有结果。
    pub fn fail(&mut self, root: &Path, e: RpcError) -> Result<()> {
        if e.is_canceled() && self.committed.is_empty() {
            return Err(e);
        }
        self.errors.push(root_error(root, e));
        Ok(())
    }
}

#[derive(Deserialize)]
struct ProjectArg {
    project: String,
}

pub async fn dispatch(eng: &Arc<Engine>, cmd: &str, args: Value) -> RpcResult {
    match cmd {
        "commit.prepare" => {
            let p = eng.project(&rpc::args::<ProjectArg>(args)?.project)?;
            let used = history::authors(&p);
            let roots = p.roots.read().clone();
            for r in &roots {
                index::recover(eng, r).await;
            }
            rpc::ok(prepare::prepare(eng, &p, used).await?)
        }
        "commit.amendChanges" => {
            #[derive(Deserialize)]
            struct A {
                root: PathBuf,
                commit: Option<String>,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(amend_changes(eng, &a.root, a.commit.as_deref().unwrap_or("HEAD")).await?)
        }
        "commit.amendTargets" => {
            #[derive(Deserialize)]
            struct A {
                root: PathBuf,
            }
            rpc::ok(squash::targets(eng, &rpc::args::<A>(args)?.root).await?)
        }
        "commit.check" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                items: Vec<CommitItem>,
                options: CommitOptions,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(check::run(eng, &eng.project(&a.project)?, &a.items, &a.options).await?)
        }
        "commit.run" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                items: Vec<CommitItem>,
                message: String,
                options: CommitOptions,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(run(eng, &eng.project(&a.project)?, &a.items, &a.message, &a.options).await?)
        }
        "commit.messages" => rpc::ok(history::messages(&eng.project(&rpc::args::<ProjectArg>(args)?.project)?)?),
        "commit.saveMessage" => {
            #[derive(Deserialize)]
            struct A {
                project: String,
                message: String,
            }
            let a: A = rpc::args(args)?;
            rpc::ok(history::add_message(eng, &eng.project(&a.project)?, &a.message)?)
        }
        "commit.setIdentity" => {
            #[derive(Deserialize)]
            struct A {
                roots: Vec<PathBuf>,
                name: String,
                email: String,
                global: bool,
            }
            let a: A = rpc::args(args)?;
            let (name, email) = (a.name.trim(), a.email.trim());
            for v in [name, email] {
                if v.is_empty() || v.starts_with('-') || v.contains(['\n', '\r', '\0', '<', '>']) {
                    return Err(RpcError::invalid("Invalid user name or email"));
                }
            }
            let kv = [("user.name", name), ("user.email", email)];
            set_config(eng, &a.roots, a.global, &kv).await?;
            if a.global {
                // 仓库里的空值会盖过全局值，提交仍会报缺少身份。
                for r in &a.roots {
                    for (k, _) in kv {
                        let local = GitCmd::new(eng, r, "config").args(["--local", "--get-all", k]).silent().run().await?;
                        if local.ok() && local.text().trim().is_empty() {
                            let _g = eng.write_lock(r).await?;
                            GitCmd::new(eng, r, "config").args(["--local", "--unset-all", k]).run_ok().await?;
                        }
                    }
                }
            }
            Ok(Value::Null)
        }
        "commit.fixCrlf" => {
            #[derive(Deserialize)]
            struct A {
                global: bool,
                roots: Vec<PathBuf>,
                value: String,
            }
            let a: A = rpc::args(args)?;
            if !matches!(a.value.as_str(), "true" | "input" | "false") {
                return Err(RpcError::invalid("Invalid core.autocrlf value"));
            }
            set_config(eng, &a.roots, a.global, &[("core.autocrlf", &a.value)]).await
        }
        _ => rpc::unknown(cmd),
    }
}

async fn set_config(eng: &Arc<Engine>, roots: &[PathBuf], global: bool, kv: &[(&str, &str)]) -> RpcResult {
    // 全局配置只需写一次，工作目录取任意仓库。
    let fallback = vec![eng.data_dir.clone()];
    let targets = if global { roots.get(..1).unwrap_or(&fallback) } else { roots };
    for r in targets {
        let _g = eng.write_lock(r).await?;
        for (k, v) in kv {
            GitCmd::new(eng, r, "config").args([if global { "--global" } else { "--local" }, k, v]).run_ok().await?;
        }
    }
    for r in roots {
        eng.notify_repo_changed(r, &[RepoChangeKind::Config], None);
    }
    Ok(Value::Null)
}

/// 按仓库分组；子模块先于父仓库，父仓库才能提交到新的子模块指针。
pub(crate) fn group(p: &Project, items: &[CommitItem]) -> Vec<(PathBuf, Vec<CommitItem>)> {
    let mut out: Vec<(PathBuf, Vec<CommitItem>)> = vec![];
    for it in items {
        match out.iter_mut().find(|(r, _)| *r == it.root) {
            Some((_, v)) => v.push(it.clone()),
            None => out.push((it.root.clone(), vec![it.clone()])),
        }
    }
    let order = p.roots.read().clone();
    out.sort_by_key(|(r, _)| (std::cmp::Reverse(r.components().count()), order.iter().position(|x| x == r)));
    out
}

async fn amend_changes(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<Vec<crate::types::FileChange>> {
    let Some(hash) = crate::base::rev_parse(eng, root, rev).await? else { return Ok(vec![]) };
    let parent = crate::base::rev_parse(eng, root, &format!("{hash}^1")).await?;
    let c = GitCmd::new(eng, root, "diff-tree").args(["-r", "--find-renames", "--raw", "--numstat", "-z", "--no-commit-id", "--no-ext-diff"]);
    let c = match &parent {
        Some(p) => c.args([p.as_str(), hash.as_str()]),
        None => c.args(["--root", hash.as_str()]),
    };
    Ok(crate::base::parse_raw_numstat(&c.silent().run_ok().await?.stdout))
}

/// 参数合法性，在改动任何东西之前检查。
pub(crate) fn validate(opts: &CommitOptions) -> Result<()> {
    if let Some(a) = &opts.author {
        let ok = a.trim_end().ends_with('>') && a.contains('<') && !a.contains(['\n', '\r', '\0']);
        if !ok {
            return Err(RpcError::invalid(format!("Invalid author {a:?}")));
        }
    }
    if let Some(c) = &opts.amend_commit {
        crate::base::check_ref(c)?;
    }
    if !matches!(opts.gpg_sign, Value::Null | Value::String(_) | Value::Bool(false)) {
        return Err(RpcError::invalid("Invalid gpgSign"));
    }
    Ok(())
}

async fn run(eng: &Arc<Engine>, p: &Arc<Project>, items: &[CommitItem], message: &str, opts: &CommitOptions) -> Result<CommitResult> {
    validate(opts)?;
    let mut groups = group(p, items);
    if let Some((r, _)) = groups.iter().find(|(r, _)| !p.roots.read().contains(r)) {
        return Err(RpcError::not_found(format!("Unknown repository {}", r.display())));
    }
    if groups.is_empty() {
        groups = empty_targets(eng, p, opts).await?;
    }
    if opts.amend_commit.is_some() && groups.len() > 1 {
        return Err(RpcError::invalid("Amending a specific commit is supported in a single repository only"));
    }
    if groups.len() > 1 {
        // 选择是否过期要在提交第一个仓库之前全部查明，避免只提交了一半才发现。
        for (r, items) in &groups {
            let _g = eng.write_lock(r).await?;
            // 其他错误只影响所在仓库，留到提交该仓库时报告。
            if let Err(e) = index::plan(eng, p, r, items).await {
                if e.code == "staleSelection" {
                    return Err(e);
                }
            }
        }
    }
    let ids: Vec<FileId> = items.iter().map(|i| FileId { root: i.root.clone(), path: i.path.clone() }).collect();
    let was_in = store::lists_of(eng, p, &ids).await?;
    let disposable = remember(eng, p, &groups, message, opts, &was_in).await?;

    let cleanup = any_template(eng, p).await?;
    let mut out = CommitResult::default();
    for (root, items) in &groups {
        // 排队时被取消也只算这个仓库没提交，前面仓库的结果照常返回。
        let r = match eng.write_lock(root).await {
            Ok(_g) => commit_root(eng, p, root, items, message, opts, cleanup, &mut out).await,
            Err(e) => Err(e),
        };
        notify(eng, root);
        match r {
            Ok(done) => out.committed.push(done),
            Err(e) if e.code == "staleSelection" && out.committed.is_empty() => return Err(e),
            Err(e) => out.fail(root, e)?,
        }
    }
    if !out.committed.is_empty() {
        let (deleted, emptied) = store::sweep(eng, p, &was_in).await?;
        if out.errors.is_empty() && !disposable && eng.settings.get().commit.clear_initial_message {
            for id in was_in.iter().take(1).filter(|id| !deleted.contains(id)) {
                store::set_comment(eng, p, id, "").await?;
            }
        }
        out.changelists = ListsOutcome { deleted, emptied };
    }
    Ok(out)
}

/// 没有选中文件时允许提交的仓库：修正提交，或正在收尾的合并（解决后可能与 HEAD 没有差异）。
async fn empty_targets(eng: &Arc<Engine>, p: &Arc<Project>, opts: &CommitOptions) -> Result<Vec<(PathBuf, Vec<CommitItem>)>> {
    let roots = p.roots.read().clone();
    if let ([one], true) = (roots.as_slice(), opts.amend || opts.allow_empty) {
        return Ok(vec![(one.clone(), vec![])]);
    }
    let mut out = vec![];
    if !opts.amend {
        for r in roots {
            if crate::base::repo_state(eng, &r).await? == RepoState::Merging {
                out.push((r, vec![]));
            }
        }
    }
    if out.is_empty() {
        return Err(RpcError::new("noFiles", "No files selected for commit"));
    }
    Ok(out)
}

/// 提交前保存消息：写入历史，并作为当前列表的说明。来自 MERGE_MSG 且用户没改过的消息不保存。
async fn remember(eng: &Arc<Engine>, p: &Arc<Project>, groups: &[(PathBuf, Vec<CommitItem>)], message: &str, opts: &CommitOptions, lists: &[String]) -> Result<bool> {
    if let Some(a) = &opts.author {
        if let Some((n, e)) = a.trim().trim_end_matches('>').rsplit_once('<') {
            history::add_author(p, Person { name: n.trim().into(), email: e.trim().into() })?;
        }
    }
    for (r, _) in groups {
        let pending = prepare::Config::read(eng, r).await?.pending_message(r);
        if pending.map(|m| m.trim() == message.trim()).unwrap_or(false) {
            return Ok(true);
        }
    }
    history::add_message(eng, p, message)?;
    if let Some(id) = lists.first() {
        store::set_comment(eng, p, id, message).await?;
    }
    Ok(false)
}

/// 有提交模板时要去掉其中的注释行，其余情况保留 `#` 开头的行。
pub(crate) async fn any_template(eng: &Arc<Engine>, p: &Arc<Project>) -> Result<bool> {
    let roots = p.roots.read().clone();
    for r in roots {
        if prepare::Config::read(eng, &r).await?.template(&r).is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 提交改变了什么由此通知；子模块指针变化还要让外层仓库重新查询状态。
pub(crate) fn notify(eng: &Arc<Engine>, root: &Path) {
    use RepoChangeKind::*;
    eng.notify_repo_changed(root, &[Worktree, Index, Head, Refs, State], None);
    let mut outer: Vec<PathBuf> = vec![];
    for p in eng.projects_of_root(root) {
        for r in p.roots.read().iter() {
            if r != root && root.starts_with(r) && !outer.contains(r) {
                outer.push(r.clone());
            }
        }
    }
    for r in outer {
        eng.notify_repo_changed(&r, &[Worktree], None);
    }
}

#[allow(clippy::too_many_arguments)]
async fn commit_root(eng: &Arc<Engine>, p: &Arc<Project>, root: &Path, items: &[CommitItem], message: &str, opts: &CommitOptions, cleanup: bool, out: &mut CommitResult) -> Result<Done> {
    let plan = index::plan(eng, p, root, items).await?;
    if plan.items.is_empty() && !items.is_empty() && !opts.amend {
        return Err(RpcError::new("nothingToCommit", "Nothing to commit"));
    }
    let before = crate::base::head(eng, root).await?;
    let staging = index::Staging::new(eng, root, before.as_deref()).await?;
    index::stage(eng, &plan, &staging).await?;
    let output = git_commit_checked(eng, root, before.as_deref(), message, opts, cleanup, Some(&staging.index())).await?;
    out.add_output(&output);
    // 提交已经生成，后续收尾不能再被取消打断，否则真实索引与新的 HEAD 对不上。
    uncancellable(async {
        if let (true, Some(target)) = (opts.amend, &opts.amend_commit) {
            squash::into_target(eng, root, target, before.as_deref(), opts).await?;
        }
        if let Err(e) = staging.finish(eng).await {
            out.add_output(&e.message);
        }
        store::after_commit(eng, p, root, plan.partial).await?;
        finished(eng, root, plan.items.len()).await
    })
    .await
}

pub(crate) async fn uncancellable<F: std::future::Future>(f: F) -> F::Output {
    crate::task::scope(crate::task::TaskCtx { id: None, cancel: Default::default() }, f).await
}

/// 执行提交；若进程报错但 HEAD 已经前移（例如在 post-commit 阶段被取消），按成功处理。
async fn git_commit_checked(eng: &Arc<Engine>, root: &Path, before: Option<&str>, message: &str, opts: &CommitOptions, cleanup: bool, index: Option<&Path>) -> Result<String> {
    let r = git_commit(eng, root, message, opts, cleanup, index).await;
    if let Err(e) = &r {
        if uncancellable(crate::base::head(eng, root)).await?.as_deref() != before {
            return Ok(e.message.clone());
        }
    }
    r
}

pub(crate) async fn finished(eng: &Arc<Engine>, root: &Path, files_count: usize) -> Result<Done> {
    let o = GitCmd::new(eng, root, "log").args(["-1", "--encoding=UTF-8", "--format=%H%x00%s"]).silent().run_ok().await?.text();
    let (hash, subject) = o.trim_end().split_once('\0').unwrap_or((o.trim_end(), ""));
    Ok(Done { root: root.to_path_buf(), hash: hash.into(), subject: subject.into(), files_count })
}

/// 执行 `git commit -F`，`index` 为 None 时使用真实索引。返回 hook 等的输出。
async fn git_commit(eng: &Arc<Engine>, root: &Path, message: &str, opts: &CommitOptions, cleanup: bool, index: Option<&Path>) -> Result<String> {
    let cfg = prepare::Config::read(eng, root).await?;
    let mut message = message.to_string();
    if let (true, Some(t)) = (opts.amend, &opts.amend_commit) {
        message = format!("amend! {}\n\n{message}", squash::subject(eng, root, t).await?);
    }
    let encoding = cfg.get("i18n.commitencoding").unwrap_or("UTF-8").to_string();
    let message = message.replace("\r\n", "\n");
    let encoded = crate::modules::content::encode_strict(&message, &encoding, false, "lf").ok();
    let mut c = GitCmd::new(eng, root, "commit");
    if encoded.is_none() {
        // 配置的编码表示不了这条消息，改用 UTF-8 并让提交如实标明。
        c = c.config("i18n.commitEncoding=UTF-8");
    }
    let file = MessageFile::create(eng, &encoded.unwrap_or_else(|| message.into_bytes()))?;
    c = c.arg("-F").arg(&file.0);
    if let Some(i) = index {
        c = c.env("GIT_INDEX_FILE", i.as_os_str());
    }
    if opts.amend {
        c = c.arg(if opts.amend_commit.is_some() { "--allow-empty" } else { "--amend" });
    }
    c = c
        .arg_if(opts.allow_empty, "--allow-empty")
        .arg_if(opts.sign_off, "--signoff")
        .arg_if(opts.no_verify || !eng.settings.get().git.run_hooks, "--no-verify")
        .arg_if(cleanup, "--cleanup=strip");
    match &opts.gpg_sign {
        Value::String(k) if k.is_empty() => c = c.arg("-S"),
        Value::String(k) => c = c.arg(format!("-S{k}")),
        Value::Bool(false) => c = c.arg("--no-gpg-sign"),
        _ => {}
    }
    if let Some(a) = opts.author.as_deref().filter(|_| opts.amend_commit.is_none()) {
        c = c.arg(format!("--author={a}"));
    }
    if let Some(d) = &opts.date {
        c = c.arg(format!("--date={d}"));
    }
    let o = c.arg("--").run().await?;
    if o.ok() {
        return Ok(o.stderr);
    }
    Err(commit_error(&o))
}

/// 消息经文件传递：长度不受命令行限制，也不会出现在进程列表里。
struct MessageFile(PathBuf);
impl MessageFile {
    fn create(eng: &Engine, data: &[u8]) -> Result<Self> {
        let p = eng.data_dir.join("tmp").join(format!("git-commit-msg-{}.txt", crate::util::random_id()));
        crate::util::write_atomic(&p, data)?;
        Ok(Self(p))
    }
}
impl Drop for MessageFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn commit_error(o: &GitOutput) -> RpcError {
    let (out, err) = (o.text(), o.stderr.as_str());
    let starts = |ps: &[&str]| out.lines().any(|l| ps.iter().any(|p| l.to_ascii_lowercase().starts_with(p)));
    let code = if err.contains("gpg failed to sign the data") || err.contains("failed to write commit object") && err.contains("sign") {
        "gpgFailed"
    } else if starts(&["no changes", "nothing added to commit", "nothing to commit"]) {
        "nothingToCommit"
    } else if err.contains("Please tell me who you are") || err.contains("empty ident name") || err.contains("unable to auto-detect email address") {
        "noIdentity"
    } else if err.contains("due to empty commit message") {
        "emptyMessage"
    } else if err.contains("index.lock") {
        "indexLocked"
    } else {
        return o.to_error("commit");
    };
    let msg = if code == "nothingToCommit" { "Nothing to commit".to_string() } else { clean_error(&o.all_text()) };
    RpcError { code: code.into(), message: msg, details: o.to_error("commit").details }
}

/// 通用错误码 `git` 没有额外信息，不作为原因返回。
pub(crate) fn root_error(root: &Path, e: RpcError) -> RootError {
    let mut r = RootError::new(root, e.message);
    if e.code != "git" {
        r.reason = Some(e.code);
    }
    r.files = e.details.as_ref().and_then(|d| serde_json::from_value(d.get("files")?.clone()).ok());
    r
}

/// `stage.commit` 的结果同样使用 [`CommitResult`]。
pub(crate) async fn commit_staged(eng: &Arc<Engine>, p: &Arc<Project>, roots: &[PathBuf], message: &str, opts: &CommitOptions, commit_all: bool) -> Result<CommitResult> {
    validate(opts)?;
    let known = p.roots.read().clone();
    let mut roots = roots.to_vec();
    if let Some(r) = roots.iter().find(|r| !known.contains(r)) {
        return Err(RpcError::not_found(format!("Unknown repository {}", r.display())));
    }
    roots.sort_by_key(|r| std::cmp::Reverse(r.components().count()));
    history::add_message(eng, p, message)?;
    let cleanup = any_template(eng, p).await?;
    let mut out = CommitResult::default();
    for root in &roots {
        let r = match eng.write_lock(root).await {
            Ok(_g) => staged_root(eng, root, message, opts, cleanup, commit_all, &mut out).await,
            Err(e) => Err(e),
        };
        notify(eng, root);
        match r {
            Ok(d) => out.committed.push(d),
            Err(e) => out.fail(root, e)?,
        }
    }
    Ok(out)
}

async fn staged_root(eng: &Arc<Engine>, root: &Path, message: &str, opts: &CommitOptions, cleanup: bool, commit_all: bool, out: &mut CommitResult) -> Result<Done> {
    use crate::modules::changes::status;
    let st = status::read(eng, root, status::TRACKED).await?;
    let unmerged: Vec<&str> = st.entries.iter().filter(|e| e.unmerged).map(|e| e.path.as_str()).collect();
    if !unmerged.is_empty() {
        return Err(RpcError::new("unresolvedConflicts", "Committing is not possible because you have unmerged files.").with(json!({ "files": unmerged })));
    }
    let staged = st.entries.iter().filter(|e| e.x != '.').count();
    let before = crate::base::head(eng, root).await?;
    let all: Vec<String> = if commit_all && staged == 0 && !opts.amend { st.entries.iter().map(|e| e.path.clone()).collect() } else { vec![] };
    let target = opts.amend_commit.as_ref().filter(|_| opts.amend);
    if all.is_empty() && target.is_none() {
        // 提交的就是真实索引，由 git 自己维护，没有需要撤销的准备工作。
        let output = git_commit_checked(eng, root, before.as_deref(), message, opts, cleanup, None).await?;
        out.add_output(&output);
        return uncancellable(finished(eng, root, staged)).await;
    }
    let staging = index::Staging::new(eng, root, before.as_deref()).await?;
    staging.add(eng, &all).await?;
    staging.save(Default::default())?;
    let output = git_commit_checked(eng, root, before.as_deref(), message, opts, cleanup, Some(&staging.index())).await?;
    uncancellable(async {
        if let Some(target) = target {
            squash::into_target(eng, root, target, before.as_deref(), opts).await?;
        }
        out.add_output(&output);
        if let Err(e) = staging.finish(eng).await {
            out.add_output(&e.message);
        }
        finished(eng, root, staged.max(all.len())).await
    })
    .await
}
