//! 并发 fetch 与后台的传入检查。对应 IDEA 的 GitFetchSupportImpl。
use super::net;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::branch::multi::*;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

/// ssh 连接复用的上限，IDEA 用同样的数值限制并发。
const MAX_CONNECTIONS: usize = 10;

#[derive(Debug, Clone)]
pub struct Job {
    pub root: PathBuf,
    pub remote: String,
    pub refspec: Option<String>,
    pub unshallow: bool,
}

impl Job {
    pub fn new(root: &Path, remote: &str) -> Self {
        Self { root: root.to_path_buf(), remote: remote.into(), refspec: None, unshallow: false }
    }
}

fn command(eng: &Arc<Engine>, j: &Job) -> GitCmd {
    let s = eng.settings.get().git;
    let mut c = GitCmd::new(eng, &j.root, "fetch").arg(&j.remote);
    if let Some(r) = &j.refspec {
        c = c.arg(r);
    }
    c = c.arg("--recurse-submodules=no");
    if matches!(s.fetch_tags_mode.as_str(), "--tags" | "--no-tags" | "--prune-tags") {
        c = c.arg(&s.fetch_tags_mode);
    }
    c.arg_if(j.unshallow, "--unshallow")
        .arg("--progress")
        // 指定 refspec 时 --prune 的对象是目标引用，通配到 refs/heads 会删掉本地分支。
        .arg_if(s.fetch_prune && j.refspec.is_none(), "--prune")
}

/// 并发执行，结果与 `jobs` 顺序一致。任务被取消时返回 canceled。
pub async fn run_jobs(eng: &Arc<Engine>, jobs: &[Job], silent: bool) -> Result<Vec<Result<GitOutput>>> {
    let mut max = jobs.len().min(std::thread::available_parallelism().map(|n| n.get() * 2).unwrap_or(2)).clamp(1, MAX_CONNECTIONS);
    if eng.settings.get().git.use_credential_helper {
        for root in jobs.iter().map(|j| &j.root).collect::<HashSet<_>>() {
            // store 直接读写同一个文件，并发会互相覆盖。
            if config_all(eng, root, "credential.helper").await?.iter().any(|h| h.eq_ignore_ascii_case("store")) {
                max = 1;
            }
        }
    }
    let sem = Arc::new(Semaphore::new(max));
    let ctx = crate::task::current();
    // 批次随最后一条命令释放；持有它，排队中的远程才能得知前面已取消。
    let _batch = eng.secrets.batch(&ctx);
    let mut set = JoinSet::new();
    for (i, j) in jobs.iter().cloned().enumerate() {
        let (eng, sem, ctx) = (eng.clone(), sem.clone(), ctx.clone());
        set.spawn(crate::task::scope(ctx, async move {
            let _p = sem.acquire_owned().await;
            (i, net::run(&eng, &j.root, &j.remote, silent, || command(&eng, &j)).await)
        }));
    }
    let mut out: Vec<Option<Result<GitOutput>>> = jobs.iter().map(|_| None).collect();
    while let Some(r) = set.join_next().await {
        let (i, r) = r.map_err(|e| RpcError::internal(e.to_string()))?;
        out[i] = Some(r);
    }
    if ctx.cancel.is_cancelled() {
        return Err(RpcError::canceled());
    }
    Ok(out.into_iter().flatten().collect())
}

pub async fn snapshot(eng: &Arc<Engine>, root: &Path) -> Result<BTreeMap<String, String>> {
    let o = GitCmd::new(eng, root, "for-each-ref").args(["--format=%(refname)%00%(objectname)%00%(symref)"]).silent().run_ok().await?;
    Ok(o.lines()
        .iter()
        .filter_map(|l| {
            let mut f = l.split('\0');
            let (n, h) = (f.next()?, f.next()?);
            f.next().unwrap_or("").is_empty().then(|| (n.to_string(), h.to_string()))
        })
        .collect())
}

#[derive(Deserialize)]
pub struct FetchArgs {
    roots: Vec<PathBuf>,
    #[serde(default)]
    remote: Option<String>,
    #[serde(default)]
    refspec: Option<String>,
    #[serde(default)]
    unshallow: bool,
    #[serde(default)]
    silent: bool,
}

#[derive(Serialize)]
struct Pruned {
    root: PathBuf,
    refs: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    updated_refs: usize,
    errors: Vec<RootError>,
    pruned: Vec<Pruned>,
}

/// 需要单个远程时的选择：唯一的远程、当前分支跟踪的远程、origin，否则不猜。
async fn default_remote(eng: &Arc<Engine>, root: &Path, names: &[String]) -> Result<Option<String>> {
    if let [one] = names {
        return Ok(Some(one.clone()));
    }
    if let Some(b) = base::current_branch(eng, root).await? {
        if let Some((r, _)) = branch_info(eng, root, &b).await?.as_ref().and_then(|i| i.tracked()) {
            return Ok(Some(r.to_string()));
        }
    }
    Ok(names.iter().find(|n| *n == "origin").cloned())
}

pub async fn fetch(eng: &Arc<Engine>, a: FetchArgs) -> Result<FetchResult> {
    for s in [&a.remote, &a.refspec].into_iter().flatten() {
        base::check_ref(s)?;
    }
    let roots = sort_roots(&a.roots);
    let mut res = FetchResult::default();
    let mut jobs = vec![];
    let mut before = HashMap::new();
    for root in &roots {
        let names = remotes(eng, root).await?;
        let chosen: Vec<String> = match &a.remote {
            Some(r) if names.contains(r) => vec![r.clone()],
            Some(r) => {
                res.errors.push(RootError::new(root, format!("No such remote: {r}")).reason("notFound"));
                continue;
            }
            None if a.refspec.is_some() => default_remote(eng, root, &names).await?.into_iter().collect(),
            None => names,
        };
        if chosen.is_empty() {
            continue;
        }
        // 完整仓库上使用 --unshallow 会直接报错。
        let shallow = a.unshallow && base::common_dir(root)?.join("shallow").exists();
        for (i, r) in chosen.iter().enumerate() {
            jobs.push(Job { root: root.clone(), remote: r.clone(), refspec: a.refspec.clone(), unshallow: shallow && i == 0 });
        }
        before.insert(root.clone(), (snapshot(eng, root).await?, chosen.len() > 1));
    }
    let done = run_jobs(eng, &jobs, a.silent).await;
    if let Ok(done) = &done {
        for (j, r) in jobs.iter().zip(done) {
            let mut e = match r {
                Ok(o) if o.ok() => continue,
                Ok(o) => net::root_error(&j.root, "fetch", o),
                Err(e) => from_error(&j.root, e),
            };
            if before.get(&j.root).is_some_and(|b| b.1) {
                e.message = format!("{}: {}", j.remote, e.message);
            }
            res.errors.push(e);
        }
    }
    for root in &roots {
        let Some((old, _)) = before.remove(root) else { continue };
        // 取消时 ref 也可能已经更新了一部分，所以始终广播。
        let new = uncancellable(snapshot(eng, root)).await?;
        let gone: Vec<String> = old.keys().filter(|k| !new.contains_key(*k)).map(|k| short_name(k)).collect();
        res.updated_refs += gone.len() + new.iter().filter(|(k, v)| old.get(*k) != Some(v)).count();
        if !gone.is_empty() {
            res.pruned.push(Pruned { root: root.clone(), refs: gone });
        }
        eng.notify_repo_changed(root, &[RepoChangeKind::Refs], None);
    }
    done.map(|_| res)
}

fn short_name(full: &str) -> String {
    ["refs/remotes/", "refs/tags/", "refs/heads/"].iter().find_map(|p| full.strip_prefix(p)).unwrap_or(full).to_string()
}

#[derive(Deserialize)]
pub struct IncomingArgs {
    roots: Vec<PathBuf>,
}
#[derive(Serialize)]
pub struct Incoming {
    root: PathBuf,
    /// 远程上有尚未获取的提交的本地分支。
    branches: Vec<String>,
}

fn is_ssh(urls: &[String]) -> bool {
    urls.iter().any(|u| match u.split_once("://") {
        Some((scheme, _)) => scheme.contains("ssh"),
        // host:path；单字母是 Windows 盘符。
        None => u.split_once(':').is_some_and(|(h, _)| h.len() > 1 && !h.contains(['/', '\\'])),
    })
}

/// 第三方 ssh-agent（1Password 等）每次用密钥都可能弹窗确认；macOS 自带的不会。规则同 IDEA 的 hasExternalSSHAgent。
fn external_agent() -> bool {
    let Some(sock) = std::env::var_os("SSH_AUTH_SOCK").filter(|s| !s.is_empty()) else { return false };
    let p = Path::new(&sock);
    !sock.to_string_lossy().contains("com.apple.launchd") || std::fs::symlink_metadata(p).is_ok_and(|m| m.is_symlink())
}

/// 用 ls-remote 比较哈希，不下载对象，也从不询问凭据。连不上的远程直接忽略。
pub async fn check_incoming(eng: &Arc<Engine>, a: IncomingArgs) -> Result<Vec<Incoming>> {
    let mut out = vec![];
    for root in sort_roots(&a.roots) {
        let mut by_remote: BTreeMap<String, Vec<(String, String, String)>> = BTreeMap::new();
        for (name, i) in branches(eng, &root, "refs/heads").await? {
            let (Some(up), Some(r), Some(rr)) = (&i.upstream, i.remote.as_ref().filter(|r| *r != "."), &i.remote_ref) else { continue };
            if let Some(h) = ref_hash(eng, &root, up).await? {
                by_remote.entry(r.clone()).or_default().push((name, rr.clone(), h));
            }
        }
        let mut names = vec![];
        for (remote, list) in by_remote {
            if external_agent() && is_ssh(&config_all(eng, &root, &format!("remote.{remote}.url")).await?) {
                continue;
            }
            let refs: Vec<&str> = list.iter().map(|x| x.1.as_str()).collect();
            // 分支很多时逐个列出会超出 Windows 命令行长度，改为取全部再过滤。
            let refs = if refs.len() > 50 { vec![] } else { refs };
            let o = net::run(eng, &root, &remote, true, || GitCmd::new(eng, &root, "ls-remote").silent().args(["--heads", &remote]).args(refs.iter().copied())).await?;
            if !o.ok() {
                continue;
            }
            let actual: HashMap<String, String> = o.lines().iter().filter_map(|l| l.split_once('\t').map(|(h, r)| (r.to_string(), h.to_string()))).collect();
            names.extend(list.into_iter().filter(|(_, r, h)| actual.get(r).is_some_and(|x| x != h)).map(|x| x.0));
        }
        out.push(Incoming { root, branches: names });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::is_ssh;

    #[test]
    fn ssh_urls() {
        let f = |u: &str| is_ssh(&[u.to_string()]);
        assert!(f("git@github.com:a/b.git") && f("ssh://host/x") && f("git+ssh://host/x"));
        assert!(!f("https://github.com/a:b") && !f("/tmp/a:b/x.git") && !f("C:\\repo\\x.git") && !f("file:///x"));
    }
}
