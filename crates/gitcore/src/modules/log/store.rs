//! 单个仓库的提交数据，按列紧凑存储；50 万提交约占 100 MB 以内。
use crate::types::{LogCommit, Person};
use std::collections::HashMap;
use std::path::Path;

/// 图列只显示一行标题，异常长的标题截断，避免个别提交撑大内存与传输；详情里仍是完整内容。
const MAX_SUBJECT: usize = 2000;

/// `git log -z --format=` 的字段；每条记录恰好 [`FIELDS`] 个以 NUL 结尾的字段。
pub const FORMAT: &str = "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s";
const FIELDS: usize = 9;

#[derive(Default)]
pub struct Store {
    /// 哈希字节数：sha1 为 20，sha256 为 32。
    hash_len: usize,
    hashes: Vec<u8>,
    pub parent_off: Vec<u32>,
    /// 非负为本仓库内下标；负数 `-2-i` 指向 `missing[i]`。
    pub parents: Vec<i32>,
    missing: Vec<u8>,
    pub users: Vec<Person>,
    pub author: Vec<u32>,
    committer: Vec<u32>,
    /// 秒。
    author_time: Vec<i64>,
    pub commit_time: Vec<i64>,
    subject_end: Vec<usize>,
    subjects: String,
    /// 按哈希排序的 (前 8 字节, 下标)。
    index: Vec<(u64, u32)>,
}

pub fn hex(b: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    b.iter().flat_map(|x| [D[(x >> 4) as usize] as char, D[(x & 15) as usize] as char]).collect()
}

fn nibble(c: u8) -> Option<u8> {
    (c as char).to_digit(16).map(|d| d as u8)
}

fn unhex(s: &[u8], out: &mut Vec<u8>) -> Option<()> {
    if s.len() % 2 != 0 {
        return None;
    }
    for p in s.chunks_exact(2) {
        out.push(nibble(p[0])? << 4 | nibble(p[1])?);
    }
    Some(())
}

pub fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit())
}
pub fn is_full_hash(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && is_hex(s)
}

fn key(b: &[u8]) -> u64 {
    u64::from_be_bytes(b[..8].try_into().unwrap())
}

impl Store {
    pub fn empty() -> Self {
        Self { parent_off: vec![0], ..Default::default() }
    }
    pub fn len(&self) -> usize {
        self.author.len()
    }
    pub fn hash_bytes(&self, i: u32) -> &[u8] {
        &self.hashes[i as usize * self.hash_len..][..self.hash_len]
    }
    pub fn hash(&self, i: u32) -> String {
        hex(self.hash_bytes(i))
    }
    pub fn missing_hash(&self, i: usize) -> String {
        hex(&self.missing[i * self.hash_len..][..self.hash_len])
    }
    pub fn missing_len(&self) -> usize {
        self.missing.len() / self.hash_len.max(1)
    }
    pub fn parents(&self, i: u32) -> &[i32] {
        &self.parents[self.parent_off[i as usize] as usize..self.parent_off[i as usize + 1] as usize]
    }
    pub fn subject(&self, i: u32) -> &str {
        let i = i as usize;
        &self.subjects[if i == 0 { 0 } else { self.subject_end[i - 1] }..self.subject_end[i]]
    }
    pub fn author(&self, i: u32) -> &Person {
        &self.users[self.author[i as usize] as usize]
    }
    pub fn commit(&self, root: &Path, i: u32) -> LogCommit {
        LogCommit {
            root: root.to_path_buf(),
            hash: self.hash(i),
            parents: self.parents(i).iter().map(|p| if *p >= 0 { self.hash(*p as u32) } else { self.missing_hash((-2 - *p) as usize) }).collect(),
            subject: self.subject(i).to_string(),
            author: self.author(i).clone(),
            author_time: self.author_time[i as usize] * 1000,
            committer: self.users[self.committer[i as usize] as usize].clone(),
            commit_time: self.commit_time[i as usize] * 1000,
        }
    }

    fn find_bytes(&self, h: &[u8]) -> Option<u32> {
        if h.len() != self.hash_len || h.len() < 8 {
            return None;
        }
        let k = key(h);
        let from = self.index.partition_point(|e| e.0 < k);
        self.index[from..].iter().take_while(|e| e.0 == k).find(|e| self.hash_bytes(e.1) == h).map(|e| e.1)
    }
    /// 完整哈希查找（大小写不敏感）。
    pub fn find(&self, h: &str) -> Option<u32> {
        let mut b = Vec::with_capacity(32);
        unhex(h.as_bytes(), &mut b)?;
        self.find_bytes(&b)
    }
    /// 前缀查找，按哈希升序返回全部匹配。
    pub fn find_prefix(&self, p: &str) -> Vec<u32> {
        if !is_hex(p) || p.len() > self.hash_len * 2 {
            return vec![];
        }
        let head = &p[..p.len().min(16)];
        let shift = 64 - head.len() * 4;
        let lo = u64::from_str_radix(head, 16).unwrap() << shift;
        let hi = lo | if shift == 0 { 0 } else { (1u64 << shift) - 1 };
        let p = p.to_ascii_lowercase();
        let from = self.index.partition_point(|e| e.0 < lo);
        self.index[from..].iter().take_while(|e| e.0 <= hi).map(|e| e.1).filter(|i| self.hash(*i).starts_with(&p)).collect()
    }
}

/// 逐条追加后调用 [`Builder::finish`] 解析父子关系。
pub struct Builder {
    s: Store,
    parent_hashes: Vec<u8>,
    user_ids: HashMap<Person, u32>,
}

impl Builder {
    pub fn new() -> Self {
        Self { s: Store::empty(), parent_hashes: vec![], user_ids: HashMap::new() }
    }

    /// 解析 git 输出并追加；格式不符时返回 None。
    pub fn parse(mut self, out: &[u8]) -> Option<Self> {
        let mut it = out.split(|b| *b == 0);
        loop {
            let hash = it.next()?;
            if hash.is_empty() {
                return Some(self);
            }
            let mut f = [&b""[..]; FIELDS];
            f[0] = hash;
            for x in &mut f[1..] {
                *x = it.next()?;
            }
            self.s.hash_len = hash.len() / 2;
            unhex(hash, &mut self.s.hashes)?;
            for p in f[1].split(|b| *b == b' ').filter(|p| !p.is_empty()) {
                unhex(p, &mut self.parent_hashes)?;
            }
            let num = |b: &[u8]| std::str::from_utf8(b).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let (author, committer) = (self.user(f[2], f[3]), self.user(f[5], f[6]));
            let subject = String::from_utf8_lossy(f[8]);
            let subject = match subject.char_indices().nth(MAX_SUBJECT) {
                Some((i, _)) => &subject[..i],
                None => &subject,
            };
            self.push(author, committer, num(f[4]), num(f[7]), subject);
        }
    }

    fn user(&mut self, name: &[u8], email: &[u8]) -> u32 {
        self.person(Person { name: String::from_utf8_lossy(name).into_owned(), email: String::from_utf8_lossy(email).into_owned() })
    }
    fn person(&mut self, p: Person) -> u32 {
        let next = self.s.users.len() as u32;
        let users = &mut self.s.users;
        *self.user_ids.entry(p).or_insert_with_key(|p| {
            users.push(p.clone());
            next
        })
    }
    fn push(&mut self, author: u32, committer: u32, at: i64, ct: i64, subject: &str) {
        let s = &mut self.s;
        s.author.push(author);
        s.committer.push(committer);
        s.author_time.push(at);
        s.commit_time.push(ct);
        s.subjects.push_str(subject);
        s.subject_end.push(s.subjects.len());
        s.parent_off.push((self.parent_hashes.len() / s.hash_len) as u32);
    }

    /// 按 `order` 从两份数据中复制提交，`false` 取 `a`，`true` 取 `b`。
    pub fn merge(a: &Store, b: &Store, order: impl IntoIterator<Item = (bool, u32)>) -> Self {
        let mut out = Self::new();
        out.s.hash_len = a.hash_len.max(b.hash_len);
        let ids: Vec<Vec<u32>> = [a, b].iter().map(|s| s.users.iter().map(|u| out.person(u.clone())).collect()).collect();
        for (from_b, i) in order {
            let (s, ids) = if from_b { (b, &ids[1]) } else { (a, &ids[0]) };
            out.s.hashes.extend_from_slice(s.hash_bytes(i));
            for p in s.parents(i) {
                out.parent_hashes.extend_from_slice(if *p >= 0 {
                    s.hash_bytes(*p as u32)
                } else {
                    &s.missing[(-2 - *p) as usize * s.hash_len..][..s.hash_len]
                });
            }
            let k = i as usize;
            out.push(ids[s.author[k] as usize], ids[s.committer[k] as usize], s.author_time[k], s.commit_time[k], s.subject(i));
        }
        out
    }

    /// 有重复提交时返回 None：说明增量数据与已有数据重叠，调用者应全量重读。
    pub fn finish(self) -> Option<Store> {
        let mut s = self.s;
        let n = s.len();
        let hl = s.hash_len;
        s.index = (0..n as u32).map(|i| (key(s.hash_bytes(i)), i)).collect();
        s.index.sort_unstable();
        if s.index.windows(2).any(|w| w[0].0 == w[1].0 && s.hash_bytes(w[0].1) == s.hash_bytes(w[1].1)) {
            return None;
        }
        let mut missing: HashMap<&[u8], i32> = HashMap::new();
        let mut parents = Vec::with_capacity(self.parent_hashes.len() / hl.max(1));
        if hl > 0 {
            for (k, h) in self.parent_hashes.chunks_exact(hl).enumerate() {
                // 线性历史里父提交通常就是下一条，先试它可省去大部分查找。
                let guess = k + 1;
                let hit = if guess < n && s.hash_bytes(guess as u32) == h { Some(guess as u32) } else { s.find_bytes(h) };
                parents.push(match hit {
                    Some(i) => i as i32,
                    None => {
                        let next = -2 - missing.len() as i32;
                        *missing.entry(h).or_insert_with(|| {
                            s.missing.extend_from_slice(h);
                            next
                        })
                    }
                });
            }
        }
        s.parents = parents;
        s.hashes.shrink_to_fit();
        s.subjects.shrink_to_fit();
        Some(s)
    }
}

/// 把首屏提交排成“按时间且父在子之后”的次序；等价于 IDEA 的 sortByDateTopoOrder。
pub fn topo_order(s: &Store) -> Vec<u32> {
    let mut out: Vec<u32> = vec![];
    let mut placed = vec![false; s.len()];
    for i in 0..s.len() as u32 {
        let mut stack = vec![i];
        while let Some(&c) = stack.last() {
            if placed[c as usize] {
                stack.pop();
                continue;
            }
            match s.parents(c).iter().find(|p| **p >= 0 && !placed[**p as usize]) {
                Some(p) if stack.len() <= s.len() => stack.push(*p as u32),
                _ => {
                    stack.pop();
                    placed[c as usize] = true;
                    let t = s.commit_time[c as usize];
                    let at = out.iter().position(|o| s.commit_time[*o as usize] < t || s.parents(c).contains(&(*o as i32)));
                    out.insert(at.unwrap_or(out.len()), c);
                }
            }
        }
    }
    out
}

/// 把新提交并入旧数据：旧提交不会以新提交为父，因此只需保证每个新提交先于它在旧数据里的父。
pub fn join_order(old: &Store, keep: impl Fn(u32) -> bool, new: &Store) -> Vec<(bool, u32)> {
    let mut before: HashMap<u32, u32> = HashMap::new();
    for i in 0..new.len() as u32 {
        for p in new.parents(i).iter().filter(|p| **p < 0) {
            if let Some(o) = old.find_bytes(&new.missing[(-2 - *p) as usize * new.hash_len..][..new.hash_len]) {
                before.insert(o, i);
            }
        }
    }
    let mut out = Vec::with_capacity(old.len() + new.len());
    let mut j = 0u32;
    let n = new.len() as u32;
    for i in (0..old.len() as u32).filter(|i| keep(*i)) {
        let need = before.get(&i).map_or(0, |x| x + 1);
        while j < n && (j < need || new.commit_time[j as usize] >= old.commit_time[i as usize]) {
            out.push((true, j));
            j += 1;
        }
        out.push((false, i));
    }
    out.extend((j..n).map(|j| (true, j)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(n: u32) -> String {
        format!("{n:040x}")
    }
    fn store(v: &[(u32, &[u32], i64)]) -> Store {
        let mut out = vec![];
        for (id, ps, t) in v {
            let ps: Vec<String> = ps.iter().map(|p| h(*p)).collect();
            out.extend(format!("{}\0{}\0名 字\0a@b\0{t}\0C\0c@d\0{t}\0主题 {id}\0", h(*id), ps.join(" ")).bytes());
        }
        Builder::new().parse(&out).unwrap().finish().unwrap()
    }
    fn ids(s: &Store, order: &[u32]) -> Vec<u32> {
        order.iter().map(|i| u32::from_str_radix(&s.hash(*i), 16).unwrap()).collect()
    }

    #[test]
    fn parses_and_looks_up() {
        let s = store(&[(3, &[2, 9], 30), (2, &[1], 20), (1, &[], 10)]);
        assert_eq!(s.parents(0), [1, -2]);
        assert_eq!(s.missing_hash(0), h(9));
        assert_eq!((s.subject(1), s.author(1).name.as_str(), s.users.len()), ("主题 2", "名 字", 2));
        assert_eq!(s.find(&h(2)), Some(1));
        assert_eq!(s.find(&h(7)), None);
        assert_eq!(s.find("abc"), None);
        assert_eq!(s.find_prefix("0000").len(), 3);
        assert_eq!(s.find_prefix(&h(1)[..39]).len(), 3);
        assert_eq!(s.find_prefix(&h(1)), [2]);
        assert!(Builder::new().parse(b"zz\0").is_none());
        assert_eq!(Builder::new().parse(b"").unwrap().finish().unwrap().len(), 0);
        assert_eq!(s.commit(Path::new("/r"), 0).parents, [h(2), h(9)]);
    }

    #[test]
    fn long_subject_is_cut_on_char_boundary() {
        let line = format!("{}\0\0a\0b\x001\0c\0d\x001\0{}\0", h(1), "字".repeat(5000));
        let s = Builder::new().parse(line.as_bytes()).unwrap().finish().unwrap();
        assert_eq!(s.subject(0).chars().count(), MAX_SUBJECT);
    }

    #[test]
    fn sorts_first_block() {
        // 2 的时间早于其父 1（时钟偏差），父仍须在子之后。
        let s = store(&[(4, &[3], 40), (1, &[], 25), (3, &[2], 30), (2, &[1], 20)]);
        assert_eq!(ids(&s, &topo_order(&s)), [4, 3, 2, 1]);
    }

    #[test]
    fn joins_new_commits() {
        let old = store(&[(5, &[3], 50), (4, &[2], 40), (3, &[1], 30), (2, &[1], 20), (1, &[], 10)]);
        // 7 的时间早于父 4；6 接在 3 上；同时 5 不再可达。
        let new = store(&[(6, &[3], 60), (7, &[4], 5)]);
        let order = join_order(&old, |i| i != 0, &new);
        let m = Builder::merge(&old, &new, order).finish().unwrap();
        assert_eq!(ids(&m, &(0..m.len() as u32).collect::<Vec<_>>()), [6, 7, 4, 3, 2, 1]);
        assert_eq!(m.parents(0), [3]);
        assert_eq!(m.missing_len(), 0);
        for i in 0..m.len() as u32 {
            assert!(m.parents(i).iter().all(|p| *p > i as i32));
        }
        // 重叠数据要被识别出来。
        assert!(Builder::merge(&old, &old, [(false, 0), (true, 0)]).finish().is_none());
    }
}
