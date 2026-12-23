//! 内存变基：直接构造树与提交对象，最后一步才移动 HEAD，失败时工作区与引用都没有变化。
use super::support::*;
use super::{saved, todo, Outcome, RebaseAction, RebaseEntry};
use crate::base::{self, Failure};
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::HistoryResult;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const OPERATION: &str = "rewrite";

/// 解析后的提交对象。作者与消息保持原始字节，避免非 UTF-8 历史被改坏。
#[derive(Debug, Clone, PartialEq)]
pub struct Commit {
    pub hash: String,
    pub tree: String,
    pub parents: Vec<String>,
    /// `Name <email> 1700000000 +0800`
    pub author: Vec<u8>,
    pub encoding: Option<String>,
    pub message: Vec<u8>,
}

fn parse_commit(hash: &str, body: &[u8]) -> Option<Commit> {
    let mut c = Commit { hash: hash.into(), tree: String::new(), parents: vec![], author: vec![], encoding: None, message: vec![] };
    let mut rest = body;
    loop {
        let end = rest.iter().position(|b| *b == b'\n').unwrap_or(rest.len());
        let line = &rest[..end];
        rest = rest.get(end + 1..).unwrap_or_default();
        if line.is_empty() {
            break;
        }
        // 以空格开头的是 gpgsig 等多行头的续行。
        let Some(sp) = line.iter().position(|b| *b == b' ').filter(|i| *i > 0) else { continue };
        let text = || String::from_utf8_lossy(&line[sp + 1..]).into_owned();
        match &line[..sp] {
            b"tree" => c.tree = text(),
            b"parent" => c.parents.push(text()),
            b"author" => c.author = line[sp + 1..].to_vec(),
            b"encoding" => c.encoding = Some(text()),
            _ => {}
        }
        if rest.is_empty() {
            break;
        }
    }
    c.message = rest.to_vec();
    (!c.tree.is_empty() && !c.author.is_empty()).then_some(c)
}

impl Commit {
    fn encoder(&self) -> &'static encoding_rs::Encoding {
        self.encoding.as_deref().and_then(|e| encoding_rs::Encoding::for_label(e.as_bytes())).unwrap_or(encoding_rs::UTF_8)
    }
    /// 换成新消息。原编码表示不了新内容时整个提交转为 UTF-8。
    pub fn with_message(mut self, message: &str) -> Self {
        let enc = self.encoder();
        let (bytes, _, lossy) = enc.encode(message);
        if lossy {
            self = self.into_utf8();
            self.message = message.as_bytes().to_vec();
        } else {
            self.message = bytes.into_owned();
        }
        self
    }
    pub fn into_utf8(mut self) -> Self {
        let enc = self.encoder();
        if enc != encoding_rs::UTF_8 {
            self.author = enc.decode_without_bom_handling(&self.author).0.into_owned().into_bytes();
            self.message = enc.decode_without_bom_handling(&self.message).0.into_owned().into_bytes();
        }
        self.encoding = None;
        self
    }
}

/// 按 commit.cleanup 整理用户输入的消息：commit-tree 不做这件事。
pub fn format_message(message: &str, mode: Option<&str>, comment: &str) -> String {
    let strip = match mode {
        Some("verbatim") => return message.to_string(),
        Some("strip") => true,
        _ => false,
    };
    let mut out: Vec<&str> = vec![];
    for l in message.lines() {
        if strip && l.starts_with(comment) {
            continue;
        }
        let l = l.trim_end();
        if l.is_empty() && out.last().is_none_or(|p| p.is_empty()) {
            continue;
        }
        out.push(l);
    }
    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }
    if out.is_empty() { String::new() } else { out.join("\n") + "\n" }
}

pub async fn clean_message(eng: &Arc<Engine>, root: &Path, message: &str) -> Result<String> {
    let mode = config_get(eng, root, "commit.cleanup").await?;
    let comment = config_get(eng, root, "core.commentChar").await?.filter(|c| c != "auto" && !c.is_empty()).unwrap_or_else(|| "#".into());
    let m = format_message(message, mode.as_deref(), &comment);
    if m.trim().is_empty() { Err(RpcError::invalid("Empty commit message")) } else { Ok(m) }
}

/// 一次改写用到的对象读写。未签名的 SHA-1 提交先在内存算出哈希，最后用一个进程批量写入。
pub struct Objects<'a> {
    eng: &'a Arc<Engine>,
    root: &'a Path,
    committer: Vec<u8>,
    sign: Option<String>,
    sha1: bool,
    pending: Vec<(String, Vec<u8>)>,
}

impl<'a> Objects<'a> {
    pub async fn new(eng: &'a Arc<Engine>, root: &'a Path, head: &str) -> Result<Objects<'a>> {
        let committer = GitCmd::new(eng, root, "var").arg("GIT_COMMITTER_IDENT").silent().run_ok().await?.stdout;
        let committer = committer.trim_ascii_end().to_vec();
        let sign = match sign_arg(eng) {
            Some(s) => Some(s),
            None => config_bool(eng, root, "commit.gpgSign").await?.then(|| "--gpg-sign".to_string()),
        };
        Ok(Self { eng, root, committer, sign, sha1: head.len() == 40, pending: vec![] })
    }

    /// 改用指定的签名参数，None 为不签名。
    pub fn sign_with(mut self, arg: Option<String>) -> Self {
        self.sign = arg;
        self
    }

    pub async fn load(&self, hashes: &[String]) -> Result<HashMap<String, Commit>> {
        let input = hashes.join("\n") + "\n";
        let out = GitCmd::new(self.eng, self.root, "cat-file").arg("--batch").stdin(input).silent().run_ok().await?.stdout;
        let mut map = HashMap::new();
        let mut rest = &out[..];
        while let Some(nl) = rest.iter().position(|b| *b == b'\n') {
            let head = String::from_utf8_lossy(&rest[..nl]).into_owned();
            let f: Vec<&str> = head.split(' ').collect();
            let size: usize = match f[..] {
                [_, "commit", n] => n.parse().unwrap_or(0),
                _ => return Err(RpcError::internal(format!("Unexpected object: {head}"))),
            };
            let body = rest.get(nl + 1..nl + 1 + size).ok_or_else(|| RpcError::internal("Truncated object"))?;
            let c = parse_commit(f[0], body).ok_or_else(|| RpcError::internal(format!("Malformed commit {}", f[0])))?;
            map.insert(f[0].to_string(), c);
            rest = rest.get(nl + 1 + size + 1..).unwrap_or_default();
        }
        Ok(map)
    }

    /// 写入提交（忽略 `c.hash`），返回带新哈希的提交。
    pub async fn write(&mut self, c: Commit) -> Result<Commit> {
        if let Some(sign) = self.sign.clone() {
            return self.write_signed(c, &sign).await;
        }
        let mut b = format!("tree {}\n", c.tree).into_bytes();
        for p in &c.parents {
            b.extend_from_slice(format!("parent {p}\n").as_bytes());
        }
        b.extend_from_slice(b"author ");
        b.extend_from_slice(&c.author);
        b.extend_from_slice(b"\ncommitter ");
        // 提交者身份来自当前用户（UTF-8），与提交编码不同时要转换。
        let enc = c.encoder();
        let ident = String::from_utf8_lossy(&self.committer).into_owned();
        let (ident, _, lossy) = enc.encode(&ident);
        if lossy {
            return Box::pin(self.write(c.into_utf8())).await;
        }
        b.extend_from_slice(&ident);
        if let Some(e) = &c.encoding {
            b.extend_from_slice(format!("\nencoding {e}").as_bytes());
        }
        b.extend_from_slice(b"\n\n");
        b.extend_from_slice(&c.message);
        let hash = if self.sha1 {
            let mut whole = format!("commit {}\0", b.len()).into_bytes();
            whole.extend_from_slice(&b);
            let h = crate::util::sha1_hex(&whole);
            self.pending.push((h.clone(), b));
            h
        } else {
            GitCmd::new(self.eng, self.root, "hash-object").args(["-t", "commit", "-w", "--stdin"]).stdin(b).silent().run_ok().await?.text().trim().to_string()
        };
        Ok(Commit { hash, ..c })
    }

    async fn write_signed(&mut self, c: Commit, sign: &str) -> Result<Commit> {
        let c = c.into_utf8();
        let author = String::from_utf8_lossy(&c.author).into_owned();
        let (name, rest) = author.rsplit_once('<').ok_or_else(|| RpcError::internal("Malformed author"))?;
        let (email, date) = rest.split_once('>').ok_or_else(|| RpcError::internal("Malformed author"))?;
        let mut cmd = GitCmd::new(self.eng, self.root, "commit-tree").config("i18n.commitEncoding=UTF-8").arg(&c.tree);
        for p in &c.parents {
            cmd = cmd.arg("-p").arg(p);
        }
        let out = cmd
            .arg(sign)
            .args(["-F", "-"])
            .env("GIT_AUTHOR_NAME", name.trim())
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_AUTHOR_DATE", format!("@{}", date.trim()))
            .stdin(c.message.clone())
            .silent()
            .run_ok()
            .await?;
        Ok(Commit { hash: out.text().trim().to_string(), ..c })
    }

    /// 把内存里的提交写进对象库；移动引用之前必须调用。
    pub async fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let dir = Scratch::new(self.root)?;
        let mut list = String::new();
        for (i, (_, body)) in self.pending.iter().enumerate() {
            let p = dir.path().join(i.to_string());
            std::fs::write(&p, body)?;
            list.push_str(&p.to_string_lossy());
            list.push('\n');
        }
        let out = GitCmd::new(self.eng, self.root, "hash-object").args(["-t", "commit", "-w", "--no-filters", "--stdin-paths"]).stdin(list).silent().run_ok().await?.lines();
        if out.len() != self.pending.len() || out.iter().zip(&self.pending).any(|(a, b)| *a != b.0) {
            return Err(RpcError::internal("Commit hash mismatch"));
        }
        self.pending.clear();
        Ok(())
    }

    pub async fn empty_tree(&self) -> Result<String> {
        Ok(GitCmd::new(self.eng, self.root, "hash-object").args(["-t", "tree", "-w", "--stdin"]).stdin("").silent().run_ok().await?.text().trim().to_string())
    }

    /// 三方合并树。None 表示有冲突，或 git 版本不支持。
    async fn merge(&self, base: &str, ours: &str, theirs: &str) -> Result<Option<String>> {
        if base == ours || ours == theirs {
            return Ok(Some(theirs.into()));
        }
        if base == theirs {
            return Ok(Some(ours.into()));
        }
        if git_version(self.eng, self.root).await? < (2, 45) {
            return Ok(None);
        }
        let o = GitCmd::new(self.eng, self.root, "merge-tree").args(["--write-tree", "--no-messages"]).arg(format!("--merge-base={base}")).args([ours, theirs]).silent().run().await?;
        match o.code {
            0 => Ok(o.lines().into_iter().next()),
            _ => Ok(None),
        }
    }
}

/// git 目录下的临时目录，析构时删除。放在这里可保证与对象库同一文件系统且不被监听。
pub struct Scratch(PathBuf);
impl Scratch {
    pub fn new(root: &Path) -> Result<Self> {
        let p = base::git_dir(root)?.join("gitloom").join(format!("tmp-{}", crate::util::random_id()));
        std::fs::create_dir_all(&p)?;
        Ok(Self(p))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Plan {
    /// 第一个被重放的提交的父提交；None 表示从根提交开始。
    base: Option<String>,
    /// 代替 `base` 的内存提交：重放时接在它后面，合并基准仍取原提交的父提交。
    start: Option<Commit>,
    steps: Vec<RebaseEntry>,
    messages: Vec<(String, String)>,
}

impl Plan {
    pub fn new(base: Option<String>, n: &todo::Normalized) -> Self {
        Self { base, start: None, steps: n.entries.clone(), messages: n.messages.clone() }
    }
    /// 以改写后的 `start` 为起点，依次重放 `picks`。
    pub fn replay(start: Commit, picks: &[String]) -> Self {
        Self { base: None, start: Some(start), steps: picks.iter().map(|h| RebaseEntry::new(RebaseAction::Pick, h)).collect(), messages: vec![] }
    }
}

/// 执行内存变基。None 表示做不到（冲突、版本过低），仓库未变，应改用常规变基。
pub async fn run(eng: &Arc<Engine>, root: &Path, plan: Plan, reflog: &str, save_changes: bool) -> Result<Option<Outcome>> {
    let head = require_head(eng, root).await?;
    let mut objects = Objects::new(eng, root, &head).await?;
    let mut hashes: Vec<String> = plan.steps.iter().map(|s| s.hash.clone()).collect();
    hashes.push(head.clone());
    hashes.extend(plan.base.clone());
    let mut commits = objects.load(&hashes).await?;
    let parents: Vec<String> = commits.values().filter_map(|c| c.parents.first()).filter(|p| !commits.contains_key(*p)).cloned().collect();
    if !parents.is_empty() {
        commits.extend(objects.load(&parents).await?);
    }
    let get = |h: &str| commits.get(h).cloned().ok_or_else(|| RpcError::internal(format!("Missing commit {h}")));
    let empty = objects.empty_tree().await?;

    let mut cur: Option<Commit> = match (plan.start, &plan.base) {
        (Some(c), _) => Some(objects.write(c).await?),
        (None, Some(b)) => Some(get(b)?),
        (None, None) => None,
    };
    for step in &plan.steps {
        let c = get(&step.hash)?;
        if c.parents.len() > 1 {
            return Ok(None);
        }
        let merge_base = match c.parents.first() {
            Some(p) => get(p)?.tree,
            None => empty.clone(),
        };
        let message = plan.messages.iter().find(|m| m.0 == step.hash).map(|m| m.1.as_str());
        let ours = cur.as_ref().map(|c| c.tree.as_str()).unwrap_or(&empty);
        let next = match step.action {
            RebaseAction::Drop => continue,
            RebaseAction::Pick | RebaseAction::Reword => {
                let parent: Vec<String> = cur.iter().map(|c| c.hash.clone()).collect();
                if c.parents == parent && message.is_none() {
                    cur = Some(c);
                    continue;
                }
                let Some(tree) = objects.merge(&merge_base, ours, &c.tree).await? else { return Ok(None) };
                let next = Commit { tree, parents: parent, ..c };
                match message {
                    Some(m) => next.with_message(&clean_message(eng, root, m).await?),
                    None => next,
                }
            }
            RebaseAction::Fixup => {
                let Some(target) = cur.clone() else { return Ok(None) };
                let Some(tree) = objects.merge(&merge_base, ours, &c.tree).await? else { return Ok(None) };
                Commit { tree, ..target }
            }
            RebaseAction::Edit | RebaseAction::Squash => return Ok(None),
        };
        cur = Some(objects.write(next).await?);
    }
    let new = match cur {
        Some(c) => c,
        // 与 git 一致：全部丢弃后留下一个空提交，而不是没有历史的分支。
        None => {
            let author = objects.committer.clone();
            objects.write(Commit { hash: String::new(), tree: empty, parents: vec![], author, encoding: None, message: vec![] }).await?
        }
    };
    objects.flush().await?;
    let old = get(&head)?;
    Ok(Some(move_head(eng, root, &old, &new, reflog, save_changes).await?))
}

/// 只换提交、不换树的改写：把 `replaced` 中的提交换成新提交，其余提交仅重接父提交。
/// 树不变，因此历史里有合并提交也不会产生冲突。
pub async fn relink(eng: &Arc<Engine>, root: &Path, range: &[(String, Vec<String>)], target: &str, replace: impl FnOnce(Commit) -> Vec<Commit>, reflog: &str) -> Result<Outcome> {
    let head = require_head(eng, root).await?;
    let mut objects = Objects::new(eng, root, &head).await?;
    let commits = objects.load(&range.iter().map(|c| c.0.clone()).collect::<Vec<_>>()).await?;
    let mut map: HashMap<String, String> = HashMap::new();
    let mut last = commits.get(&head).cloned();
    let mut replace = Some(replace);
    for (hash, parents) in range {
        let c = commits.get(hash).cloned().ok_or_else(|| RpcError::internal(format!("Missing commit {hash}")))?;
        let new = if hash == target {
            let mut tip: Option<Commit> = None;
            for (i, mut n) in replace.take().map(|f| f(c)).unwrap_or_default().into_iter().enumerate() {
                if i > 0 {
                    n.parents = tip.iter().map(|t| t.hash.clone()).collect();
                }
                tip = Some(objects.write(n).await?);
            }
            tip.ok_or_else(|| RpcError::internal("Empty replacement"))?
        } else if parents.iter().any(|p| map.contains_key(p)) {
            let parents = parents.iter().map(|p| map.get(p).cloned().unwrap_or_else(|| p.clone())).collect();
            objects.write(Commit { parents, ..c }).await?
        } else {
            continue;
        };
        map.insert(hash.clone(), new.hash.clone());
        if *hash == head {
            last = Some(new);
        }
    }
    objects.flush().await?;
    let old = commits.get(&head).ok_or_else(|| RpcError::internal("HEAD is not in range"))?;
    let new = last.ok_or_else(|| RpcError::internal("HEAD is not in range"))?;
    move_head(eng, root, old, &new, reflog, true).await
}

/// 把 HEAD（及当前分支）从 old 移到 new，保留本地改动。
async fn move_head(eng: &Arc<Engine>, root: &Path, old: &Commit, new: &Commit, reflog: &str, save_changes: bool) -> Result<Outcome> {
    shield(async {
        if old.hash == new.hash {
            return Ok(success(&old.hash, &old.hash).into());
        }
        if base::head(eng, root).await?.as_deref() != Some(&old.hash) {
            return Err(RpcError::new("headMoved", "HEAD moved during the operation"));
        }
        let mut out = Outcome::from(success(&old.hash, &new.hash));
        let mut stored = false;
        if old.tree != new.tree {
            loop {
                match switch_tree(eng, root, &old.hash, &new.hash).await? {
                    None => break,
                    Some(HistoryResult::LocalChanges { .. }) if save_changes && !stored => {
                        stored = saved::save(eng, root, OPERATION).await?;
                        if stored {
                            continue;
                        }
                        out.result = HistoryResult::LocalChanges { files: changed_files(eng, root).await? };
                    }
                    Some(r) => out.result = r,
                }
                if stored {
                    out.restore_conflicts = saved::restore(eng, root, OPERATION).await?;
                }
                return Ok(out);
            }
        }
        let message = format!("{reflog} by GitLoom");
        let o = GitCmd::new(eng, root, "update-ref").args(["-m", &message, "HEAD", &new.hash, &old.hash]).run().await?;
        if !o.ok() {
            if old.tree != new.tree {
                switch_tree(eng, root, &new.hash, &old.hash).await?;
            }
            if stored {
                saved::restore(eng, root, OPERATION).await?;
            }
            return Err(o.to_error("update-ref"));
        }
        // 变基停在 edit 时，git 用这个文件判断 HEAD 是否仍是它停下的那个提交。
        let amend = base::git_dir(root)?.join("rebase-merge").join("amend");
        if std::fs::read_to_string(&amend).is_ok_and(|s| s.trim() == old.hash) {
            crate::util::write_atomic(&amend, format!("{}\n", new.hash).as_bytes())?;
        }
        if stored {
            out.restore_conflicts = saved::restore(eng, root, OPERATION).await?;
        }
        Ok(out)
    })
    .await
}

/// 更新暂存区与工作区，只碰两棵树之间不同的文件；未涉及文件的暂存状态保持不变。
async fn switch_tree(eng: &Arc<Engine>, root: &Path, from: &str, to: &str) -> Result<Option<HistoryResult>> {
    GitCmd::new(eng, root, "update-index").args(["-q", "--refresh"]).silent().run().await?;
    let o = GitCmd::new(eng, root, "read-tree").args(["-m", "-u", from, to]).run().await?;
    if o.ok() {
        return Ok(None);
    }
    Ok(Some(match base::classify(&o) {
        Failure::LocalChanges(files) => HistoryResult::LocalChanges { files },
        Failure::Untracked(files) => HistoryResult::Untracked { files },
        _ => failed(&o),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_signed_and_encoded_commits() {
        let body = b"tree t1\nparent p1\nparent p2\nauthor A B <a@b> 1 +0800\ncommitter C <c@d> 2 -0100\nencoding GBK\ngpgsig -----BEGIN\n author fake\n -----END\n\nsubject\n\nbody\n";
        let c = parse_commit("h", body).unwrap();
        assert_eq!((c.tree.as_str(), c.parents.len(), c.author.as_slice()), ("t1", 2, &b"A B <a@b> 1 +0800"[..]));
        assert_eq!((c.encoding.as_deref(), c.message.as_slice()), (Some("GBK"), &b"subject\n\nbody\n"[..]));
        let g = c.clone().with_message("中文");
        assert_eq!(g.message, encoding_rs::GBK.encode("中文").0.into_owned());
        // GBK 放不下的字符：整体转 UTF-8 并去掉 encoding 头。
        let u = Commit { encoding: Some("ISO-8859-1".into()), author: b"J\xe9 <a@b> 1 +0000".to_vec(), ..c }.with_message("中文");
        assert_eq!((u.encoding, u.author, u.message), (None, "Jé <a@b> 1 +0000".as_bytes().to_vec(), "中文".as_bytes().to_vec()));
    }

    #[test]
    fn formats_messages_like_git() {
        assert_eq!(format_message("\n\n a  \n\n\n\nb\n\n", None, "#"), " a\n\nb\n");
        assert_eq!(format_message("# x\na\n#y\nb", Some("strip"), "#"), "a\nb\n");
        assert_eq!(format_message("# x\na", Some("whitespace"), "#"), "# x\na\n");
        assert_eq!(format_message("a \n\n", Some("verbatim"), "#"), "a \n\n");
        assert_eq!(format_message(" \n", None, "#"), "");
    }
}
