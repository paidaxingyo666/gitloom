//! 分支与标签收藏，按“类型 + 仓库 + 名称”存于项目数据目录。
//! 默认收藏可被取消，因此另存一张排除表。
use crate::engine::{Engine, Project};
use crate::error::{Result, RpcError};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Local,
    Remote,
    Tag,
}

type Table = BTreeMap<Kind, BTreeSet<String>>;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RootFavorites {
    favorites: Table,
    excluded_from_default: Table,
}

impl RootFavorites {
    pub fn is_favorite(&self, kind: Kind, name: &str) -> bool {
        let has = |t: &Table| t.get(&kind).map(|s| s.contains(name)).unwrap_or(false);
        has(&self.favorites) || (is_default(kind, name) && !has(&self.excluded_from_default))
    }
    fn set(&mut self, kind: Kind, name: &str, on: bool) {
        self.favorites.entry(kind).or_default().remove(name);
        self.excluded_from_default.entry(kind).or_default().remove(name);
        match (on, is_default(kind, name)) {
            (true, false) => self.favorites.entry(kind).or_default().insert(name.into()),
            (false, true) => self.excluded_from_default.entry(kind).or_default().insert(name.into()),
            _ => false,
        };
    }
}

fn is_default(kind: Kind, name: &str) -> bool {
    match kind {
        Kind::Local => matches!(name, "main" | "master"),
        Kind::Remote => matches!(name, "origin/main" | "origin/master"),
        Kind::Tag => false,
    }
}

type All = BTreeMap<String, RootFavorites>;

/// 首次读取后常驻内存。
#[derive(Default)]
struct Store(Mutex<Option<All>>);

fn with<R>(p: &Project, f: impl FnOnce(&mut All) -> Result<R>) -> Result<R> {
    let store = p.state.get::<Store>();
    let mut g = store.0.lock();
    f(match &mut *g {
        Some(all) => all,
        none => none.insert(crate::util::read_json(&p.data_dir.join("favorites.json"))?.unwrap_or_default()),
    })
}

/// 读取失败时按默认收藏显示；修改收藏会报错，不会覆盖原有数据。
pub fn of(p: &Project, root: &Path) -> RootFavorites {
    with(p, |all| Ok(all.get(&*root.to_string_lossy()).cloned().unwrap_or_default())).unwrap_or_default()
}

/// 同一仓库可能在多个项目中打开；固定取 id 最小者，结果才稳定。
pub fn owner(eng: &Engine, root: &Path) -> Option<Arc<Project>> {
    eng.projects_of_root(root).into_iter().min_by(|a, b| a.id.cmp(&b.id))
}

pub fn set(eng: &Engine, root: &Path, kind: Kind, name: &str, on: bool) -> Result<()> {
    if name.is_empty() {
        return Err(RpcError::invalid("Empty reference name"));
    }
    let projects = eng.projects_of_root(root);
    if projects.is_empty() {
        return Err(RpcError::not_found(format!("Repository is not open: {}", root.display())));
    }
    for p in projects {
        with(&p, |all| {
            let mut next = all.clone();
            next.entry(root.to_string_lossy().into_owned()).or_default().set(kind, name, on);
            crate::util::write_atomic(&p.data_dir.join("favorites.json"), &serde_json::to_vec_pretty(&next)?)?;
            *all = next;
            Ok(())
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_can_be_excluded() {
        let mut f = RootFavorites::default();
        assert!(f.is_favorite(Kind::Local, "main") && f.is_favorite(Kind::Remote, "origin/master"));
        assert!(!f.is_favorite(Kind::Tag, "main") && !f.is_favorite(Kind::Remote, "up/main"));
        f.set(Kind::Local, "main", false);
        f.set(Kind::Local, "dev", true);
        assert!(!f.is_favorite(Kind::Local, "main") && f.is_favorite(Kind::Local, "dev"));
        f.set(Kind::Local, "main", true);
        assert!(f.is_favorite(Kind::Local, "main"));
        let back: RootFavorites = serde_json::from_slice(&serde_json::to_vec(&f).unwrap()).unwrap();
        assert_eq!(back, f);
    }
}
