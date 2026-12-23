//! 轮询退化方案：定期拍快照并与上次比较，只报告确实变化的类别。
use super::watch::Ctx;
use crate::base::split_z;
use crate::engine::Engine;
use crate::git::GitCmd;
use crate::modules::repo::ALL_KINDS;
use crate::types::RepoChangeKind;
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// 与 [`ALL_KINDS`] 对应的各类别指纹；读取失败的类别为 None，不参与比较。
type Snapshot = [Option<String>; 7];

pub(super) async fn run(eng: Weak<Engine>, ctx: Arc<Ctx>, every: Duration, stop: CancellationToken) {
    let mut last: Option<Snapshot> = None;
    loop {
        {
            let Some(eng) = eng.upgrade() else { return };
            if !eng.is_write_locked(&ctx.root) {
                let now = snapshot(&eng, &ctx).await;
                if let Some(prev) = &last {
                    let kinds: Vec<RepoChangeKind> =
                        ALL_KINDS.into_iter().enumerate().filter(|(i, _)| now[*i].is_some() && now[*i] != prev[*i]).map(|(_, k)| k).collect();
                    if !kinds.is_empty() {
                        eng.notify_repo_changed(&ctx.root, &kinds, None);
                    }
                }
                last = Some(now);
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(every) => {}
            _ = stop.cancelled() => return,
        }
    }
}

fn stamp(p: &Path) -> String {
    std::fs::symlink_metadata(p).map(|m| format!("{:?}/{}", m.modified().ok(), m.len())).unwrap_or_default()
}

/// [`git_stamp`] 各项对应的类别。
pub(super) const STAMP_KINDS: [RepoChangeKind; 6] = [RepoChangeKind::Index, RepoChangeKind::Head, RepoChangeKind::Refs, RepoChangeKind::State, RepoChangeKind::Config, RepoChangeKind::Stash];
pub(super) type GitStamp = [String; 6];

/// git 目录各部分的指纹，只读文件信息、不启动 git，可以频繁调用。
pub(super) fn git_stamp(ctx: &Ctx) -> GitStamp {
    fn tree(dir: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            // Windows 上这些信息随目录列表一起返回，不必逐个访问文件。
            let Ok(m) = e.metadata() else { continue };
            let path = e.path();
            if m.is_dir() {
                tree(&path, out);
            } else if !path.ends_with("refs/stash") && path.extension().is_none_or(|x| x != "lock") {
                out.push(format!("{}={:?}/{}|", path.display(), m.modified().ok(), m.len()));
            }
        }
    }
    let mut refs = vec![];
    for d in ["refs", "reftable"] {
        tree(&ctx.common.join(d), &mut refs);
        if ctx.git != ctx.common {
            tree(&ctx.git.join(d), &mut refs);
        }
    }
    // 目录列表的次序不固定。
    refs.sort();
    refs.push(stamp(&ctx.common.join("packed-refs")));
    let head = std::fs::read_to_string(ctx.git.join("HEAD")).unwrap_or_default();
    let tip = head.trim().strip_prefix("ref: ").map(|r| stamp(&ctx.common.join(r))).unwrap_or_default();
    [
        stamp(&ctx.git.join("index")),
        head + &tip,
        refs.concat(),
        STATE.iter().map(|n| stamp(&ctx.git.join(n)) + "|").collect(),
        stamp(&ctx.common.join("config")) + &stamp(&ctx.git.join("config.worktree")),
        stamp(&ctx.common.join("logs/refs/stash")),
    ]
}

const STATE: [&str; 7] = ["rebase-merge/msgnum", "rebase-merge/done", "rebase-apply/next", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

async fn snapshot(eng: &Arc<Engine>, ctx: &Ctx) -> Snapshot {
    let status = GitCmd::new(eng, &ctx.root, "status").args(["--porcelain", "-z", "--no-renames", "--untracked-files=all"]).silent().run().await;
    let refs = GitCmd::new(eng, &ctx.root, "for-each-ref").arg("--format=%(objectname) %(refname)").silent().run().await;
    let git = |n: &str| ctx.git.join(n);
    let worktree = status.ok().filter(|o| o.ok()).map(|o| {
        // 同一文件再次修改时状态文本不变，需连同时间与大小一起比较。
        split_z(&o.stdout).into_iter().map(|e| format!("{e}\0{}\0", e.get(3..).map(|p| stamp(&ctx.root.join(p))).unwrap_or_default())).collect::<String>()
    });
    let refs = refs.ok().filter(|o| o.ok()).map(|o| o.text());
    let head_text = std::fs::read_to_string(git("HEAD")).ok();
    let head = head_text.map(|h| {
        let cur = h.trim().strip_prefix("ref: ").map(|r| format!(" {r}"));
        let tip = cur.and_then(|c| refs.as_ref()?.lines().find(|l| l.ends_with(&c)).map(str::to_string));
        format!("{h}{}", tip.unwrap_or_default())
    });
    [
        worktree,
        Some(stamp(&git("index"))),
        head,
        refs,
        Some(STATE.iter().map(|n| stamp(&git(n)) + "|").collect()),
        Some(stamp(&ctx.common.join("config")) + &stamp(&git("config.worktree"))),
        Some(stamp(&ctx.common.join("logs/refs/stash"))),
    ]
}
