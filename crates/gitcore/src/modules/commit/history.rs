//! 提交消息与作者历史，按项目保存。
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::types::Person;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const MAX_AUTHORS: usize = 16;

/// 两个列表都是最新的在前。
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
struct History {
    messages: Vec<String>,
    authors: Vec<Person>,
}

#[derive(Default)]
struct State(Mutex<Option<History>>);

fn with<T>(p: &Arc<Project>, f: impl FnOnce(&mut History) -> (T, bool)) -> Result<T> {
    let st = p.state.get::<State>();
    let mut g = st.0.lock();
    let path = p.data_dir.join("commit-history.json");
    let h = match &mut *g {
        Some(h) => h,
        none => none.insert(crate::util::read_json(&path)?.unwrap_or_default()),
    };
    let (v, changed) = f(h);
    if changed {
        crate::util::write_atomic(&path, &serde_json::to_vec_pretty(h)?)?;
    }
    Ok(v)
}

fn push<T: PartialEq>(v: &mut Vec<T>, x: T, max: usize) {
    v.retain(|y| *y != x);
    v.insert(0, x);
    v.truncate(max);
}

pub fn messages(p: &Arc<Project>) -> Result<Vec<String>> {
    with(p, |h| (h.messages.clone(), false))
}

pub fn authors(p: &Arc<Project>) -> Vec<Person> {
    with(p, |h| (h.authors.clone(), false)).unwrap_or_default()
}

pub fn add_message(eng: &Engine, p: &Arc<Project>, m: &str) -> Result<()> {
    if m.trim().is_empty() {
        return Ok(());
    }
    let max = eng.settings.get().commit.recent_messages_limit.max(1) as usize;
    with(p, |h| (push(&mut h.messages, m.to_string(), max), true))
}

pub fn add_author(p: &Arc<Project>, a: Person) -> Result<()> {
    with(p, |h| (push(&mut h.authors, a, MAX_AUTHORS), true))
}
