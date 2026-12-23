//! 路径过滤器的补全。
use super::refs::natural_cmp;
use crate::base;
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::git::GitCmd;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// 已跟踪路径，(路径, 是否目录)。
type Paths = Arc<Vec<(String, bool)>>;
type Stamp = Option<(SystemTime, u64)>;

/// 以索引文件的时间与长度判断缓存是否有效，避免每敲一个字符都运行 git。
#[derive(Default)]
pub struct PathCache(Mutex<HashMap<PathBuf, (Stamp, Paths)>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathItem {
    root: PathBuf,
    path: String,
    is_directory: bool,
}

impl PathCache {
    async fn get(&self, eng: &Arc<Engine>, root: &Path) -> Result<Paths> {
        let stamp = std::fs::metadata(base::git_dir(root)?.join("index")).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
        if let Some((s, p)) = self.0.lock().get(root) {
            if *s == stamp && s.is_some() {
                return Ok(p.clone());
            }
        }
        let out = GitCmd::new(eng, root, "ls-files").args(["-z"]).silent().run_ok().await?;
        let mut dirs = BTreeSet::new();
        // 冲突文件在索引里有多个阶段，列表已排序，去重即可。
        let mut files = base::split_z(&out.stdout);
        files.dedup();
        for f in &files {
            let mut end = f.len();
            while let Some(i) = f[..end].rfind('/') {
                if !dirs.insert(f[..i].to_string()) {
                    break;
                }
                end = i;
            }
        }
        let all: Paths = Arc::new(dirs.into_iter().map(|d| (d, true)).chain(files.into_iter().map(|f| (f, false))).collect());
        self.0.lock().insert(root.to_path_buf(), (stamp, all.clone()));
        Ok(all)
    }
}

/// 匹配等级，越小越靠前：路径前缀、名称前缀、任意位置；None 为不匹配。
fn rank(path: &str, q: &str) -> Option<u8> {
    let low = path.to_lowercase();
    if low.starts_with(q) {
        Some(0)
    } else if low.rsplit('/').next().is_some_and(|n| n.starts_with(q)) {
        Some(1)
    } else {
        low.contains(q).then_some(2)
    }
}

pub async fn complete(eng: &Arc<Engine>, project: &Arc<Project>, cache: &PathCache, query: &str, limit: usize) -> Result<Vec<PathItem>> {
    let query = query.trim().replace('\\', "/").to_lowercase();
    let mut found: Vec<(u8, usize, Paths, usize)> = vec![];
    let roots = project.roots.read().clone();
    for (r, root) in roots.iter().enumerate() {
        let abs = root.to_string_lossy().replace('\\', "/").to_lowercase();
        // 允许输入绝对路径，或在多仓库项目里以仓库目录名开头。
        let name = abs.rsplit('/').next().unwrap_or_default().to_string();
        let by_name = query.strip_prefix(&name).and_then(|q| q.strip_prefix('/')).filter(|_| roots.len() > 1);
        let q = match query.strip_prefix(&abs) {
            Some(q) if q.is_empty() || q.starts_with('/') => q.trim_start_matches('/'),
            _ => by_name.unwrap_or(&query),
        };
        let q = q.strip_prefix("./").unwrap_or(q);
        let paths = cache.get(eng, root).await?;
        for (i, (p, _)) in paths.iter().enumerate() {
            // 空输入只列顶层。
            if q.is_empty() && p.contains('/') {
                continue;
            }
            if let Some(k) = rank(p, q) {
                found.push((k, r, paths.clone(), i));
            }
        }
    }
    found.sort_by(|a, b| {
        let ((pa, da), (pb, db)) = (&a.2[a.3], &b.2[b.3]);
        a.0.cmp(&b.0)
            .then_with(|| pa.matches('/').count().cmp(&pb.matches('/').count()))
            .then_with(|| db.cmp(da))
            .then_with(|| natural_cmp(pa, pb))
            .then(a.1.cmp(&b.1))
    });
    found.truncate(limit);
    Ok(found.into_iter().map(|(_, r, p, i)| PathItem { root: roots[r].clone(), path: p[i].0.clone(), is_directory: p[i].1 }).collect())
}
