//! 推送。对应 IDEA 的 GitPushOperation / GitPushNativeResultParser。
//! 被拒绝后的“更新并重推”由前端编排：sync.update 成功后再次调用 sync.push。
use super::net;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::{GitCmd, GitOutput};
use crate::modules::branch::multi::*;
use crate::types::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Target {
    pub remote: String,
    pub branch: String,
}

impl Target {
    /// 远程上的完整引用名；refs/for/main 之类的特殊引用原样使用。
    pub fn full(&self) -> String {
        if self.branch.starts_with("refs/") { self.branch.clone() } else { format!("refs/heads/{}", self.branch) }
    }
    /// 去掉 refs/heads/ 的分支名，用于受保护分支匹配，避免用全名绕过检查。
    pub fn short(&self) -> String {
        let f = self.full();
        f.strip_prefix("refs/heads/").map(str::to_string).unwrap_or(f)
    }
    /// 本地的跟踪引用；特殊引用没有。
    pub fn tracking(&self) -> Option<String> {
        self.full().strip_prefix("refs/heads/").map(|b| format!("refs/remotes/{}/{b}", self.remote))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    root: PathBuf,
    source: String,
    target: Target,
    #[serde(default)]
    set_upstream: Option<bool>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Tags {
    None,
    All,
    FollowTags,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushArgs {
    specs: Vec<Spec>,
    force: bool,
    tags: Tags,
    no_verify: bool,
    /// 放弃 lease 检查（用户在 stale 提示中选择“仍然强制推送”）。
    #[serde(default)]
    no_lease: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRepoResult {
    root: PathBuf,
    source: String,
    target: Target,
    status: &'static str,
    commits: usize,
    pushed_tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    can_update: Option<bool>,
}

#[derive(Serialize)]
pub struct PushResult {
    results: Vec<PushRepoResult>,
    output: String,
}

#[derive(Debug, PartialEq)]
pub struct PorcelainLine {
    pub flag: char,
    pub from: String,
    pub to: String,
    pub summary: String,
    pub reason: Option<String>,
}

/// 解析 `<flag>\t<from>:<to>\t<summary> (<reason>)`。删除时 from 为空。
pub fn parse_porcelain(out: &str) -> Vec<PorcelainLine> {
    out.lines()
        .filter_map(|l| {
            let mut f = l.splitn(3, '\t');
            let flag = f.next()?.chars().last()?;
            if !" +-*!=".contains(flag) {
                return None;
            }
            let (from, to) = f.next()?.split_once(':')?;
            let rest = f.next()?;
            let (summary, reason) = match rest.split_once('(') {
                Some((s, r)) => (s, Some(r.rsplit_once(')').map(|x| x.0).unwrap_or(r).to_string())),
                None => (rest, None),
            };
            Some(PorcelainLine { flag, from: from.into(), to: to.into(), summary: summary.trim().into(), reason })
        })
        .collect()
}

fn status_of(l: &PorcelainLine) -> &'static str {
    match l.flag {
        ' ' | '-' => "success",
        '+' => "forced",
        '*' => "newBranch",
        '=' => "upToDate",
        _ => {
            let r = l.reason.as_deref().unwrap_or("");
            if r.contains("non-fast-forward") || r.contains("fetch first") || r.contains("failed to lock") {
                "rejectedNoFf"
            } else if r.contains("stale info") {
                "rejectedStale"
            } else {
                "rejectedOther"
            }
        }
    }
}

struct Source {
    /// 推送用的完整写法：refs/heads/x 或提交哈希。
    rev: String,
    branch: Option<BranchInfo>,
}

async fn resolve_source(eng: &Arc<Engine>, root: &Path, s: &str) -> Result<Source> {
    base::check_ref(s)?;
    let name = s.strip_prefix("refs/heads/").unwrap_or(s);
    if let Some(b) = branch_info(eng, root, name).await? {
        return Ok(Source { rev: format!("refs/heads/{name}"), branch: Some(b) });
    }
    match base::rev_parse(eng, root, s).await? {
        Some(rev) => Ok(Source { rev, branch: None }),
        None => Err(RpcError::not_found(format!("Unknown revision: {s}"))),
    }
}

pub async fn push(eng: &Arc<Engine>, a: PushArgs) -> Result<PushResult> {
    // 先校验全部目标，避免推了一半才发现有仓库不允许强推。
    for s in &a.specs {
        check_target(eng, &s.root, &s.target).await?;
        if a.force && base::is_protected(eng, &s.target.short()) {
            return Err(RpcError::new("protectedBranch", format!("Force push to '{}' is prohibited", s.target.short()))
                .with(json!({"root": s.root, "branch": s.target.short()})));
        }
    }
    let order = sort_roots(&a.specs.iter().map(|s| s.root.clone()).collect::<Vec<_>>());
    let mut specs: Vec<&Spec> = a.specs.iter().collect();
    specs.sort_by_key(|s| order.iter().position(|r| *r == s.root));
    let mut res = PushResult { results: vec![], output: String::new() };
    let mut canceled = false;
    for s in specs {
        let empty = |status, message| PushRepoResult {
            root: s.root.clone(),
            source: s.source.clone(),
            target: s.target.clone(),
            status,
            commits: 0,
            pushed_tags: vec![],
            message,
            can_update: None,
        };
        if canceled {
            res.results.push(empty("notPushed", None));
            continue;
        }
        // 单个仓库失败不影响其余仓库。
        match push_one(eng, s, &a, &mut res.output).await {
            Ok(r) => res.results.push(r),
            Err(e) if e.is_canceled() => {
                canceled = true;
                res.results.push(empty("notPushed", None));
            }
            Err(e) => res.results.push(empty("error", Some(e.message))),
        }
        eng.notify_repo_changed(&s.root, &[RepoChangeKind::Refs, RepoChangeKind::Config], None);
    }
    if canceled && res.results.iter().all(|r| r.status == "notPushed") {
        return Err(RpcError::canceled());
    }
    Ok(res)
}

pub async fn check_target(eng: &Arc<Engine>, root: &Path, t: &Target) -> Result<()> {
    check_remote(eng, root, &t.remote).await?;
    base::check_ref(&t.branch)?;
    let o = GitCmd::new(eng, root, "check-ref-format").arg(t.full()).silent().run().await?;
    // 含 `:` 的名称会改变 refspec 的含义，check-ref-format 会拒绝它。
    if o.ok() { Ok(()) } else { Err(RpcError::invalid(format!("Invalid target branch: {:?}", t.branch))) }
}

async fn push_one(eng: &Arc<Engine>, s: &Spec, a: &PushArgs, output: &mut String) -> Result<PushRepoResult> {
    let root = &s.root;
    let src = resolve_source(eng, root, &s.source).await?;
    let known = match s.target.tracking() {
        Some(t) => ref_hash(eng, root, &t).await?,
        None => None,
    };
    let upstream = src.branch.as_ref().is_some_and(|b| s.set_upstream.unwrap_or(known.is_none() && b.tracked().is_none()));
    // 新分支没有旧位置可比，推送前先数出该远程没有的提交。
    let new_commits = count(eng, root, &[&src.rev, "--not", &format!("--remotes={}", s.target.remote)]).await.unwrap_or(0);
    let full = s.target.full();
    let spec = format!("{}:{full}", src.rev);
    let lease = format!("--force-with-lease={full}:{}", known.as_deref().unwrap_or(""));
    let o = net::run(eng, root, &s.target.remote, false, || {
        GitCmd::new(eng, root, "push")
            .args(["--progress", "--porcelain", &s.target.remote, &spec])
            .arg_if(upstream, "--set-upstream")
            .arg_if(a.force && !a.no_lease, &lease)
            .arg_if(a.force && a.no_lease, "--force")
            .arg_if(a.tags == Tags::All, "--tags")
            .arg_if(a.tags == Tags::FollowTags, "--follow-tags")
            .arg_if(a.no_verify, "--no-verify")
    })
    .await?;
    append(output, &o);
    let lines = parse_porcelain(&o.text());
    let mut r = PushRepoResult {
        root: root.clone(),
        source: s.source.clone(),
        target: s.target.clone(),
        status: "error",
        commits: 0,
        pushed_tags: vec![],
        message: None,
        can_update: None,
    };
    let Some(main) = lines.iter().find(|l| l.to == full && !l.from.is_empty()) else {
        // 连接失败、pre-push 钩子拒绝等情况下没有任何引用结果。
        r.message = Some(net::error(&o, "push").message);
        return Ok(r);
    };
    r.status = status_of(main);
    r.commits = match main.flag {
        '*' => new_commits,
        ' ' | '+' => match main.summary.split_once("..") {
            Some((x, y)) => count(eng, root, &[y.trim_start_matches('.'), &format!("^{x}")]).await.unwrap_or(0),
            None => 0,
        },
        _ => 0,
    };
    let tags = lines.iter().filter(|l| l.to.starts_with("refs/tags/"));
    r.pushed_tags = tags.clone().filter(|l| "*+".contains(l.flag)).map(|l| l.to["refs/tags/".len()..].to_string()).collect();
    let rejected: Vec<String> =
        tags.filter(|l| l.flag == '!').map(|l| format!("{}: {}", l.to, l.reason.as_deref().unwrap_or(&l.summary))).collect();
    if main.flag == '!' {
        // 钩子等的解释写在 stderr 的 remote: 行里，只给括号里的原因不够。
        let reason = main.reason.clone().unwrap_or_else(|| main.summary.clone());
        r.message = Some(if r.status == "rejectedOther" && !o.stderr.trim().is_empty() {
            format!("{reason}\n{}", crate::git::clean_error(&o.stderr))
        } else {
            reason
        });
        if r.status == "rejectedNoFf" {
            r.can_update = Some(!a.force && is_current_and_tracked(eng, root, &src, &s.target).await?);
        }
    } else if !rejected.is_empty() {
        r.message = Some(rejected.join("\n"));
    }
    Ok(r)
}

/// 只有推送当前分支到它的上游被拒时，更新当前分支才有意义。
async fn is_current_and_tracked(eng: &Arc<Engine>, root: &Path, src: &Source, t: &Target) -> Result<bool> {
    let Some(b) = &src.branch else { return Ok(false) };
    let current = base::current_branch(eng, root).await?.map(|c| format!("refs/heads/{c}"));
    Ok(current.as_deref() == Some(&src.rev) && b.upstream.is_some() && b.upstream == t.tracking())
}

fn append(output: &mut String, o: &GitOutput) {
    for t in [o.stderr.clone(), o.text()] {
        if !t.trim().is_empty() {
            output.push_str(&crate::util::mask_url_password(t.trim_end()));
            output.push('\n');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain() {
        let out = "To /tmp/r.git\n \trefs/heads/main:refs/heads/main\t1a2b..3c4d\n+\trefs/heads/a:refs/heads/a\t1a...2b (forced update)\n*\trefs/tags/v1:refs/tags/v1\t[new tag]\n!\trefs/heads/b:refs/heads/b\t[rejected] (non-fast-forward)\n!\trefs/heads/c:refs/heads/c\t[remote rejected] (pre-receive hook declined)\n=\trefs/heads/d:refs/heads/d\t[up to date]\n!\trefs/heads/e:refs/heads/e\t[rejected] (stale info)\nDone\n";
        let v = parse_porcelain(out);
        let st: Vec<_> = v.iter().map(status_of).collect();
        assert_eq!(st, ["success", "forced", "newBranch", "rejectedNoFf", "rejectedOther", "upToDate", "rejectedStale"]);
        assert_eq!(v[0].summary, "1a2b..3c4d");
        assert_eq!(v[4].reason.as_deref(), Some("pre-receive hook declined"));
        assert_eq!(parse_porcelain("-\t:refs/heads/x\t[deleted]")[0].from, "");
        assert!(parse_porcelain("fatal: boom\n").is_empty());
    }

    #[test]
    fn target_names() {
        let t = |b: &str| Target { remote: "origin".into(), branch: b.into() };
        assert_eq!(t("refs/heads/main").short(), "main");
        assert_eq!(t("a/b").tracking().as_deref(), Some("refs/remotes/origin/a/b"));
        assert_eq!((t("refs/for/main").full(), t("refs/for/main").tracking()), ("refs/for/main".to_string(), None));
    }
}
