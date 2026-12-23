//! 过滤：分支、用户、日期、仓库在内存中完成；提交信息与路径交给 git log。
use super::data::Pack;
use super::graph::BitSet;
use super::refs::RefKind;
use super::store::{is_full_hash, is_hex};
use crate::base;
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::types::Person;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct LogFilter {
    pub branches: Option<Vec<String>>,
    pub roots: Option<Vec<PathBuf>>,
    pub text: Option<String>,
    pub regex: bool,
    pub match_case: bool,
    pub users: Option<Vec<String>>,
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub paths: Option<Vec<PathFilter>>,
    pub no_merges: bool,
}

#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PathFilter {
    pub root: PathBuf,
    pub path: String,
}

/// 文本过滤先只取最近这么多条，完整结果在后台补齐。
const STAGE: usize = 2000;
/// 每个仓库保留的结果条数。一次过滤对一个仓库最多用到两条（按哈希、按文本）。
const MAX_CACHED: usize = 4;

pub struct Outcome {
    /// None 表示所有分支可见。
    pub heads: Option<Vec<u32>>,
    /// None 表示没有条件过滤。
    pub matched: Option<BitSet>,
    /// 还有未取完的匹配。
    pub more: bool,
}

struct Entry {
    key: String,
    hashes: Arc<Vec<String>>,
    complete: bool,
}

/// git log 过滤结果缓存：切换排序等操作不必重跑 git。键包含全部参数与起点。
/// 按仓库分别淘汰：若共用一个总量，仓库多时同一批结果会互相挤掉，后台补齐的内容永远凑不齐。
#[derive(Default)]
pub struct GitCache(Mutex<HashMap<PathBuf, VecDeque<Entry>>>);

/// 一次 git log 过滤请求。
struct Query {
    root: PathBuf,
    args: Vec<String>,
    stdin: String,
    paths: Vec<String>,
}

impl Query {
    fn key(&self) -> String {
        format!("{}\0{}\0{}", self.args.join("\0"), self.stdin, self.paths.join("\0"))
    }

    async fn run(&self, eng: &Arc<Engine>, limit: Option<usize>) -> Result<Vec<String>> {
        let mut cmd = GitCmd::new(eng, &self.root, "log").args(["--format=%H", "--encoding=UTF-8"]).args(self.args.iter().cloned());
        if let Some(n) = limit {
            cmd = cmd.arg(format!("--max-count={}", n + 1));
        }
        // 路径可能很多，默认经 stdin 传入；含换行的只能走参数。
        let mut stdin = self.stdin.clone();
        cmd = cmd.arg("--stdin");
        if self.paths.iter().any(|p| p.contains('\n')) {
            cmd = cmd.paths(self.paths.iter().cloned());
        } else if !self.paths.is_empty() {
            stdin.push_str("--\n");
            self.paths.iter().for_each(|p| stdin.extend([p.as_str(), "\n"]));
        }
        let out = cmd.env("GIT_LITERAL_PATHSPECS", "1").stdin(stdin).silent().run_ok().await?;
        Ok(out.lines())
    }
}

impl GitCache {
    async fn get(&self, eng: &Arc<Engine>, q: &Query, limit: Option<usize>) -> Result<(Arc<Vec<String>>, bool)> {
        let key = q.key();
        if let Some(e) = self.0.lock().get(&q.root).and_then(|v| v.iter().find(|e| e.key == key)) {
            if e.complete || limit.is_some() {
                return Ok((e.hashes.clone(), e.complete));
            }
        }
        let mut v = q.run(eng, limit).await?;
        let complete = limit.is_none_or(|n| v.len() <= n);
        if let Some(n) = limit {
            v.truncate(n);
        }
        let hashes = Arc::new(v);
        let mut map = self.0.lock();
        let list = map.entry(q.root.clone()).or_default();
        list.retain(|e| e.key != key);
        // 键含起点，每次刷新都会产生新条目，旧条目不会再用到。
        list.truncate(MAX_CACHED - 1);
        list.push_front(Entry { key, hashes: hashes.clone(), complete });
        Ok((hashes, complete))
    }
    pub fn clear(&self) {
        self.0.lock().clear();
    }
}

fn is_regex_like(s: &str) -> bool {
    s.contains(['(', ')', '[', ']', '{', '}', '.', '*', '?', '+', '^', '$', '\\', '|'])
}

/// 文本全部由哈希组成时返回这些哈希。
pub fn hashes_in(text: &str) -> Option<Vec<String>> {
    let v: Vec<String> = text.split(|c: char| c.is_whitespace() || c == ',' || c == ';').filter(|s| !s.is_empty()).map(|s| s.to_ascii_lowercase()).collect();
    (!v.is_empty() && v.iter().all(|t| is_hex(t) && ((7..=40).contains(&t.len()) || t.len() == 64))).then_some(v)
}

struct Branches {
    /// 每个仓库的起点哈希（引用、完整哈希）。
    heads: Vec<Vec<String>>,
    /// 每个仓库的区间 (排除端, 包含端)。
    ranges: Vec<Vec<(String, String)>>,
}

/// 把分支过滤值解析到各仓库；没有分支过滤时返回 None。
async fn resolve_branches(eng: &Arc<Engine>, pack: &Pack, values: &[String]) -> Result<Option<Branches>> {
    if values.iter().all(|v| v.trim().is_empty()) {
        return Ok(None);
    }
    let n = pack.roots.len();
    let mut out = Branches { heads: vec![vec![]; n], ranges: vec![vec![]; n] };
    let mut include: Vec<HashSet<usize>> = vec![HashSet::new(); n];
    let mut exclude: Vec<HashSet<usize>> = vec![HashSet::new(); n];
    let (mut any_include, mut any_exclude) = (false, false);
    for v in values.iter().map(|v| v.trim()).filter(|v| !v.is_empty()) {
        if let Some((a, b)) = v.split_once("..").filter(|(a, b)| !a.is_empty() && !b.contains("..") && !b.starts_with('.')) {
            any_include = true;
            for i in 0..n {
                let (a, b) = (resolve(eng, pack, i, a).await?, resolve(eng, pack, i, if b.is_empty() { "HEAD" } else { b }).await?);
                if let (Some(a), Some(b)) = (a, b) {
                    out.ranges[i].push((a, b));
                }
            }
            continue;
        }
        let (name, target) = match v.strip_prefix('-') {
            Some(n) => {
                any_exclude = true;
                (n, &mut exclude)
            }
            None => {
                any_include = true;
                (v, &mut include)
            }
        };
        if is_full_hash(name) {
            // 提交不是引用，“排除某个提交”没有意义。
            if v.starts_with('-') {
                continue;
            }
            for (i, heads) in out.heads.iter_mut().enumerate() {
                if pack.find(i, name).is_some() {
                    heads.push(name.to_ascii_lowercase());
                }
            }
            continue;
        }
        let mut found = false;
        for (r, set) in pack.roots.iter().zip(target.iter_mut()) {
            // 同名时分支优先于标签，与 git 的日常用法一致。
            let hit = |tags: bool| r.refs.refs.iter().position(|x| x.is_branch() != tags && (x.name == name || x.full_name() == name));
            if let Some(i) = hit(false).or_else(|| hit(true)) {
                set.insert(i);
                found = true;
            }
        }
        if !found && is_regex_like(name) {
            if let Ok(re) = Regex::new(&format!("^(?:{name})$")) {
                for (r, set) in pack.roots.iter().zip(target.iter_mut()) {
                    set.extend(r.refs.refs.iter().enumerate().filter(|(_, x)| x.is_branch() && re.is_match(&x.name)).map(|x| x.0));
                }
            }
        }
    }
    for (i, r) in pack.roots.iter().enumerate() {
        for (k, x) in r.refs.refs.iter().enumerate() {
            // 只有排除项时视为“全部分支减去排除项”。
            let on = if any_include { include[i].contains(&k) } else { any_exclude && x.is_branch() };
            if on && !exclude[i].contains(&k) {
                out.heads[i].push(x.hash.clone());
            }
        }
    }
    Ok(Some(out))
}

async fn resolve(eng: &Arc<Engine>, pack: &Pack, root: usize, name: &str) -> Result<Option<String>> {
    let r = &pack.roots[root];
    if let Some(x) = r.refs.refs.iter().filter(|x| x.name == name).min_by_key(|x| x.kind == RefKind::Tag) {
        return Ok(Some(x.hash.clone()));
    }
    base::rev_parse(eng, &r.root, name).await
}

/// 选出作者满足条件的 users 下标。规则取自 IDEA 的 VcsLogUserFilterImpl。
pub struct UserMatcher {
    by_name: HashMap<String, Vec<u32>>,
    by_email: HashMap<String, Vec<u32>>,
}

pub fn standard_name(name: &str) -> String {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z0-9_]+)[[:punct:]\s]([A-Za-z0-9_]+)$").unwrap());
    match RE.captures(name) {
        Some(c) => format!("{} {}", c[1].to_lowercase(), c[2].to_lowercase()),
        None => lower_ascii(name),
    }
}
fn lower_ascii(s: &str) -> String {
    if s.bytes().all(|b| (b' '..=b'~').contains(&b)) { s.to_ascii_lowercase() } else { s.to_string() }
}
fn email_name(email: &str) -> Option<&str> {
    email.split_once('@').map(|x| x.0).filter(|x| !x.is_empty())
}

impl UserMatcher {
    pub fn new(users: &[Person]) -> Self {
        let mut m = Self { by_name: HashMap::new(), by_email: HashMap::new() };
        for (i, u) in users.iter().enumerate() {
            if !u.name.is_empty() {
                m.by_name.entry(standard_name(&u.name)).or_default().push(i as u32);
            }
            if let Some(e) = email_name(&u.email) {
                m.by_email.entry(standard_name(e)).or_default().push(i as u32);
            }
        }
        m
    }
    fn by(&self, name: &str) -> HashSet<u32> {
        let k = standard_name(name);
        [&self.by_name, &self.by_email].into_iter().filter_map(|m| m.get(&k)).flatten().copied().collect()
    }
    fn me(&self, users: &[Person], me: &Person) -> HashSet<u32> {
        let mut found = if me.name.is_empty() { HashSet::new() } else { self.by(&me.name) };
        if let Some(e) = email_name(&me.email) {
            // 邮箱前缀相同但域名不同的是另一个人。
            let emails: HashSet<String> = found.iter().map(|i| users[*i as usize].email.to_lowercase()).collect();
            found.extend(self.by(e).into_iter().filter(|i| emails.contains(&users[*i as usize].email.to_lowercase())));
        }
        found
    }
    pub fn select(&self, users: &[Person], me: &Person, values: &[String]) -> HashSet<u32> {
        let mut out = HashSet::new();
        for v in values {
            if v == "*" {
                out.extend(self.me(users, me));
                continue;
            }
            let hit = self.by(v);
            if !hit.is_empty() {
                out.extend(hit);
                continue;
            }
            let low = v.to_lowercase();
            out.extend((0..users.len() as u32).filter(|i| {
                let u = &users[*i as usize];
                let email = u.email.to_lowercase();
                u.name.to_lowercase() == low || email == low || email.starts_with(&format!("{low}@")) || format!("{} <{}>", u.name, u.email).to_lowercase() == low
            }));
        }
        out
    }
}

pub async fn run(eng: &Arc<Engine>, pack: &Arc<Pack>, f: &LogFilter, first_parent: bool, cache: &GitCache, staged: bool) -> Result<Outcome> {
    let text = f.text.as_deref().map(str::trim).filter(|t| !t.is_empty());
    if let Some(hashes) = text.and_then(hashes_in) {
        if let Some(o) = by_hashes(eng, pack, &hashes, cache, staged).await? {
            return Ok(o);
        }
    }
    let n = pack.roots.len();
    let mut visible: Vec<bool> = pack.roots.iter().map(|r| f.roots.as_ref().is_none_or(|v| v.contains(&r.root))).collect();
    let paths = f.paths.as_deref().filter(|p| !p.is_empty());
    if let Some(p) = paths {
        for (v, r) in visible.iter_mut().zip(&pack.roots) {
            *v &= p.iter().any(|p| p.root == r.root);
        }
    }
    let branches = resolve_branches(eng, pack, f.branches.as_deref().unwrap_or(&[])).await?;

    // 起点与区间。
    let mut range_set: Option<BitSet> = None;
    let heads: Option<Vec<u32>> = match &branches {
        None if visible.iter().all(|v| *v) => None,
        None => {
            // 只看部分仓库：取这些仓库的全部引用与图头。
            let g = &pack.graph;
            let all = g.important_heads().iter().copied().chain(pack.refs_at.keys().copied());
            Some(all.filter(|id| visible[pack.order[*id as usize].0 as usize]).collect())
        }
        Some(b) => {
            let mut heads = vec![];
            let mut ranges = BitSet::new(pack.len());
            for i in (0..n).filter(|i| visible[*i]) {
                heads.extend(b.heads[i].iter().filter_map(|h| pack.find(i, h)));
            }
            let branch_heads = heads.clone();
            for i in (0..n).filter(|i| visible[*i]) {
                for (a, z) in &b.ranges[i] {
                    let (set, head) = range(eng, pack, i, a, z).await?;
                    ranges.or(&set);
                    heads.extend(head);
                }
            }
            if b.ranges.iter().any(|r| !r.is_empty()) {
                ranges.or(&pack.graph.reachable(branch_heads));
                range_set = Some(ranges);
            }
            Some(heads)
        }
    };

    let mut matched = range_set;
    let mut narrow = |set: BitSet| match &mut matched {
        Some(m) => m.and(&set),
        None => matched = Some(set),
    };
    if f.after.is_some() || f.before.is_some() || f.no_merges || f.users.as_ref().is_some_and(|u| !u.is_empty()) {
        let users: Option<Vec<HashSet<u32>>> = f.users.as_deref().filter(|u| !u.is_empty()).map(|u| {
            pack.roots.iter().map(|r| UserMatcher::new(&r.store.users).select(&r.store.users, &r.refs.user, u)).collect()
        });
        let mut set = BitSet::new(pack.len());
        for id in 0..pack.len() as u32 {
            let (r, l) = pack.order[id as usize];
            let s = &pack.roots[r as usize].store;
            let t = s.commit_time[l as usize] * 1000;
            let ok = f.after.is_none_or(|a| t >= a)
                && f.before.is_none_or(|b| t <= b)
                && !(f.no_merges && s.parents(l).len() > 1)
                && users.as_ref().is_none_or(|u| u[r as usize].contains(&s.author[l as usize]));
            set.set(id, ok);
        }
        narrow(set);
    }

    let mut more = false;
    if text.is_some() || paths.is_some() {
        let mut args = vec![];
        if let Some(t) = text {
            args.push(format!("--grep={t}"));
            let regex = f.regex && is_regex_like(t) && Regex::new(t).is_ok();
            args.push(if regex { "--extended-regexp" } else { "--fixed-strings" }.into());
            if !f.match_case {
                args.push("--regexp-ignore-case".into());
            }
        }
        if first_parent {
            args.push("--first-parent".into());
        }
        // git 的日期以秒计；毫秒边界由上面的内存过滤精确处理。
        if let Some(a) = f.after {
            args.push(format!("--since=@{}", a.max(0) / 1000));
        }
        if let Some(b) = f.before {
            args.push(format!("--until=@{}", b.max(0) / 1000));
        }
        let mut queries = vec![];
        for (i, r) in pack.roots.iter().enumerate().filter(|(i, _)| visible[*i]) {
            let mut args = args.clone();
            let own: Vec<String> = paths.unwrap_or(&[]).iter().filter(|p| p.root == r.root).map(|p| p.path.trim_matches('/').to_string()).collect();
            // 仓库根目录本身等于不限路径。
            let limited = !own.is_empty() && own.iter().all(|p| !p.is_empty());
            if !limited && text.is_none() {
                continue;
            }
            if limited {
                args.extend(["--full-history".into(), "--simplify-merges".into()]);
            }
            let stdin = revs(pack, i, branches.as_ref());
            queries.push((i, stdin, Query { root: r.root.clone(), args, stdin: String::new(), paths: if limited { own } else { vec![] } }));
        }
        let mut set = BitSet::new(pack.len());
        let limited: HashSet<usize> = queries.iter().map(|q| q.0).collect();
        // 没有附加条件的仓库整个保留。
        for id in 0..pack.len() as u32 {
            let r = pack.order[id as usize].0 as usize;
            if visible[r] && !limited.contains(&r) {
                set.set(id, true);
            }
        }
        for (i, stdin, mut q) in queries {
            let Some(stdin) = stdin else { continue };
            q.stdin = stdin;
            // 路径简化必须先走完整个历史，限制条数并不会更快。
            let limit = (staged && q.paths.is_empty()).then_some(STAGE);
            let (hashes, complete) = cache.get(eng, &q, limit).await?;
            more |= !complete;
            hashes.iter().filter_map(|h| pack.find(i, h)).for_each(|id| set.set(id, true));
        }
        narrow(set);
    }
    Ok(Outcome { heads, matched, more })
}

/// 供 git log 使用的版本参数；None 表示该仓库没有可查的起点。
fn revs(pack: &Pack, root: usize, b: Option<&Branches>) -> Option<String> {
    let lines = |v: &[&str]| v.iter().flat_map(|h| [*h, "\n"]).collect::<String>();
    let out = match b {
        None => lines(&pack.roots[root].refs.tips(true)),
        Some(b) => match (b.heads[root].as_slice(), b.ranges[root].as_slice()) {
            ([], [(a, z)]) => format!("{z}\n^{a}\n"),
            // 区间与分支是并集语义，这里不能带排除项；多余的提交由内存中的区间集合去掉。
            (heads, ranges) => lines(&heads.iter().chain(ranges.iter().map(|r| &r.1)).map(|s| s.as_str()).collect::<Vec<_>>()),
        },
    };
    (!out.is_empty()).then_some(out)
}

/// `a..z` 的提交集合与起点。
async fn range(eng: &Arc<Engine>, pack: &Pack, root: usize, a: &str, z: &str) -> Result<(BitSet, Vec<u32>)> {
    if let (Some(a), Some(z)) = (pack.find(root, a), pack.find(root, z)) {
        if pack.roots[root].complete {
            let mut set = pack.graph.reachable([z]);
            set.subtract(&pack.graph.reachable([a]));
            return Ok((set, vec![z]));
        }
    }
    let out = GitCmd::new(eng, &pack.roots[root].root, "rev-list").arg("--stdin").stdin(format!("{z}\n^{a}\n")).silent().run_ok().await?;
    let ids: Vec<u32> = out.lines().iter().filter_map(|h| pack.find(root, h)).collect();
    let mut set = BitSet::new(pack.len());
    ids.iter().for_each(|i| set.set(*i, true));
    // 起点可能不在已加载的历史里，以全部命中提交为起点。
    Ok((set, ids))
}

async fn by_hashes(eng: &Arc<Engine>, pack: &Arc<Pack>, hashes: &[String], cache: &GitCache, staged: bool) -> Result<Option<Outcome>> {
    let mut set = BitSet::new(pack.len());
    let mut more = false;
    for (i, r) in pack.roots.iter().enumerate() {
        for h in hashes {
            r.store.find_prefix(h).into_iter().for_each(|l| set.set(pack.global[i][l as usize], true));
        }
        let Some(stdin) = revs(pack, i, None) else { continue };
        // 提交信息里提到这些哈希的提交（如 revert、cherry-pick -x）也算命中。
        let mut args: Vec<String> = hashes.iter().map(|h| format!("--grep={h}")).collect();
        args.extend(["--fixed-strings".into(), "--regexp-ignore-case".into()]);
        let q = Query { root: r.root.clone(), args, stdin, paths: vec![] };
        let (found, complete) = cache.get(eng, &q, staged.then_some(STAGE)).await?;
        more |= !complete;
        found.iter().filter_map(|h| pack.find(i, h)).for_each(|id| set.set(id, true));
    }
    // 首屏阶段还不能断定“没有”，等全量数据；否则退回普通文本过滤。
    Ok((set.count() > 0).then_some(Outcome { heads: None, matched: Some(set), more }))
}

/// 校验来自前端的过滤值。
pub fn check(f: &LogFilter) -> Result<()> {
    for b in f.branches.iter().flatten() {
        if b.contains(['\0', '\n', '\r']) {
            return Err(RpcError::invalid(format!("Invalid reference: {b:?}")));
        }
        if let Some((a, z)) = b.split_once("..") {
            for e in [a, z].into_iter().filter(|e| !e.is_empty()) {
                base::check_ref(e)?;
            }
        }
    }
    if f.text.as_ref().is_some_and(|t| t.contains('\0')) || f.paths.iter().flatten().any(|p| p.path.contains('\0')) {
        return Err(RpcError::invalid("Unexpected NUL character"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_text() {
        assert_eq!(hashes_in("abcdef1, 1234567;ABCDEF9").unwrap(), ["abcdef1", "1234567", "abcdef9"]);
        assert!(hashes_in("abcdef1 fix").is_none());
        assert!(hashes_in("abc123").is_none());
        assert!(hashes_in("  ").is_none());
    }

    #[test]
    fn users() {
        let p = |n: &str, e: &str| Person { name: n.into(), email: e.into() };
        let users = [p("Ivan Petrov", "ivan@petrov.com"), p("ivan.petrov", "x@y"), p("李雷", "lilei@a.com"), p("Bob", "ivan@other.com"), p("", "solo@z")];
        let m = UserMatcher::new(&users);
        let sel = |v: &str| {
            let mut r: Vec<u32> = m.select(&users, &p("Ivan Petrov", "ivan@petrov.com"), &[v.into()]).into_iter().collect();
            r.sort();
            r
        };
        assert_eq!(sel("ivan petrov"), [0, 1]);
        assert_eq!(sel("ivan"), [0, 3]);
        assert_eq!(sel("李雷"), [2]);
        assert_eq!(sel("lilei"), [2]);
        assert_eq!(sel("lilei@a.com"), [2]);
        assert_eq!(sel("Bob <ivan@other.com>"), [3]);
        assert_eq!(sel("*"), [0, 1]);
        assert_eq!(sel("solo"), [4]);
        assert!(sel("nobody").is_empty());
    }
}
