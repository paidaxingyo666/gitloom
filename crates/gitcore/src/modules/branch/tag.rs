//! 标签的创建、删除与推送。
use super::multi::*;
use super::validate_ref_name;
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::sync::{net, push as push_mod};
use crate::types::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize)]
pub struct CreateArgs {
    root: PathBuf,
    name: String,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    force: bool,
}

pub async fn create(eng: &Arc<Engine>, a: CreateArgs) -> Result<()> {
    if !validate_ref_name(eng, &a.root, "refs/tags", &a.name).await? {
        return Err(RpcError::invalid(format!("Invalid tag name: {:?}", a.name)));
    }
    if let Some(t) = a.target.as_deref().filter(|t| !t.is_empty()) {
        base::check_ref(t)?;
    }
    let msg = a.message.filter(|m| !m.trim().is_empty());
    let _g = eng.write_lock(&a.root).await?;
    let mut c = GitCmd::new(eng, &a.root, "tag").arg_if(a.force, "-f");
    if let Some(m) = msg {
        // 默认清理会删掉以 # 开头的行。
        c = c.args(["-a", "--cleanup=whitespace", "-F", "-"]).stdin(m.replace("\r\n", "\n"));
    }
    c = c.arg(&a.name);
    if let Some(t) = a.target.filter(|t| !t.is_empty()) {
        c = c.arg(t);
    }
    let o = c.run().await?;
    eng.notify_repo_changed(&a.root, &[RepoChangeKind::Refs], None);
    if o.ok() {
        return Ok(());
    }
    let mut e = o.to_error("tag");
    if o.all_text().contains("already exists") {
        e.code = "alreadyExists".into();
    }
    Err(e)
}

#[derive(Deserialize)]
pub struct DeleteArgs {
    roots: Vec<PathBuf>,
    name: String,
}
#[derive(Serialize)]
pub struct DeletedTag {
    root: PathBuf,
    /// 标签对象的哈希（附注标签不解引用），据此重建能保留消息与签名。
    hash: String,
}
#[derive(Serialize, Default)]
pub struct DeleteResult {
    deleted: Vec<DeletedTag>,
    errors: Vec<RootError>,
}

pub async fn delete(eng: &Arc<Engine>, a: DeleteArgs) -> Result<DeleteResult> {
    base::check_ref(&a.name)?;
    let roots = sort_roots(&a.roots);
    let _g = lock_all(eng, &roots).await?;
    let mut r = DeleteResult::default();
    let mut found = false;
    for root in &roots {
        let Some(hash) = ref_hash(eng, root, &format!("refs/tags/{}", a.name)).await? else { continue };
        found = true;
        let o = GitCmd::new(eng, root, "tag").args(["-d", "--", &a.name]).run().await?;
        eng.notify_repo_changed(root, &[RepoChangeKind::Refs], None);
        if o.ok() {
            r.deleted.push(DeletedTag { root: root.clone(), hash });
        } else {
            r.errors.push(from_output(root, "tag", &o));
            break;
        }
    }
    if !found {
        r.errors = roots.iter().map(|x| RootError::new(x, format!("Tag '{}' not found", a.name)).reason("notFound")).collect();
    }
    Ok(r)
}

#[derive(Deserialize)]
pub struct PushArgs {
    root: PathBuf,
    remote: String,
    name: String,
    #[serde(default)]
    delete: bool,
    /// 删除时远程标签应有的对象哈希，不符则拒绝，避免删掉别人重新打的标签。
    expected: Option<String>,
}

pub async fn push(eng: &Arc<Engine>, a: PushArgs) -> Result<()> {
    check_remote(eng, &a.root, &a.remote).await?;
    if !validate_ref_name(eng, &a.root, "refs/tags", &a.name).await? {
        return Err(RpcError::invalid(format!("Invalid tag name: {:?}", a.name)));
    }
    let full = format!("refs/tags/{}", a.name);
    let mut lease = None;
    if a.delete {
        let o = net::run(eng, &a.root, &a.remote, false, || GitCmd::new(eng, &a.root, "ls-remote").args(["--tags", &a.remote, &full])).await?;
        if !o.ok() {
            return Err(net::error(&o, "ls-remote"));
        }
        let found = o.lines().iter().find_map(|l| l.split_once('\t').filter(|(_, r)| *r == full).map(|(h, _)| h.to_string()));
        let Some(found) = found else {
            return Err(RpcError::new("tagNotOnRemote", format!("Tag '{}' does not exist on {}", a.name, a.remote)));
        };
        lease = Some(format!("--force-with-lease={full}:{}", a.expected.unwrap_or(found)));
    }
    let spec = if a.delete { format!(":{full}") } else { format!("{full}:{full}") };
    let o = net::run(eng, &a.root, &a.remote, false, || {
        let c = GitCmd::new(eng, &a.root, "push").args(["--progress", "--porcelain"]);
        let c = if let Some(l) = &lease { c.arg(l) } else { c };
        c.args([&a.remote, &spec])
    })
    .await?;
    if o.ok() {
        return Ok(());
    }
    if let Some(r) = push_mod::parse_porcelain(&o.text()).into_iter().find(|r| r.flag == '!') {
        let reason = r.reason.unwrap_or(r.summary);
        return Err(RpcError::new("rejected", reason.clone()).with(json!({"reason": reason, "stderr": o.stderr})));
    }
    Err(net::error(&o, "push"))
}
