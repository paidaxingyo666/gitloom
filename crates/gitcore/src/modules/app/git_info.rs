//! git 可执行文件的版本检测。
use crate::engine::Engine;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::process::Command;

/// 最低版本，见契约 GitInfo.tooOld。
const MIN: (u32, u32) = (2, 19);
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub path: String,
    pub version: String,
    pub ok: bool,
    pub too_old: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type Key = (PathBuf, Option<SystemTime>);
#[derive(Default)]
struct Cache(Mutex<Option<(Key, GitInfo)>>);

/// 当前使用的 git。成功结果按路径与修改时间缓存；失败不缓存，用户装好 git 后即可恢复。
pub async fn current(eng: &Arc<Engine>) -> GitInfo {
    let exe = eng.git_executable();
    let modified = std::fs::metadata(&exe).and_then(|m| m.modified()).ok();
    let key = (exe.clone(), modified);
    let cache = eng.state.get::<Cache>();
    if let Some((k, v)) = &*cache.0.lock() {
        if *k == key {
            return v.clone();
        }
    }
    let info = probe(&exe).await;
    if info.ok {
        *cache.0.lock() = Some((key, info.clone()));
    }
    info
}

/// 探测指定程序。它不一定是引擎当前使用的 git，因此不能走 GitCmd。
pub async fn probe(exe: &Path) -> GitInfo {
    let exe = crate::platform::resolve_git(exe);
    let mut c = Command::new(&exe);
    c.arg("version").env("LC_ALL", "en_US.UTF-8").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    crate::platform::hide_console(&mut c);
    let path = exe.to_string_lossy().into_owned();
    let fail = |error: String| GitInfo { path: path.clone(), error: Some(error), ..Default::default() };
    let out = match tokio::time::timeout(TIMEOUT, c.output()).await {
        Err(_) => return fail("Timed out".into()),
        Ok(Err(e)) => return fail(e.to_string()),
        Ok(Ok(o)) => o,
    };
    let text = String::from_utf8_lossy(&out.stdout);
    match parse_version(&text) {
        Some((version, major_minor)) if out.status.success() => {
            let too_old = major_minor < MIN;
            GitInfo { path, version, ok: !too_old, too_old, error: None }
        }
        _ => {
            let err = String::from_utf8_lossy(&out.stderr);
            let msg = if err.trim().is_empty() { text } else { err };
            fail(msg.trim().chars().take(2000).collect())
        }
    }
}

fn parse_version(text: &str) -> Option<(String, (u32, u32))> {
    static V: Lazy<Regex> = Lazy::new(|| Regex::new(r"git version ((\d+)\.(\d+)(?:\.\d+)*)").unwrap());
    let c = V.captures(text)?;
    Some((c[1].to_string(), (c[2].parse().ok()?, c[3].parse().ok()?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("git version 2.47.1.windows.2\n"), Some(("2.47.1".into(), (2, 47))));
        assert_eq!(parse_version("git version 2.54.0 (Apple Git-157)"), Some(("2.54.0".into(), (2, 54))));
        assert_eq!(parse_version("bash 5.2"), None);
        assert!((2, 18) < MIN && (3, 0) > MIN);
    }
}
