//! git-rebase-todo 的解析、改写与 autosquash 排列。纯文本处理，不接触仓库。
use super::{RebaseAction, RebaseEntry};
use crate::error::{Result, RpcError};
use std::collections::{HashMap, HashSet};

/// 对 git 生成的 todo 做的编辑。
#[derive(Debug, Clone, Default)]
pub enum Edit {
    /// 原样使用。
    #[default]
    Keep,
    /// 完整的新条目表（旧 → 新），必须与 git 的提交集合一致。
    Full(Vec<RebaseEntry>),
    /// 只改动其中几个提交的动作，其余保持。历史中有合并提交、无法整体重排时使用。
    Patch(Vec<RebaseEntry>),
}

#[derive(Debug, PartialEq)]
pub enum Item {
    Commit { hash: String, line: String },
    /// exec / update-ref / label / merge 等：不理解其含义，但绝不能丢。
    Other { line: String, structural: bool },
}

pub fn parse(text: &str) -> Vec<Item> {
    let mut out = vec![];
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with(['\u{1}', '#']) {
            continue;
        }
        let mut words = t.split_whitespace();
        let cmd = words.next().unwrap_or_default();
        let commit = matches!(cmd, "pick" | "p" | "reword" | "r" | "edit" | "e" | "squash" | "s" | "fixup" | "f" | "drop" | "d");
        let hash = words.find(|w| !matches!(*w, "-C" | "-c")).unwrap_or_default();
        if commit && !hash.is_empty() {
            out.push(Item::Commit { hash: hash.into(), line: t.into() });
        } else {
            out.push(Item::Other { line: t.into(), structural: matches!(cmd, "label" | "l" | "reset" | "t" | "merge" | "m") });
        }
    }
    out
}

/// 规整后的条目与“根提交 → 最终消息”映射。
pub struct Normalized {
    pub entries: Vec<RebaseEntry>,
    pub messages: Vec<(String, String)>,
}

/// 把“带最终消息的 squash 组”改写成“根 reword + 子项 fixup”，这样 git 只要一次消息，由应用直接喂入。
/// 没给消息的 squash 保持原样，由 git 组合消息并询问。
pub fn normalize(entries: &[RebaseEntry]) -> Result<Normalized> {
    use RebaseAction::*;
    if let Some(e) = entries.iter().find(|e| e.message.as_deref().is_some_and(|m| m.trim().is_empty())) {
        return Err(RpcError::invalid(format!("Empty commit message for {}", e.hash)));
    }
    if entries.iter().find(|e| e.action != Drop).is_some_and(|e| e.action.melds()) {
        return Err(RpcError::invalid("Cannot squash without a previous commit"));
    }
    let mut out: Vec<RebaseEntry> = entries.iter().map(|e| RebaseEntry::new(e.action, &e.hash)).collect();
    let mut messages = vec![];
    let mut i = 0;
    while i < entries.len() {
        if entries[i].action == Drop {
            i += 1;
            continue;
        }
        let root = i;
        i += 1;
        let mut children = vec![];
        while i < entries.len() && (entries[i].action.melds() || entries[i].action == Drop) {
            if entries[i].action != Drop {
                children.push(i);
            }
            i += 1;
        }
        let message = children.iter().rev().find_map(|c| entries[*c].message.clone()).or_else(|| entries[root].message.clone());
        let Some(message) = message else { continue };
        messages.push((entries[root].hash.clone(), message));
        if entries[root].action == Edit {
            // 停下编辑的根不会要求消息，保留 squash，由组末尾那次编辑器调用取得消息。
            for c in &children {
                out[*c].action = Fixup;
            }
            if let Some(last) = children.last() {
                out[*last].action = Squash;
            }
        } else {
            out[root].action = Reword;
            for c in children {
                out[c].action = Fixup;
            }
        }
    }
    Ok(Normalized { entries: out, messages })
}

fn mismatch(detail: &str) -> RpcError {
    RpcError::new("todoMismatch", format!("Rebase commits differ from the prepared list: {detail}"))
}

fn command(a: RebaseAction) -> &'static str {
    match a {
        RebaseAction::Pick => "pick",
        RebaseAction::Reword => "reword",
        RebaseAction::Edit => "edit",
        RebaseAction::Squash => "squash",
        RebaseAction::Fixup => "fixup",
        RebaseAction::Drop => "drop",
    }
}

/// 生成新的 todo 文本与需要自动填入的消息。
pub fn render(original: &str, edit: &Edit) -> Result<(String, Vec<(String, String)>)> {
    let items = parse(original);
    let find = |entries: &[RebaseEntry], h: &str| entries.iter().position(|e| e.hash.starts_with(h));
    let mut lines: Vec<String> = vec![];
    let messages;
    match edit {
        Edit::Keep => return Ok((original.to_string(), vec![])),
        Edit::Patch(patch) => {
            let n = normalize(patch)?;
            let mut hit = 0;
            for it in items {
                lines.push(match it {
                    Item::Commit { hash, line } => match find(&n.entries, &hash) {
                        Some(i) => {
                            hit += 1;
                            format!("{} {}", command(n.entries[i].action), n.entries[i].hash)
                        }
                        None => line,
                    },
                    Item::Other { line, .. } => line,
                });
            }
            if hit != n.entries.len() {
                return Err(mismatch("missing commit"));
            }
            messages = n.messages;
        }
        Edit::Full(entries) => {
            let n = normalize(entries)?;
            // 每个提交后面跟随的未知条目（update-ref、exec）随该提交一起移动。
            let mut trailing: HashMap<usize, Vec<String>> = HashMap::new();
            let mut leading: Vec<String> = vec![];
            let mut order = vec![];
            if items.iter().any(|i| matches!(i, Item::Other { structural: true, .. })) {
                return Ok((in_place(&items, &n.entries)?, n.messages));
            }
            for it in items {
                match it {
                    Item::Commit { hash, .. } => order.push(find(&n.entries, &hash).ok_or_else(|| mismatch(&hash))?),
                    Item::Other { line, .. } => match order.last() {
                        Some(i) => trailing.entry(*i).or_default().push(line),
                        None => leading.push(line),
                    },
                }
            }
            let unique: HashSet<usize> = order.iter().copied().collect();
            if unique.len() != n.entries.len() || order.len() != n.entries.len() {
                return Err(mismatch("commit set"));
            }
            lines = leading;
            let mut pending: Vec<String> = vec![];
            for (i, e) in n.entries.iter().enumerate() {
                // 附着条目要等整组压缩完再输出，否则 update-ref 会指向压缩前的提交。
                if !e.action.melds() && e.action != RebaseAction::Drop {
                    lines.append(&mut pending);
                }
                lines.push(format!("{} {}", command(e.action), e.hash));
                pending.extend(trailing.remove(&i).unwrap_or_default());
            }
            lines.append(&mut pending);
            messages = n.messages;
        }
    }
    lines.push(String::new());
    Ok((lines.join("\n"), messages))
}

/// 重建合并拓扑的 todo：各分支交错排列，label / reset / merge 的位置不能动，只能原位替换动作。
/// 调用者已确认条目顺序未被用户改动；这里再确认压缩的子项确实紧跟着它要并入的提交。
fn in_place(items: &[Item], entries: &[RebaseEntry]) -> Result<String> {
    let mut lines: Vec<String> = vec![];
    let mut pending: Vec<String> = vec![];
    let mut last: Option<usize> = None;
    let mut seen = HashSet::new();
    for it in items {
        match it {
            Item::Commit { hash, .. } => {
                let i = entries.iter().position(|e| e.hash.starts_with(hash.as_str())).ok_or_else(|| mismatch(hash))?;
                seen.insert(i);
                if !entries[i].action.melds() {
                    lines.append(&mut pending);
                } else if last.is_none() || last != i.checked_sub(1) {
                    return Err(reordered());
                }
                lines.push(format!("{} {}", command(entries[i].action), entries[i].hash));
                last = Some(i);
            }
            Item::Other { line, structural: false } => pending.push(line.clone()),
            Item::Other { line, structural: true } => {
                lines.append(&mut pending);
                lines.push(line.clone());
                last = None;
            }
        }
    }
    if seen.len() != entries.len() {
        return Err(mismatch("commit set"));
    }
    lines.append(&mut pending);
    lines.push(String::new());
    Ok(lines.join("\n"))
}

pub fn reordered() -> RpcError {
    RpcError::new("unsupportedReorder", "Commits cannot be reordered or squashed across branches while merges are recreated")
}

/// 按 git 的 autosquash 规则排列：`(hash, 完整消息)` 由旧到新，返回带动作的条目。
pub fn autosquash(commits: &[(String, String)]) -> Vec<RebaseEntry> {
    let subject = |m: &str| m.lines().next().unwrap_or("").to_string();
    let strip = |s: &str| -> Option<(RebaseAction, bool, String)> {
        for (p, a, amend) in [("fixup! ", RebaseAction::Fixup, false), ("squash! ", RebaseAction::Squash, false), ("amend! ", RebaseAction::Fixup, true)] {
            if let Some(r) = s.strip_prefix(p) {
                let mut r = r.trim_start();
                while let Some(x) = ["fixup! ", "squash! ", "amend! "].iter().find_map(|p| r.strip_prefix(p)) {
                    r = x.trim_start();
                }
                return Some((a, amend, r.to_string()));
            }
        }
        None
    };
    // groups[i] 为以第 i 个提交为根的组（不含根），owner 把子项映射到根。
    let mut groups: Vec<Vec<RebaseEntry>> = vec![vec![]; commits.len()];
    let mut owner: Vec<Option<usize>> = vec![None; commits.len()];
    let mut by_subject: HashMap<String, usize> = HashMap::new();
    for (i, (hash, msg)) in commits.iter().enumerate() {
        let s = subject(msg);
        let target = strip(&s).and_then(|(a, amend, t)| {
            let j = by_subject.get(&t).copied().or_else(|| {
                let single = !t.contains(' ') && t.len() >= 4 && t.bytes().all(|b| b.is_ascii_hexdigit());
                (0..i).find(|j| single && commits[*j].0.starts_with(&t)).or_else(|| (0..i).find(|j| subject(&commits[*j].1).starts_with(&t)))
            })?;
            Some((a, amend, j))
        });
        if let Some((a, amend, j)) = target {
            let root = owner[j].unwrap_or(j);
            owner[i] = Some(root);
            let mut e = RebaseEntry::new(a, hash);
            if amend {
                // amend! 的正文就是目标提交的新消息。
                e.message = msg.split_once('\n').map(|(_, b)| b.trim().to_string()).filter(|b| !b.is_empty());
            }
            groups[root].push(e);
        }
        by_subject.entry(s).or_insert(i);
    }
    let mut out = vec![];
    for (i, (hash, _)) in commits.iter().enumerate() {
        if owner[i].is_none() {
            out.push(RebaseEntry::new(RebaseAction::Pick, hash));
            out.append(&mut groups[i]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{Edit as T, *};
    use RebaseAction::{Drop, Edit, Fixup, Pick, Reword, Squash};

    fn e(a: RebaseAction, h: &str) -> RebaseEntry {
        RebaseEntry::new(a, h)
    }
    fn m(a: RebaseAction, h: &str, m: &str) -> RebaseEntry {
        RebaseEntry { action: a, hash: h.into(), message: Some(m.into()) }
    }

    #[test]
    fn unknown_lines_follow_their_commit() {
        let todo = "exec first\npick aaa # A\nupdate-ref refs/heads/x\npick bbb # B\nexec make\npick ccc # C\n\u{1} comment\n";
        let (t, msgs) = render(todo, &T::Full(vec![e(Pick, "bbb1"), e(Pick, "aaa1"), m(Squash, "ccc1", "合并")])).unwrap();
        assert_eq!(t, "exec first\npick bbb1\nexec make\nreword aaa1\nfixup ccc1\nupdate-ref refs/heads/x\n");
        assert_eq!(msgs, vec![("aaa1".into(), "合并".into())]);
        // 丢弃提交时，指向它的分支应落到前一个保留的提交，而不是消失。
        let (t, _) = render(todo, &T::Full(vec![e(Drop, "aaa1"), e(Pick, "bbb1"), e(Pick, "ccc1")])).unwrap();
        assert_eq!(t, "exec first\ndrop aaa1\nupdate-ref refs/heads/x\npick bbb1\nexec make\npick ccc1\n");
    }

    #[test]
    fn merge_structure_is_kept_and_not_reordered() {
        let todo = "label onto\nreset onto\npick aaa A\nlabel b\nreset onto\npick bbb B\nmerge -C ddd b # M\n";
        let (t, _) = render(todo, &T::Patch(vec![m(Reword, "aaa1", "x")])).unwrap();
        assert_eq!(t, "label onto\nreset onto\nreword aaa1\nlabel b\nreset onto\npick bbb B\nmerge -C ddd b # M\n");
        // 列表顺序与 git 的交错顺序不同也没关系，按提交原位替换。
        let (t, _) = render(todo, &T::Full(vec![e(Drop, "bbb1"), e(Pick, "aaa1")])).unwrap();
        assert_eq!(t, "label onto\nreset onto\npick aaa1\nlabel b\nreset onto\ndrop bbb1\nmerge -C ddd b # M\n");
        // 跨分支压缩会并入错误的提交，必须拒绝。
        let r = render(todo, &T::Full(vec![e(Pick, "aaa1"), e(Fixup, "bbb1")]));
        assert_eq!(r.unwrap_err().code, "unsupportedReorder");
    }

    #[test]
    fn mismatched_lists_are_rejected() {
        let todo = "pick aaa\npick bbb\n";
        for bad in [vec![e(Pick, "aaa1")], vec![e(Pick, "aaa1"), e(Pick, "bbb1"), e(Pick, "ccc1")], vec![e(Pick, "aaa1"), e(Pick, "zzz1")]] {
            assert_eq!(render(todo, &T::Full(bad)).unwrap_err().code, "todoMismatch");
        }
        assert_eq!(render(todo, &T::Full(vec![e(Fixup, "aaa1"), e(Pick, "bbb1")])).unwrap_err().code, "invalidArgs");
    }

    #[test]
    fn edit_root_keeps_squash_for_message() {
        let n = normalize(&[e(Edit, "a"), e(Fixup, "b"), m(Squash, "c", "M"), e(Squash, "d")]).unwrap();
        assert_eq!(n.entries.iter().map(|x| x.action).collect::<Vec<_>>(), [Edit, Fixup, Fixup, Squash]);
        assert_eq!(n.messages, vec![("a".into(), "M".into())]);
        let n = normalize(&[e(Pick, "a"), e(Squash, "b")]).unwrap();
        assert_eq!(n.entries[1].action, Squash);
        assert!(n.messages.is_empty());
    }

    #[test]
    fn autosquash_matches_git_rules() {
        let c = |h: &str, m: &str| (h.to_string(), m.to_string());
        let r = autosquash(&[c("a1", "one"), c("b1", "two"), c("c1", "fixup! one"), c("d1", "squash! fixup! one\n\nbody"), c("e1", "amend! two\n\nnew two\n\nx"), c("f1", "fixup! gone")]);
        assert_eq!(r, vec![e(Pick, "a1"), e(Fixup, "c1"), e(Squash, "d1"), e(Pick, "b1"), m(Fixup, "e1", "new two\n\nx"), e(Pick, "f1")]);
    }
}
