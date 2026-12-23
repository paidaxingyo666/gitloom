//! 克隆仓库。取消后清理半成品目录。
use super::roots::real_path;
use crate::base::check_ref;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::sync::net::authenticated;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneArgs {
    url: String,
    parent_dir: PathBuf,
    directory_name: String,
    depth: Option<u32>,
    #[serde(default)]
    recurse_submodules: bool,
}

#[derive(Serialize)]
pub struct Cloned {
    path: PathBuf,
}

fn check_name(name: &str) -> Result<()> {
    let bad = name.trim().is_empty()
        || matches!(name, "." | "..")
        || name.starts_with('-')
        || name.contains(['/', '\\', '\0', '\n', '\r'])
        || (cfg!(windows) && (name.contains(['<', '>', ':', '"', '|', '?', '*']) || name.ends_with(['.', ' '])));
    if bad { Err(RpcError::invalid(format!("Invalid directory name: {name:?}"))) } else { Ok(()) }
}

pub async fn clone(eng: &Arc<Engine>, a: CloneArgs) -> Result<Cloned> {
    let url = a.url.trim();
    check_ref(url)?;
    check_name(&a.directory_name)?;
    if !a.parent_dir.is_absolute() {
        return Err(RpcError::invalid("Parent directory must be absolute"));
    }
    std::fs::create_dir_all(&a.parent_dir).map_err(|e| RpcError::new("cannotCreateDirectory", e.to_string()).with(json!({"path": a.parent_dir})))?;
    let parent = real_path(&a.parent_dir);
    let target = parent.join(&a.directory_name);
    let existed = target.symlink_metadata().is_ok();
    if existed && std::fs::read_dir(&target).map(|mut d| d.next().is_some()).unwrap_or(true) {
        return Err(RpcError::new("directoryNotEmpty", format!("Destination is not an empty directory: {}", target.display())).with(json!({"path": target})));
    }
    let r = authenticated(eng, &parent, false, || {
        let c = GitCmd::new(eng, &parent, "clone")
            .arg("--progress")
            .arg_if(a.recurse_submodules, "--recurse-submodules")
            .args(a.depth.map(|d| format!("--depth={}", d.max(1))))
            .args(["--", url, &a.directory_name]);
        if cfg!(windows) { c.config("core.longpaths=true") } else { c }
    });
    match r.await {
        Err(e) if e.is_canceled() => {
            // git 收到 SIGINT 会自行清理，但 Windows 上只能强杀；目标在开始前已确认为空，可以放心删除。
            tokio::task::spawn_blocking(move || clean(&target, existed)).await.ok();
            Err(e)
        }
        Err(e) => Err(e),
        Ok(o) if o.ok() => Ok(Cloned { path: real_path(&target) }),
        Ok(mut o) => {
            // 失败时不删除：检出或子模块失败时主仓库往往已完整下载，可以继续使用。
            o.stderr = crate::util::mask_url_password(&useful_lines(&o.stderr));
            Err(o.to_error("clone"))
        }
    }
}

/// 去掉进度性质的行，只留失败原因（与 IDEA 的 “Clone failed” 通知一致）。
fn useful_lines(stderr: &str) -> String {
    let noise = |l: &str| {
        let l = l.to_lowercase();
        ["cloning into", "remote:", "submodule"].iter().any(|p| l.starts_with(p))
    };
    let kept: Vec<&str> = stderr.lines().filter(|l| !noise(l)).collect();
    if kept.is_empty() { stderr.to_string() } else { kept.join("\n") }
}

fn clean(target: &Path, keep_dir: bool) {
    // Windows 上刚被结束的进程可能还短暂占用文件。
    for _ in 0..10 {
        let done = if keep_dir {
            let list = std::fs::read_dir(target).map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
            list.iter().all(|p| if p.is_dir() && !p.is_symlink() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) }.is_ok())
        } else {
            std::fs::remove_dir_all(target).is_ok() || target.symlink_metadata().is_err()
        };
        if done {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_messages() {
        for bad in ["", " ", "..", "a/b", "a\\b", "-x"] {
            assert!(check_name(bad).is_err(), "{bad:?}");
        }
        assert!(check_name("my 仓库.x").is_ok());
        let e = "Cloning into 'x'...\nremote: Not Found\nfatal: repository 'https://h/x/' not found\n";
        assert_eq!(useful_lines(e), "fatal: repository 'https://h/x/' not found");
        assert_eq!(useful_lines("remote: only this\n"), "remote: only this\n");
    }

    #[test]
    fn clean_respects_existing_directory() {
        let d = tempfile::tempdir().unwrap();
        let t = d.path().join("t");
        std::fs::create_dir_all(t.join("a/b")).unwrap();
        std::fs::write(t.join("f"), "x").unwrap();
        clean(&t, true);
        assert_eq!(std::fs::read_dir(&t).unwrap().count(), 0);
        clean(&t, false);
        assert!(!t.exists());
    }
}
