//! 直接读取仓库各部分信息：引用、远程、工作树、子模块、变基进度、最近分支。
use super::*;
use crate::error::RpcError;
use crate::git::GitOutput;
use crate::modules::changes::status::run_on_paths;
use crate::modules::project::roots::same_path;
use std::collections::{HashMap, HashSet};

const ZERO: &str = "0000000000000000000000000000000000000000";

/// 一次读全部引用。日期取 creatordate：提交为提交时间，附注标签为打标时间。
const REF_FORMAT: &str = "%(refname)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(creatordate:unix)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)";

#[derive(Debug, Clone, PartialEq)]
pub struct Upstream {
    pub full: String,
    pub remote: String,
    pub remote_ref: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RefRow {
    pub full: String,
    pub hash: String,
    pub annotated: bool,
    /// 标签指向另一个标签，需要进一步解引用。
    pub nested: bool,
    pub time: i64,
    pub symref: bool,
    pub upstream: Option<Upstream>,
}

pub fn parse_refs(text: &str) -> Vec<RefRow> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\0').collect();
            let [full, kind, oid, pkind, poid, time, symref, up, up_remote, up_ref] = f[..] else { return None };
            let annotated = kind == "tag";
            Some(RefRow {
                full: full.into(),
                hash: if annotated && !poid.is_empty() { poid } else { oid }.into(),
                annotated,
                nested: annotated && pkind == "tag",
                time: time.parse().unwrap_or(0),
                symref: !symref.is_empty(),
                upstream: (!up.is_empty()).then(|| Upstream { full: up.into(), remote: up_remote.into(), remote_ref: up_ref.into() }),
            })
        })
        .collect()
}

pub async fn refs(eng: &Arc<Engine>, root: &Path) -> Result<Vec<RefRow>> {
    const SCOPE: [&str; 4] = ["refs/heads", "refs/remotes", "refs/tags", "refs/stash"];
    let run = |fmt: &str| GitCmd::new(eng, root, "for-each-ref").arg(format!("--format={fmt}")).args(SCOPE).silent().run();
    let mut o = run(REF_FORMAT).await?;
    if !o.ok() {
        // 个别引用指向的对象缺失时，整条命令会失败；退回只读引用文件的格式，别让界面整个空掉。
        o = run("%(refname)%00commit%00%(objectname)%00%00%000%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)").await?;
        if !o.ok() {
            return Err(o.to_error("for-each-ref"));
        }
    }
    let mut rows = parse_refs(&o.text());
    let nested: Vec<usize> = rows.iter().enumerate().filter(|(_, r)| r.nested).map(|(i, _)| i).collect();
    if !nested.is_empty() {
        let input: String = nested.iter().map(|i| format!("{}^{{}}\n", rows[*i].full)).collect();
        let o = GitCmd::new(eng, root, "cat-file").arg("--batch-check=%(objectname)").stdin(input).silent().run_ok().await?;
        for (i, h) in nested.into_iter().zip(o.lines()) {
            if h.chars().all(|c| c.is_ascii_hexdigit()) {
                rows[i].hash = h;
            }
        }
    }
    Ok(rows)
}

/// 读取 `git config -z --get-regexp` 的输出为 (键, 值)。没有匹配项时退出码为 1。
fn config_pairs(o: &GitOutput) -> Vec<(String, String)> {
    base::split_z(&o.stdout).into_iter().map(|e| e.split_once('\n').map(|(k, v)| (k.to_string(), v.to_string())).unwrap_or((e, String::new()))).collect()
}

/// `<前缀>.<名称>.<变量>`，名称本身可含点号。
fn split_key<'a>(key: &'a str, section: &str) -> Option<(&'a str, &'a str)> {
    key.strip_prefix(section)?.strip_prefix('.')?.rsplit_once('.')
}

pub async fn remotes(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Remote>> {
    let o = GitCmd::new(eng, root, "config").args(["-z", "--get-regexp", r"^remote\..*\.(url|pushurl)$"]).silent().run().await?;
    let mut out: Vec<Remote> = vec![];
    for (k, v) in config_pairs(&o) {
        let Some((name, var)) = split_key(&k, "remote") else { continue };
        let i = out.iter().position(|r| r.name == name).unwrap_or_else(|| {
            out.push(Remote { name: name.into(), url: String::new(), push_url: None });
            out.len() - 1
        });
        let r = &mut out[i];
        // 同名多值时 fetch 只用第一个。
        match var {
            "url" if r.url.is_empty() => r.url = v,
            "pushurl" if r.push_url.is_none() => r.push_url = Some(v),
            _ => {}
        }
    }
    Ok(out)
}

/// `.gitmodules` 中 path 与 url 都存在的子模块路径。
pub async fn gitmodules(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    if !root.join(".gitmodules").is_file() {
        return Ok(vec![]);
    }
    let o = GitCmd::new(eng, root, "config").args(["-z", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.(path|url)$"]).silent().run().await?;
    let pairs = config_pairs(&o);
    let with_url: HashSet<&str> = pairs.iter().filter_map(|(k, _)| split_key(k, "submodule")).filter(|(_, v)| *v == "url").map(|(n, _)| n).collect();
    Ok(pairs
        .iter()
        .filter_map(|(k, v)| split_key(k, "submodule").map(|(n, var)| (n, var, v)))
        .filter(|(n, var, v)| *var == "path" && with_url.contains(n) && !v.is_empty())
        .map(|(_, _, v)| v.trim_end_matches('/').to_string())
        .collect())
}

pub async fn submodules(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Submodule>> {
    let paths = gitmodules(eng, root).await?;
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut out = vec![];
    for o in run_on_paths(eng, root, "ls-files", &["-s", "-z"], &paths, true).await? {
        for e in base::split_z(&o.stdout) {
            if let Some((meta, path)) = e.split_once('\t') {
                let mut m = meta.split(' ');
                if m.next() == Some("160000") && !out.iter().any(|s: &Submodule| s.path == path) {
                    out.push(Submodule { path: path.into(), hash: m.next().unwrap_or_default().into() });
                }
            }
        }
    }
    Ok(out)
}

/// git 恒用 `/`；转成本机分隔符后才能与仓库根直接比较、展示。
pub(crate) fn native(p: &str) -> PathBuf {
    if cfg!(windows) { PathBuf::from(p.replace('/', "\\")) } else { PathBuf::from(p) }
}

pub fn parse_worktrees(text: &str, sep: char) -> Vec<Worktree> {
    let mut out: Vec<Worktree> = vec![];
    let mut first = true;
    for block in text.split(&format!("{sep}{sep}")).filter(|b| !b.trim_matches(sep).is_empty()) {
        let mut w = Worktree { path: PathBuf::new(), hash: String::new(), branch: None, is_main: first, is_current: false, locked: false, prunable: false };
        first = false;
        let mut usable = false;
        for l in block.split(sep) {
            let (k, v) = l.split_once(' ').unwrap_or((l, ""));
            match k {
                "worktree" => w.path = native(v),
                "HEAD" => w.hash = v.into(),
                "branch" => {
                    w.branch = Some(v.strip_prefix("refs/heads/").unwrap_or(v).into());
                    usable = true;
                }
                "detached" => usable = true,
                "locked" => w.locked = true,
                "prunable" => w.prunable = true,
                _ => {}
            }
        }
        // 裸仓库条目既无分支也非游离，不是可用的工作树。
        if usable {
            out.push(w);
        }
    }
    out
}

pub async fn worktrees(eng: &Arc<Engine>, root: &Path, head: Option<&str>, branch: Option<&str>) -> Result<Vec<Worktree>> {
    let (git, common) = (base::git_dir(root)?, base::common_dir(root)?);
    let own_is_main = same_path(&git, &common);
    let linked = std::fs::read_dir(common.join("worktrees")).map(|mut d| d.next().is_some()).unwrap_or(false);
    let me = |is_main| Worktree {
        path: root.to_path_buf(),
        hash: head.unwrap_or(ZERO).into(),
        branch: branch.map(Into::into),
        is_main,
        is_current: true,
        locked: false,
        prunable: false,
    };
    if own_is_main && !linked {
        return Ok(vec![me(true)]);
    }
    let run = |z: bool| GitCmd::new(eng, root, "worktree").args(["list", "--porcelain"]).arg_if(z, "-z").silent().run();
    // -z 自 2.36 起支持，旧版本以用法错误退出。
    let o = run(true).await?;
    let mut list = if o.ok() {
        parse_worktrees(&o.text(), '\0')
    } else {
        let o = run(false).await?;
        if !o.ok() {
            return Err(o.to_error("worktree"));
        }
        parse_worktrees(&o.text().replace('\r', ""), '\n')
    };
    for w in &mut list {
        // 子模块的主工作树会被 git 报告成 .git/modules/<name>。
        if w.is_main && own_is_main && same_path(&w.path, &common) {
            w.path = root.to_path_buf();
        }
        w.is_current = same_path(&w.path, root);
        if w.is_current {
            w.path = root.to_path_buf();
        }
        // prunable 标记自 2.31 起才输出。
        w.prunable |= !w.is_main && !w.locked && !w.path.exists();
    }
    Ok(list)
}

/// 最近检出过的本地分支，新到旧。
pub async fn recent_branches(eng: &Arc<Engine>, root: &Path) -> Result<Vec<String>> {
    let o = GitCmd::new(eng, root, "reflog").args(["show", "--max-count=50", "--grep-reflog=checkout:", "--format=%gs", "HEAD", "--"]).silent().run().await?;
    Ok(if o.ok() { parse_recent(&o.text()) } else { vec![] })
}

pub fn parse_recent(text: &str) -> Vec<String> {
    const FROM: &str = "checkout: moving from ";
    let mut out: Vec<String> = vec![];
    let mut previous = None;
    for l in text.lines() {
        let Some(i) = l.rfind(" to ").filter(|i| *i > 0) else { continue };
        let name = &l[i + 4..];
        if !out.iter().any(|n| n == name) {
            out.push(name.into());
        }
        // IDEA 另外记着“上次检出之前所在的分支”；它就是最新一条记录的起点。
        if previous.is_none() {
            previous = l[..i].strip_prefix(FROM).map(str::to_string);
        }
    }
    if let Some(p) = previous.filter(|p| !out.contains(p)) {
        out.push(p);
    }
    out
}

fn read_trim(p: PathBuf) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub async fn rebase_progress(eng: &Arc<Engine>, root: &Path, conflicts: bool) -> Result<Option<RebaseProgress>> {
    let g = base::git_dir(root)?;
    let merge = g.join("rebase-merge");
    let is_merge = merge.is_dir();
    let d = if is_merge { merge } else { g.join("rebase-apply") };
    if !d.is_dir() {
        return Ok(None);
    }
    let num = |n: &str| read_trim(d.join(n)).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let (current, total) = if is_merge { (num("msgnum"), num("end")) } else { (num("next"), num("last")) };
    let last_done = read_trim(d.join("done")).and_then(|t| t.lines().rev().find(|l| !l.trim().is_empty()).map(|l| l.split_whitespace().next().unwrap_or("").to_string()));
    let stopped_for_edit = !conflicts
        && match last_done.as_deref() {
            // edit 步骤自身冲突时没有 amend 文件，那属于冲突而不是停下供编辑。
            Some("edit" | "e") => d.join("amend").exists(),
            Some("break" | "b") => true,
            _ => false,
        };
    let commit = match read_trim(g.join("REBASE_HEAD")).or_else(|| read_trim(d.join("original-commit"))) {
        Some(c) => Some(c),
        // stopped-sha 可能是缩写。
        None => match read_trim(d.join("stopped-sha")) {
            Some(s) => base::rev_parse(eng, root, &s).await?,
            None => None,
        },
    };
    Ok(Some(RebaseProgress {
        branch: read_trim(d.join("head-name")).and_then(|s| s.strip_prefix("refs/heads/").map(str::to_string)),
        onto: read_trim(d.join("onto")),
        current,
        total,
        stopped_for_edit,
        current_commit: commit,
    }))
}

pub fn operation_head(root: &Path, state: RepoState) -> Result<Option<String>> {
    let f = match state {
        RepoState::Merging => "MERGE_HEAD",
        RepoState::CherryPicking => "CHERRY_PICK_HEAD",
        RepoState::Reverting => "REVERT_HEAD",
        _ => return Ok(None),
    };
    // 章鱼合并有多行，取第一个。
    Ok(read_trim(base::git_dir(root)?.join(f)).and_then(|s| s.lines().next().map(str::to_string)))
}

/// 子模块的 git 目录位于父仓库的 `modules/` 之下。
pub fn is_submodule(root: &Path) -> bool {
    if !root.join(".git").is_file() {
        return false;
    }
    let Ok(g) = base::git_dir(root) else { return false };
    let found = g.ancestors().skip(1).any(|a| a.file_name().map(|n| n == "modules").unwrap_or(false) && a.parent().map(|p| p.join("HEAD").is_file()).unwrap_or(false));
    found
}

pub async fn stash_count(eng: &Arc<Engine>, root: &Path) -> Result<u32> {
    if let Ok(b) = std::fs::read(base::common_dir(root)?.join("logs/refs/stash")) {
        return Ok(b.iter().filter(|c| **c == b'\n').count() as u32);
    }
    Ok(GitCmd::new(eng, root, "stash").args(["list", "--format=%H"]).silent().run_ok().await?.lines().len() as u32)
}

/// 把引用行拆成本地分支、远程分支与标签。收藏与领先落后数由上层补上。
pub fn split_refs(rows: Vec<RefRow>, remotes: &[Remote], worktrees: &[Worktree]) -> (Vec<(LocalBranch, Option<String>)>, Vec<RemoteBranch>, Vec<Tag>) {
    let hashes: HashMap<String, String> = rows.iter().map(|r| (r.full.clone(), r.hash.clone())).collect();
    let (mut locals, mut remote, mut tags) = (vec![], vec![], vec![]);
    for r in rows {
        if let Some(name) = r.full.strip_prefix("refs/heads/") {
            let up_hash = r.upstream.as_ref().and_then(|u| hashes.get(&u.full).cloned());
            let tracking = r.upstream.map(|u| TrackInfo {
                upstream: short(&u.full).into(),
                remote_branch: short(&u.remote_ref).into(),
                remote: u.remote,
                ahead: 0,
                behind: 0,
                gone: up_hash.is_none(),
                pending: false,
            });
            let worktree = worktrees.iter().find(|w| !w.is_current && w.branch.as_deref() == Some(name)).map(|w| w.path.clone());
            locals.push((LocalBranch { name: name.into(), hash: r.hash, tracking, favorite: false, worktree, time: r.time }, up_hash));
        } else if let Some(name) = r.full.strip_prefix("refs/remotes/") {
            // 远程名可以含斜杠，取能匹配的最长配置项。
            let known = remotes.iter().map(|x| x.name.as_str()).filter(|n| name.strip_prefix(n).map(|x| x.starts_with('/')).unwrap_or(false)).max_by_key(|n| n.len());
            let (rem, short_name) = match known {
                Some(n) => (n, &name[n.len() + 1..]),
                None => name.split_once('/').unwrap_or(("", name)),
            };
            if short_name == "HEAD" || (r.symref && short_name.ends_with("/HEAD")) {
                continue;
            }
            remote.push(RemoteBranch { name: name.into(), remote: rem.into(), short_name: short_name.into(), hash: r.hash, favorite: false, time: r.time });
        } else if let Some(name) = r.full.strip_prefix("refs/tags/") {
            tags.push(Tag { name: name.into(), hash: r.hash, annotated: r.annotated, favorite: false, time: r.time });
        }
    }
    (locals, remote, tags)
}

fn short(full: &str) -> &str {
    ["refs/heads/", "refs/remotes/", "refs/"].iter().find_map(|p| full.strip_prefix(p)).unwrap_or(full)
}

/// 两个提交之间的领先与落后数。
pub async fn ahead_behind(eng: &Arc<Engine>, root: &Path, local: &str, upstream: &str) -> Result<(u32, u32)> {
    let o = GitCmd::new(eng, root, "rev-list").args(["--left-right", "--count"]).arg(format!("{local}...{upstream}")).arg("--").silent().run_ok().await?;
    let t = o.text();
    let mut n = t.split_whitespace().map(|s| s.parse::<u32>());
    match (n.next(), n.next()) {
        (Some(Ok(a)), Some(Ok(b))) => Ok((a, b)),
        _ => Err(RpcError::internal(format!("Unexpected rev-list output: {t:?}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_follows_reflog() {
        let t = "checkout: moving from old to b\ncheckout: moving from x to go to town\ncheckout: moving from main to b\n";
        assert_eq!(parse_recent(t), ["b", "town", "old"]);
        assert!(parse_recent("").is_empty());
    }

    #[test]
    fn worktrees_are_parsed() {
        let t = "worktree /r\0HEAD aa\0branch refs/heads/a/b\0\0worktree /w 树\0HEAD bb\0detached\0locked 原因 x\0\0worktree /z\0HEAD cc\0branch refs/heads/z\0prunable gone\0\0";
        let v = parse_worktrees(t, '\0');
        assert_eq!((v.len(), v[0].branch.as_deref(), v[0].is_main), (3, Some("a/b"), true));
        assert!(v[1].locked && v[1].branch.is_none() && !v[1].is_main && v[2].prunable);
        // 裸主仓库被丢弃；末块没有空行也要收尾。
        let v = parse_worktrees("worktree /bare\nbare\n\nworktree /w\nHEAD bb\nbranch refs/heads/m", '\n');
        assert_eq!((v.len(), v[0].is_main, v[0].branch.as_deref()), (1, false, Some("m")));
    }

    #[test]
    fn config_keys_keep_dotted_names() {
        assert_eq!(split_key("remote.my.host.url", "remote"), Some(("my.host", "url")));
        assert_eq!(split_key("remote.url", "remote"), None);
    }
}
