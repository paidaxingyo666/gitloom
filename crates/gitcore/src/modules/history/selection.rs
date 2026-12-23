//! 选区历史：把行范围逐版本向旧映射，移植自 IDEA 的 Block 与 VcsSelectionHistoryDialog。
use super::file_log::{self, FileRevision};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::modules::diff::line_hunks;
use crate::selection::split_lines;
use crate::types::{FileStatus, LineRange};
use crate::util;
use serde::Serialize;
use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// 每批读取的版本数：选区一旦消失就不再读更旧的内容，所以第一批较小。
const FIRST_BATCH: usize = 8;
const BATCH: usize = 48;

#[derive(Debug, Serialize)]
pub(super) struct SelectionRevision {
    #[serde(flatten)]
    revision: FileRevision,
    lines: LineRange,
    /// 选区内容与更旧的一个版本不同（“仅显示变化”时保留的行）。
    changed: bool,
}

/// DiffUtil.updateRangeOnModification
fn update_range(s: isize, e: isize, cs: isize, ce: isize, shift: isize, greedy: bool) -> (isize, isize) {
    let new_ce = ce + shift;
    if e <= cs {
        (s, e)
    } else if s >= ce {
        (s + shift, e + shift)
    } else if s <= cs && e >= ce {
        (s, e + shift)
    } else if s >= cs && e <= ce {
        if greedy { (cs, new_ce) } else { (new_ce, new_ce) }
    } else if s < cs {
        if greedy { (s, new_ce) } else { (s, cs) }
    } else if greedy {
        (cs, e + shift)
    } else {
        (new_ce, e + shift)
    }
}

fn strip_whitespace(t: &str) -> String {
    t.split('\n').map(|l| l.chars().filter(|c| !c.is_whitespace()).collect::<String>()).collect::<Vec<_>>().join("\n")
}

type Hunks = Vec<(LineRange, LineRange)>;

/// 两个相邻版本之间的改动块。IDEA 在这里忽略空白比较。
fn hunks(old: &str, new: &str) -> Hunks {
    if old == new || old.is_empty() {
        return vec![];
    }
    line_hunks(&strip_whitespace(old), &strip_whitespace(new))
}

/// 把 `range`（新版本中的行）映射到更旧的 `old`。
fn previous_range(old: &str, hunks: &Hunks, range: LineRange) -> LineRange {
    let greedy = range.0 != range.1;
    let (mut s, mut e, mut shift) = (range.0 as isize, range.1 as isize, 0isize);
    for (o, n) in hunks {
        let d = (o.1 - o.0) as isize - (n.1 - n.0) as isize;
        (s, e) = update_range(s, e, n.0 as isize + shift, n.1 as isize + shift, d, greedy);
        shift += d;
    }
    let len = split_lines(old).len() as isize;
    let s = s.clamp(0, len);
    (s as usize, e.clamp(s, len) as usize)
}

/// 每个版本相对较新一个版本（第一个相对 `newest`）的改动块。
/// 大文件的一次比较要几十毫秒，而各对版本互不依赖，因此多线程计算。
fn all_hunks(newest: &str, olds: &[String], cancel: &CancellationToken) -> Vec<Hunks> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(olds.len().max(1));
    let next = AtomicUsize::new(0);
    let work = || {
        let mut out = vec![];
        while !cancel.is_cancelled() {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(old) = olds.get(i) else { break };
            out.push((i, hunks(old, if i == 0 { newest } else { &olds[i - 1] })));
        }
        out
    };
    let mut all = vec![vec![]; olds.len()];
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads).map(|_| s.spawn(work)).collect();
        for (i, h) in handles.into_iter().flat_map(|h| h.join().unwrap()) {
            all[i] = h;
        }
    });
    all
}

/// 用工作区文件的编码解读历史版本，短内容单独猜测编码容易误判。
fn decode(bytes: &[u8], hint: &str) -> String {
    let fits = encoding_rs::Encoding::for_bom(bytes).is_some() || std::str::from_utf8(bytes).is_ok();
    match encoding_rs::Encoding::for_label(hint.as_bytes()) {
        Some(enc) if !fits && enc != encoding_rs::UTF_8 => enc.decode_without_bom_handling(bytes).0.replace("\r\n", "\n").replace('\r', "\n"),
        _ => util::decode_text(bytes).text,
    }
}

/// 批量读取 `rev:path`；不存在的为 None。
async fn read_blobs(eng: &Arc<Engine>, root: &Path, specs: &[(&str, &str)]) -> Result<Vec<Option<Vec<u8>>>> {
    let mut out = vec![];
    if specs.iter().any(|s| s.1.contains('\n')) {
        // --batch 的输入以换行分隔，含换行的路径只能逐个读取。
        for (rev, path) in specs {
            let o = GitCmd::new(eng, root, "cat-file").arg("blob").arg(format!("{rev}:{path}")).silent().run().await?;
            out.push(o.ok().then_some(o.stdout));
        }
        return Ok(out);
    }
    let input: String = specs.iter().map(|(rev, path)| format!("{rev}:{path}\n")).collect();
    let o = GitCmd::new(eng, root, "cat-file").arg("--batch").stdin(input).silent().run_ok().await?;
    let mut rest = &o.stdout[..];
    for _ in specs {
        let Some(nl) = rest.iter().position(|b| *b == b'\n') else { break };
        let head = String::from_utf8_lossy(&rest[..nl]).into_owned();
        rest = &rest[nl + 1..];
        let mut f = head.rsplitn(3, ' ');
        let (size, kind) = (f.next().and_then(|s| s.parse::<usize>().ok()), f.next());
        let Some(size) = size.filter(|n| *n < rest.len()) else {
            out.push(None);
            continue;
        };
        out.push((kind == Some("blob")).then(|| rest[..size].to_vec()));
        rest = &rest[size + 1..];
    }
    Ok(out)
}

pub(super) async fn history(eng: &Arc<Engine>, root: &Path, path: &str, lines: LineRange, start_rev: Option<&str>) -> Result<Vec<SelectionRevision>> {
    let Some(start) = file_log::resolve_start(eng, root, start_rev).await? else { return Ok(vec![]) };
    let raw = match start_rev {
        Some(_) => read_blobs(eng, root, &[(&start, path)]).await?.pop().flatten(),
        None => std::fs::read(util::join_repo_path(root, path)?).ok(),
    };
    let raw = raw.ok_or_else(|| RpcError::not_found(format!("No such file: {path}")))?;
    if util::is_binary(&raw) {
        return Err(RpcError::new("binary", format!("Binary file: {path}")));
    }
    let current = util::decode_text(&raw);
    let encoding = current.encoding;
    let mut text = current.text;
    let len = split_lines(&text).len();
    let from = lines.0.min(len);
    let mut range = (from, lines.1.clamp(from, len));

    let old_path = if start_rev.is_none() { file_log::last_commit_path(eng, root, path).await? } else { path.into() };
    let revisions = file_log::full(eng, root, &old_path, false, &start).await?.revisions;
    let mut out: Vec<SelectionRevision> = vec![];
    let ctx = crate::task::current();
    let mut rest = &revisions[..];
    while !rest.is_empty() {
        let (batch, tail) = rest.split_at(rest.len().min(if out.is_empty() { FIRST_BATCH } else { BATCH }));
        rest = tail;
        let specs: Vec<(&str, &str)> = batch.iter().map(|r| (r.commit.hash.as_str(), r.path.as_str())).collect();
        let blobs = read_blobs(eng, root, &specs).await?;
        let deleted: Vec<bool> = batch.iter().map(|r| r.status == FileStatus::Deleted).collect();
        let (newest, hint, token) = (std::mem::take(&mut text), encoding.clone(), ctx.cancel.clone());
        let (newest, olds, hunks) = tokio::task::spawn_blocking(move || {
            let olds: Vec<String> = blobs
                .into_iter()
                .zip(deleted)
                .map(|(b, deleted)| b.filter(|b| !deleted && !util::is_binary(b)).map(|b| decode(&b, &hint)).unwrap_or_default())
                .collect();
            let hunks = all_hunks(&newest, &olds, &token);
            (newest, olds, hunks)
        })
        .await
        .map_err(|e| RpcError::internal(e.to_string()))?;
        if ctx.cancel.is_cancelled() {
            return Err(RpcError::canceled());
        }
        let mut new = &newest;
        for ((r, old), hunks) in batch.iter().zip(&olds).zip(&hunks) {
            let prev = if old.is_empty() { (0, 0) } else { previous_range(old, hunks, range) };
            if let Some(last) = out.last_mut() {
                last.changed = split_lines(old)[prev.0..prev.1] != split_lines(new)[range.0..range.1];
            }
            // 选区在更旧的版本里不存在，历史到此为止。
            if prev.0 == prev.1 {
                return Ok(out);
            }
            out.push(SelectionRevision { revision: r.clone(), lines: prev, changed: true });
            (new, range) = (old, prev);
        }
        text = olds.into_iter().next_back().unwrap_or_default();
        if let Some(id) = &ctx.id {
            eng.emit("task.progress", json!({"taskId": id, "text": "", "fraction": out.len() as f64 / revisions.len() as f64}));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn previous_range(old: &str, new: &str, range: LineRange) -> LineRange {
        super::previous_range(old, &hunks(old, new), range)
    }

    #[test]
    fn ranges_follow_edits() {
        // 选区之前插入了两行
        assert_eq!(previous_range("a\nb\nc\n", "x\ny\na\nb\nc\n", (3, 4)), (1, 2));
        // 选区内新增一行
        assert_eq!(previous_range("a\nb\nc\n", "a\nb\nnew\nc\n", (1, 4)), (1, 3));
        // 选区整体是新增的
        let r = previous_range("a\nc\n", "a\nb1\nb2\nc\n", (1, 3));
        assert_eq!(r.0, r.1);
        // 仅空白变化视为未改
        assert_eq!(previous_range("a\nb\n", "a\n    b\n", (1, 2)), (1, 2));
        // 选区落在大块修改内部：贪婪扩展到整个块
        assert_eq!(previous_range("a\nold1\nold2\nz\n", "a\nn1\nn2\nn3\nz\n", (2, 3)), (1, 3));
    }

    #[test]
    fn hint_encoding_is_used() {
        let gbk = encoding_rs::GBK.encode("中\r\n").0.into_owned();
        assert_eq!(decode(&gbk, "GBK"), "中\n");
        assert_eq!(decode("中\n".as_bytes(), "GBK"), "中\n");
    }
}
