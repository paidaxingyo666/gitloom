//! 修正更早的提交（Amend specific commit）：先生成 `amend!` 提交，
//! 再在对象库里重放其后的提交，全程不碰工作区与索引。
use super::CommitOptions;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::rewrite::memory::{Commit, Objects};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

const LIMIT: &str = "20";

#[derive(Serialize)]
pub struct Target {
    hash: String,
    subject: String,
}

/// 可修正的提交：HEAD 起最多 20 个未推送的提交，遇到合并提交即止。
pub async fn targets(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Target>> {
    if crate::base::head(eng, root).await?.is_none() {
        return Ok(vec![]);
    }
    let o = GitCmd::new(eng, root, "log").args(["-n", LIMIT, "--encoding=UTF-8", "--format=%H%x00%P%x00%s", "HEAD", "--not", "--remotes"]).silent().run_ok().await?;
    let mut out = vec![];
    for l in o.lines() {
        let f: Vec<&str> = l.split('\0').collect();
        if f.len() < 3 || f[1].contains(' ') {
            break;
        }
        out.push(Target { hash: f[0].into(), subject: f[2].into() });
    }
    Ok(out)
}

pub async fn subject(eng: &Arc<Engine>, root: &Path, rev: &str) -> Result<String> {
    let Some(h) = crate::base::rev_parse(eng, root, rev).await? else { return Err(missing()) };
    Ok(GitCmd::new(eng, root, "log").args(["-1", "--encoding=UTF-8", "--format=%s", h.as_str()]).silent().run_ok().await?.text().trim_end().to_string())
}

fn missing() -> RpcError {
    RpcError::new("amendTargetNotFound", "Cannot find the commit in the current branch")
}

/// 把当前 HEAD（`amend!` 提交）压入 `target`。失败时 HEAD 回到 `before`。
/// 不碰索引；须在不可取消的上下文中调用。
pub async fn into_target(eng: &Arc<Engine>, root: &Path, target: &str, before: Option<&str>, opts: &CommitOptions) -> Result<()> {
    let amend = crate::base::head(eng, root).await?.ok_or_else(missing)?;
    let r = replay(eng, root, target, &amend, opts).await;
    let (new, undo) = match &r {
        Ok(h) => (h.as_str(), false),
        Err(_) => (before.unwrap_or_default(), true),
    };
    let update = |reason: String| GitCmd::new(eng, root, "update-ref").args(["-m".to_string(), reason, "HEAD".into(), new.to_string(), amend.clone()]).run_ok();
    update(if undo { "reset: undo amend".into() } else { format!("commit (amend): {target}") }).await?;
    r.map(|_| ()).map_err(|e| if e.message.contains("failed to sign") { RpcError { code: "gpgFailed".into(), ..e } } else { e })
}

/// 只用来给三方合并指定基准的临时提交，不会进入历史。
async fn scratch_commit(eng: &Arc<Engine>, root: &Path, tree: &str, parent: Option<&str>) -> Result<String> {
    let who = "GitLoom <gitloom@localhost> 0 +0000";
    let parent = parent.map(|p| format!("parent {p}\n")).unwrap_or_default();
    let data = format!("tree {tree}\n{parent}author {who}\ncommitter {who}\n\nmerge\n");
    let o = GitCmd::new(eng, root, "hash-object").args(["-t", "commit", "-w", "--stdin"]).stdin(data).silent().run_ok().await?;
    Ok(o.text().trim().to_string())
}

/// 三方合并三棵树。借助临时提交指定合并基准，因为 `merge-tree --merge-base` 需要更新的 git。
async fn merge(eng: &Arc<Engine>, root: &Path, base: &str, ours: &str, theirs: &str) -> Result<String> {
    if ours == base {
        return Ok(theirs.into());
    }
    if theirs == base || ours == theirs {
        return Ok(ours.into());
    }
    let b = scratch_commit(eng, root, base, None).await?;
    let o = scratch_commit(eng, root, ours, Some(&b)).await?;
    let t = scratch_commit(eng, root, theirs, Some(&b)).await?;
    let r = GitCmd::new(eng, root, "merge-tree").args(["--write-tree", "--name-only", "--no-messages", "-z", o.as_str(), t.as_str()]).silent().run().await?;
    let mut toks = crate::base::split_z(&r.stdout).into_iter();
    match r.code {
        0 => toks.next().map(|s| s.trim().to_string()).ok_or_else(|| RpcError::internal("merge-tree returned no tree")),
        1 => Err(RpcError::new("amendConflict", "Cannot amend commit due to conflicts").with(serde_json::json!({ "files": toks.skip(1).collect::<Vec<_>>() }))),
        _ if r.stderr.contains("usage:") || r.stderr.contains("unknown option") => Err(RpcError::new("gitTooOld", "Amending a specific commit requires Git 2.38 or newer")),
        _ => Err(r.to_error("merge-tree")),
    }
}

async fn replay(eng: &Arc<Engine>, root: &Path, target: &str, amend: &str, opts: &CommitOptions) -> Result<String> {
    let target = crate::base::rev_parse(eng, root, target).await?.ok_or_else(missing)?;
    if !GitCmd::new(eng, root, "merge-base").args(["--is-ancestor", target.as_str(), amend]).silent().run().await?.ok() {
        return Err(missing());
    }
    let list = GitCmd::new(eng, root, "rev-list").args(["--reverse", "--topo-order", amend, &format!("^{target}")]).silent().run_ok().await?.lines();
    let mut objects = Objects::new(eng, root, amend).await?;
    match &opts.gpg_sign {
        Value::String(k) if k.is_empty() => objects = objects.sign_with(Some("--gpg-sign".into())),
        Value::String(k) => objects = objects.sign_with(Some(format!("--gpg-sign={k}"))),
        Value::Bool(false) => objects = objects.sign_with(None),
        _ => {}
    }
    let mut commits = objects.load(&[amend.to_string(), target.clone()]).await?;
    let mut a = commits.remove(amend).ok_or_else(missing)?;
    let mut t = commits.remove(&target).unwrap_or_else(|| a.clone());
    if opts.author.is_some() || a.encoding != t.encoding {
        // 新提交的作者与消息来自不同提交，编码须一致。
        (a, t) = (a.into_utf8(), t.into_utf8());
    }
    let parent = a.parents.first().cloned().ok_or_else(missing)?;

    // 新消息取自 git 清理过的 amend! 提交，去掉首行与其后的空行。
    let message = a.message.windows(2).position(|w| w == b"\n\n").map(|i| a.message[i + 2..].to_vec()).unwrap_or_default();
    let author = match &opts.author {
        // 只换人，保留原作者日期。
        Some(who) => {
            let old = String::from_utf8_lossy(&t.author).into_owned();
            let date = old.rsplit_once('>').map(|x| x.1.trim()).unwrap_or_default();
            format!("{} {date}", who.trim()).into_bytes()
        }
        None => t.author.clone(),
    };
    let base = tree(&objects, &parent).await?;
    let mut tip_tree = merge(eng, root, &base, &t.tree, &a.tree).await?;
    let mut tip = objects.write(Commit { hash: String::new(), tree: tip_tree.clone(), parents: t.parents, author, encoding: a.encoding.clone(), message }).await?;
    for h in list.iter().filter(|h| h.as_str() != amend) {
        let c = objects.load(std::slice::from_ref(h)).await?.remove(h).ok_or_else(missing)?;
        let [p] = c.parents.as_slice() else {
            return Err(RpcError::new("amendTargetNotFound", "There is a merge commit between the target and HEAD"));
        };
        let base = tree(&objects, p).await?;
        tip_tree = merge(eng, root, &base, &tip_tree, &c.tree).await?;
        tip = objects.write(Commit { tree: tip_tree.clone(), parents: vec![tip.hash], ..c }).await?;
    }
    if tip_tree != a.tree {
        return Err(RpcError::new("amendConflict", "Cannot amend commit due to conflicts"));
    }
    objects.flush().await?;
    Ok(tip.hash)
}

async fn tree(objects: &Objects<'_>, commit: &str) -> Result<String> {
    let commit = commit.to_string();
    Ok(objects.load(std::slice::from_ref(&commit)).await?.remove(&commit).ok_or_else(missing)?.tree)
}
