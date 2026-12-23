//! 逐行注解：解析 `git blame --porcelain`。
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::Person;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BlameArgs {
    root: PathBuf,
    path: String,
    #[serde(default)]
    rev: Option<String>,
    #[serde(default)]
    ignore_whitespace: Option<bool>,
    #[serde(default)]
    detect_moves: Option<bool>,
    #[serde(default)]
    detect_copies: Option<bool>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub(super) struct Previous {
    hash: String,
    path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct BlameCommit {
    hash: String,
    author: Person,
    author_time: i64,
    committer_time: i64,
    subject: String,
    path: String,
    uncommitted: bool,
    previous: Option<Previous>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct BlameLine {
    commit: usize,
    original_line: usize,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub(super) struct BlameResult {
    commits: Vec<BlameCommit>,
    lines: Vec<BlameLine>,
}

pub(super) async fn blame(eng: &Arc<Engine>, a: BlameArgs) -> Result<BlameResult> {
    let mut c = GitCmd::new(eng, &a.root, "blame").env(super::file_log::LITERAL, "1").args(["--porcelain", "--encoding=UTF-8"]);
    c = c.arg_if(a.ignore_whitespace.unwrap_or(true), "-w");
    if a.detect_copies == Some(true) {
        c = c.arg("-C");
    } else if a.detect_moves == Some(true) {
        c = c.arg("-M");
    }
    if let Some(r) = &a.rev {
        c = c.arg(base::rev_parse(eng, &a.root, r).await?.ok_or_else(|| RpcError::not_found(format!("Unknown revision {r}")))?);
    }
    let o = c.paths([&a.path]).silent().run_ok().await?;
    parse(&o.stdout)
}

/// 还原 git 对特殊文件名的 C 风格引用。
fn unquote(b: &[u8]) -> String {
    let Some(inner) = b.strip_prefix(b"\"").and_then(|b| b.strip_suffix(b"\"")) else {
        return String::from_utf8_lossy(b).into_owned();
    };
    let mut out = Vec::with_capacity(inner.len());
    let mut i = 0;
    while i < inner.len() {
        if inner[i] != b'\\' || i + 1 == inner.len() {
            out.push(inner[i]);
            i += 1;
            continue;
        }
        let c = inner[i + 1];
        i += 2;
        out.push(match c {
            b'a' => 7,
            b'b' => 8,
            b't' => b'\t',
            b'n' => b'\n',
            b'v' => 11,
            b'f' => 12,
            b'r' => b'\r',
            b'0'..=b'3' if inner.len() >= i + 2 => {
                let d = |x: u8| x.wrapping_sub(b'0') & 7;
                let v = (d(c) << 6) | (d(inner[i]) << 3) | d(inner[i + 1]);
                i += 2;
                v
            }
            c => c,
        });
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse(out: &[u8]) -> Result<BlameResult> {
    let mut res = BlameResult::default();
    // 同一提交可能从多个文件贡献行（-C 或重命名），按 (提交, 路径) 分别登记；`last` 是该提交最近使用的条目。
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    let mut last: HashMap<String, usize> = HashMap::new();
    let bad = |l: &[u8]| RpcError::internal(format!("Unexpected blame output: {}", String::from_utf8_lossy(l)));
    let mut it = out.split(|b| *b == b'\n').peekable();
    while let Some(head) = it.next() {
        if head.is_empty() && it.peek().is_none() {
            break;
        }
        let h = String::from_utf8_lossy(head).into_owned();
        let mut f = h.split(' ');
        let hash = f.next().unwrap_or_default().to_string();
        let original: usize = f.next().and_then(|s| s.parse().ok()).ok_or_else(|| bad(head))?;
        let known = last.get(&hash).copied();
        let mut c = match known {
            Some(i) => BlameCommit { previous: None, ..res.commits[i].clone() },
            None => BlameCommit {
                uncommitted: hash.bytes().all(|b| b == b'0'),
                hash: hash.clone(),
                author: Person { name: String::new(), email: String::new() },
                author_time: 0,
                committer_time: 0,
                subject: String::new(),
                path: String::new(),
                previous: None,
            },
        };
        let mut named = false;
        loop {
            let l = it.next().ok_or_else(|| bad(head))?;
            if l.starts_with(b"\t") {
                break;
            }
            let sp = l.iter().position(|b| *b == b' ').unwrap_or(l.len());
            let val = l.get(sp + 1..).unwrap_or_default();
            let text = || String::from_utf8_lossy(val).into_owned();
            let ms = || text().parse::<i64>().unwrap_or(0) * 1000;
            match &l[..sp] {
                b"author" => c.author.name = text(),
                b"author-mail" => c.author.email = text().trim_start_matches('<').trim_end_matches('>').to_string(),
                b"author-time" => c.author_time = ms(),
                b"committer-time" => c.committer_time = ms(),
                b"summary" => c.subject = text(),
                b"filename" => {
                    c.path = unquote(val);
                    named = true;
                }
                b"previous" => {
                    if let Some(i) = val.iter().position(|b| *b == b' ') {
                        c.previous = Some(Previous { hash: String::from_utf8_lossy(&val[..i]).into_owned(), path: unquote(&val[i + 1..]) });
                    }
                }
                _ => {}
            }
        }
        let i = match known {
            Some(i) if !named => i,
            _ => *index.entry((hash.clone(), c.path.clone())).or_insert_with(|| {
                res.commits.push(c);
                res.commits.len() - 1
            }),
        };
        last.insert(hash, i);
        res.lines.push(BlameLine { commit: i, original_line: original.saturating_sub(1) });
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_unquoted() {
        assert_eq!(unquote(b"plain name.txt"), "plain name.txt");
        assert_eq!(unquote(br#""o \346\227\247\"q\\.txt""#), "o 旧\"q\\.txt");
        assert_eq!(unquote(br#""a\tb""#), "a\tb");
    }

    #[test]
    fn one_commit_with_two_paths() {
        let h = "a".repeat(40);
        let meta = "author A B\nauthor-mail <a@x>\nauthor-time 5\ncommitter-time 6\nsummary s\n";
        let t = format!("{h} 3 1 1\n{meta}previous {h} old\nfilename f1\n\tline\n{h} 1 2 1\nfilename f2\n\tauthor x\n{h} 4 3 1\nfilename f1\n\t\n");
        let r = parse(t.as_bytes()).unwrap();
        assert_eq!(r.commits.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["f1", "f2"]);
        assert_eq!(r.commits[1].author.name, "A B");
        assert_eq!(r.lines, [BlameLine { commit: 0, original_line: 2 }, BlameLine { commit: 1, original_line: 0 }, BlameLine { commit: 0, original_line: 3 }]);
        assert!(parse(b"garbage\n").is_err());
        assert_eq!(parse(b"").unwrap(), BlameResult::default());
    }
}
