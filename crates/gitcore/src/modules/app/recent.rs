//! 最近打开的项目。
use crate::base;
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::modules::project::roots::real_path;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const LIMIT: usize = 50;
/// 断开的网络盘上取文件信息可能阻塞很久，不能拖住欢迎页。
const STAT_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    path: PathBuf,
    name: String,
    last_opened: i64,
    #[serde(default)]
    roots: Vec<PathBuf>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    path: PathBuf,
    name: String,
    last_opened: i64,
    exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
}

#[derive(Default)]
struct Lock(Mutex<()>);

fn file(eng: &Engine) -> PathBuf {
    eng.data_dir.join("recent.json")
}

fn read(eng: &Engine) -> Result<Vec<Item>> {
    Ok(crate::util::read_json(&file(eng))?.unwrap_or_default())
}

fn update(eng: &Engine, f: impl FnOnce(&mut Vec<Item>)) -> Result<()> {
    let lock = eng.state.get::<Lock>();
    let _g = lock.0.lock();
    let mut v = read(eng)?;
    f(&mut v);
    v.truncate(LIMIT);
    crate::util::write_atomic(&file(eng), &serde_json::to_vec_pretty(&v)?)
}

pub fn remember(eng: &Engine, p: &Project) -> Result<()> {
    let item = Item { path: p.path.clone(), name: p.name.clone(), last_opened: crate::util::now_ms(), roots: p.roots.read().clone() };
    update(eng, |v| {
        v.retain(|i| i.path != item.path);
        v.insert(0, item);
    })
}

pub fn remove(eng: &Engine, path: &Path) -> Result<()> {
    let real = real_path(path);
    update(eng, |v| v.retain(|i| i.path != path && i.path != real))
}

/// 只读 HEAD 文件，不启动 git；reftable 仓库的 HEAD 是占位内容，此时不显示分支。
fn branch(item: &Item) -> Option<String> {
    let root = match item.roots.as_slice() {
        [one] => one,
        [] => &item.path,
        _ => return None,
    };
    let head = std::fs::read_to_string(base::git_dir(root).ok()?.join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").filter(|b| *b != ".invalid").map(str::to_string)
}

pub async fn list(eng: &Arc<Engine>) -> Result<Vec<RecentProject>> {
    let checks: Vec<_> = read(eng)?
        .into_iter()
        .map(|i| {
            let probe = i.clone();
            (i, tokio::task::spawn_blocking(move || if probe.path.is_dir() { (true, branch(&probe)) } else { (false, None) }))
        })
        .collect();
    let deadline = tokio::time::Instant::now() + STAT_TIMEOUT;
    let mut out = vec![];
    for (i, h) in checks {
        let (exists, branch) = tokio::time::timeout_at(deadline, h).await.ok().and_then(|r| r.ok()).unwrap_or((false, None));
        out.push(RecentProject { path: i.path, name: i.name, last_opened: i.last_opened, exists, branch });
    }
    Ok(out)
}
