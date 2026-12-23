//! 打开前的信任检查：不启动 git，直接解析仓库自带的配置，找出会让 git 执行命令的项。
//!
//! 压缩包、共享盘里的 `.git/config` 由别人写成，而 `git status` 就足以触发其中的命令，
//! 因此未经用户确认的仓库不能运行任何 git。
use crate::base::split_z;
use crate::engine::Engine;
use crate::error::Result;
use crate::git::GitCmd;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MAX_INCLUDE_DEPTH: usize = 10;
/// 每个仓库记住的配置版本数；多个工作树各有自己的 config.worktree，不能只记一个。
const MAX_REMEMBERED: usize = 32;

/// 一条会执行命令的配置。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Risk {
    pub key: String,
    pub value: String,
    pub file: PathBuf,
}

/// 含有风险配置且用户尚未确认的仓库。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Untrusted {
    pub root: PathBuf,
    pub fingerprint: String,
    pub items: Vec<Risk>,
}

#[derive(Deserialize)]
pub struct Accept {
    root: PathBuf,
    fingerprint: String,
}

struct Entry {
    section: String,
    sub: Option<String>,
    key: String,
    /// 没有 `=` 的键为 None，git 视为 true。
    value: Option<String>,
}

/// 与 git 的 config.c 相同的语法；git 会报错的行直接跳过（那时 git 本身也无法运行）。
fn parse(text: &str) -> Vec<Entry> {
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut it = text.chars().peekable();
    let mut out = vec![];
    let mut section = (String::new(), None);
    while let Some(c) = it.next() {
        match c {
            c if c.is_ascii_whitespace() => {}
            '[' => {
                if let Some(s) = parse_section(&mut it) {
                    section = s;
                }
            }
            c if c.is_ascii_alphabetic() => {
                let mut key = c.to_ascii_lowercase().to_string();
                while let Some(c) = it.next_if(|c| c.is_ascii_alphanumeric() || *c == '-') {
                    key.push(c.to_ascii_lowercase());
                }
                while it.next_if(|c| matches!(c, ' ' | '\t')).is_some() {}
                let value = match it.next() {
                    None | Some('\n') => None,
                    Some('=') => Some(parse_value(&mut it)),
                    Some(_) => {
                        skip_line(&mut it);
                        continue;
                    }
                };
                out.push(Entry { section: section.0.clone(), sub: section.1.clone(), key, value });
            }
            _ => skip_line(&mut it),
        }
    }
    out
}

type Chars<'a> = std::iter::Peekable<std::str::Chars<'a>>;

fn skip_line(it: &mut Chars) {
    while it.next_if(|c| *c != '\n').is_some() {}
}

fn parse_section(it: &mut Chars) -> Option<(String, Option<String>)> {
    let mut name = String::new();
    loop {
        match it.next_if(|c| *c != '\n')? {
            // 旧写法 `[a.b]` 等同于 `[a "b"]`，整体不分大小写。
            ']' => return Some(match name.split_once('.') {
                Some((a, b)) => (a.to_string(), Some(b.to_string())),
                None => (name, None),
            }),
            c if c.is_ascii_whitespace() => break,
            c => name.push(c.to_ascii_lowercase()),
        }
    }
    while it.next_if(|c| matches!(c, ' ' | '\t')).is_some() {}
    it.next_if_eq(&'"')?;
    let mut sub = String::new();
    loop {
        match it.next_if(|c| *c != '\n')? {
            '"' => break,
            '\\' => sub.push(it.next_if(|c| *c != '\n')?),
            c => sub.push(c),
        }
    }
    it.next_if_eq(&']')?;
    Some((name, Some(sub)))
}

fn parse_value(it: &mut Chars) -> String {
    let mut out = String::new();
    let mut quoted = false;
    // 引号外的行尾空白要去掉，引号内的保留。
    let mut keep = 0;
    while let Some(c) = it.next() {
        match c {
            '\n' => break,
            '#' | ';' if !quoted => {
                skip_line(it);
                break;
            }
            '"' => {
                quoted = !quoted;
                keep = out.len();
            }
            '\\' => {
                match it.next() {
                    Some('\n') | None => continue,
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('b') => out.push('\u{8}'),
                    Some(c) => out.push(c),
                }
                keep = out.len();
            }
            c if c.is_ascii_whitespace() && !quoted => {
                if !out.is_empty() {
                    out.push(c);
                }
            }
            c => {
                out.push(c);
                keep = out.len();
            }
        }
    }
    out.truncate(keep);
    out
}

fn is_bool(v: Option<&str>) -> bool {
    let Some(v) = v else { return true };
    matches!(v.to_ascii_lowercase().as_str(), "" | "true" | "yes" | "on" | "false" | "no" | "off") || v.parse::<i64>().is_ok()
}

/// `git lfs install --local` 写入的标准内容。
fn is_lfs(key: &str, v: &str) -> bool {
    match key {
        "clean" => v == "git-lfs clean -- %f",
        "smudge" => matches!(v, "git-lfs smudge -- %f" | "git-lfs smudge --skip -- %f"),
        "process" => matches!(v, "git-lfs filter-process" | "git-lfs filter-process --skip"),
        _ => false,
    }
}

/// 只写名称的助手（如 `osxkeychain`、`cache --timeout=300`）运行的是用户已安装的 git-credential-*，不来自仓库。
fn is_named_helper(v: &str) -> bool {
    let name = v.split(' ').next().unwrap_or_default();
    !name.contains(['/', ':', '=']) && !v.starts_with('-') && v.chars().all(|c| c.is_ascii_alphanumeric() || " -_=./~:".contains(c))
}

/// 该项是否会让本应用所用的 git 命令执行配置中指定的程序。
fn is_risky(e: &Entry) -> bool {
    let v = e.value.as_deref().unwrap_or_default().trim();
    let set = !v.is_empty();
    let sub = e.sub.as_deref();
    match (e.section.as_str(), sub, e.key.as_str()) {
        ("core", None, "fsmonitor") | ("pager", None, _) => !is_bool(e.value.as_deref()),
        ("core", None, "sshcommand" | "hookspath" | "pager" | "editor" | "askpass" | "gitproxy" | "alternaterefscommand") => set,
        ("sequence", None, "editor") | ("gc", None, "recentobjectshook") => set,
        ("filter", Some(name), "clean" | "smudge" | "process") => set && !(name == "lfs" && is_lfs(&e.key, v)),
        ("diff", None, "external") | ("diff", Some(_), "command" | "textconv") | ("merge", Some(_), "driver") => set,
        ("credential", _, "helper") => set && !is_named_helper(v),
        ("gpg", _, "program" | "defaultkeycommand") => set,
        ("remote", Some(_), "uploadpack" | "receivepack") => set,
        // ext:: 协议的地址就是一条命令，默认禁用。
        ("protocol", None | Some("ext"), "allow") => set && v != "never",
        ("submodule", Some(_), "update") => v.starts_with('!'),
        ("trailer", Some(_), "command" | "cmd") | ("hook", Some(_), "command") => set,
        // 被包含的文件可能在工作区里，拉取之后内容就会变。
        ("include", None, "path") | ("includeif", Some(_), "path") => set,
        _ => false,
    }
}

fn include_path(from: &Path, v: &str) -> PathBuf {
    match v.strip_prefix("~/").and_then(|r| Some(dirs::home_dir()?.join(r))) {
        Some(p) => p,
        None => from.parent().unwrap_or(from).join(v),
    }
}

fn collect(file: &Path, depth: usize, out: &mut Vec<Risk>) {
    if !file.is_file() {
        return;
    }
    let Ok(bytes) = std::fs::read(file) else { return };
    for e in parse(&String::from_utf8_lossy(&bytes)) {
        if !is_risky(&e) {
            continue;
        }
        let key = [Some(e.section.as_str()), e.sub.as_deref(), Some(&e.key)].into_iter().flatten().collect::<Vec<_>>().join(".");
        let value = e.value.clone().unwrap_or_default();
        out.push(Risk { key, value: crate::util::mask_url_password(&value), file: file.to_path_buf() });
        // 条件包含不求值，一律当作生效。
        if e.section.starts_with("include") && depth < MAX_INCLUDE_DEPTH {
            collect(&include_path(file, value.trim()), depth + 1, out);
        }
    }
}

/// `gitdir:` 指向的目录。经文件系统解析而不做词法化简：`链接/..` 两种算法结果不同，必须与 git 看到的一致。
fn git_dirs(root: &Path) -> Vec<PathBuf> {
    let dot = root.join(".git");
    let linked = std::fs::read_to_string(&dot).ok().and_then(|s| s.strip_prefix("gitdir: ").map(|p| root.join(p.trim_end_matches(['\r', '\n']))));
    let mut out: Vec<PathBuf> = std::fs::canonicalize(linked.unwrap_or(dot)).into_iter().collect();
    // `.git` 无效时 git 会把目录自身当作裸仓库。
    if is_bare_layout(root) {
        out.extend(std::fs::canonicalize(root));
    }
    out
}

fn common_of(git: &Path) -> PathBuf {
    let shared = std::fs::read_to_string(git.join("commondir")).ok().and_then(|s| std::fs::canonicalize(git.join(s.trim_end_matches(['\r', '\n']))).ok());
    shared.unwrap_or_else(|| git.to_path_buf())
}

fn is_bare_layout(dir: &Path) -> bool {
    dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("refs").is_dir()
}

/// 目录是裸仓库，或 `.git` 指向的仓库标记为裸仓库。
pub fn is_bare(dir: &Path) -> bool {
    let marked = |g: &PathBuf| {
        let text = std::fs::read(common_of(g).join("config")).unwrap_or_default();
        let last = parse(&String::from_utf8_lossy(&text)).into_iter().rfind(|e| e.section == "core" && e.sub.is_none() && e.key == "bare");
        last.is_some_and(|e| e.value.is_none_or(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1")))
    };
    is_bare_layout(dir) || git_dirs(dir).iter().any(marked)
}

fn inspect(root: &Path) -> Vec<Risk> {
    let mut out = vec![];
    for g in git_dirs(root) {
        collect(&common_of(&g).join("config"), 0, &mut out);
        collect(&g.join("config.worktree"), 0, &mut out);
    }
    out
}

fn fingerprint(items: &[Risk]) -> String {
    let mut v: Vec<String> = items.iter().map(|i| format!("{}\0{}\0", i.key, i.value)).collect();
    v.sort();
    crate::util::sha1_hex(v.concat().as_bytes())
}

/// 同一仓库的各工作树共用一份记录。
fn store_key(root: &Path) -> String {
    let g = git_dirs(root);
    g.first().map(|g| common_of(g)).unwrap_or_else(|| root.to_path_buf()).to_string_lossy().into_owned()
}

type Trusted = BTreeMap<String, Vec<String>>;

#[derive(Default)]
struct Lock(Mutex<()>);

fn store(eng: &Engine) -> PathBuf {
    eng.data_dir.join("trusted.json")
}

fn load(eng: &Engine) -> Result<Trusted> {
    Ok(crate::util::read_json(&store(eng))?.unwrap_or_default())
}

pub fn accept(eng: &Engine, list: Vec<Accept>) -> Result<()> {
    let lock = eng.state.get::<Lock>();
    let _g = lock.0.lock();
    let mut t = load(eng)?;
    for a in list {
        // 记下用户看过的那一份；配置若在确认期间被改掉，指纹对不上，会再次询问。
        let v = t.entry(store_key(&a.root)).or_default();
        v.retain(|f| *f != a.fingerprint);
        v.insert(0, a.fingerprint);
        v.truncate(MAX_REMEMBERED);
    }
    crate::util::write_atomic(&store(eng), &serde_json::to_vec_pretty(&t)?)
}

/// 需要用户确认时返回详情；没有风险项、确认过、或已经打开着的仓库返回 None。
pub fn check(eng: &Engine, root: &Path) -> Option<Untrusted> {
    let items = inspect(root);
    if items.is_empty() || is_open(eng, root) {
        return None;
    }
    let fingerprint = fingerprint(&items);
    // 记录读不出来时按未确认处理，宁可再问一次。
    let known = load(eng).is_ok_and(|t| t.get(&store_key(root)).is_some_and(|v| v.contains(&fingerprint)));
    (!known).then(|| Untrusted { root: root.to_path_buf(), fingerprint, items })
}

/// 已打开的仓库一直在运行 git，中途改配置（安装钩子工具等）不必再问，下次打开时再确认。
pub fn is_open(eng: &Engine, root: &Path) -> bool {
    super::opened(eng).iter().any(|p| p.roots.read().iter().any(|r| r == root))
}

/// 检查 `root` 之内以 gitlink 登记的仓库：`git status` 会进入其中运行，它们却不一定被发现为根。
/// 只能在 `root` 自身通过检查之后调用。
pub async fn check_nested(eng: &Arc<Engine>, root: &Path) -> Result<Vec<Untrusted>> {
    let mut out = vec![];
    let mut queue = vec![root.to_path_buf()];
    while let Some(dir) = queue.pop() {
        let o = GitCmd::new(eng, &dir, "ls-files").args(["-s", "-z"]).silent().run().await?;
        for e in split_z(&o.stdout) {
            let Some(path) = e.strip_prefix("160000 ").and_then(|e| e.split_once('\t')).map(|e| e.1) else { continue };
            let Ok(p) = crate::util::join_repo_path(&dir, path) else { continue };
            if p.join(".git").symlink_metadata().is_err() {
                continue;
            }
            match check(eng, &p) {
                Some(u) => out.push(u),
                None => queue.push(p),
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(text: &str) -> Vec<String> {
        parse(text).iter().filter(|e| is_risky(e)).map(|e| format!("{}.{}={}", e.section, e.key, e.value.as_deref().unwrap_or("<none>"))).collect()
    }

    #[test]
    fn syntax_variants_cannot_hide_a_command() {
        assert_eq!(keys("[core] fsmonitor = x"), ["core.fsmonitor=x"]);
        assert_eq!(keys("\u{feff}[CORE]\r\n\tFSMonitor=\"a;b\" c # note\r\n"), ["core.fsmonitor=a;b c"]);
        assert_eq!(keys("[core]\n a = 1 \\\n 2\n sshCommand = 'x' \\\n y\n"), ["core.sshcommand='x'  y"]);
        assert_eq!(keys("[filter.x]\nclean=a\n[filter \"q\\\"]z\"]\nsmudge = b\n"), ["filter.clean=a", "filter.smudge=b"]);
        assert_eq!(keys("# [core]\n; x\n[diff]\nexternal = \"\\\"p q\\\" \"\n"), ["diff.external=\"p q\" "]);
    }

    #[test]
    fn harmless_values_are_ignored() {
        let ok = "[core]\nfsmonitor = true\nhooksPath =\npager\n[pager]\nlog = false\n[filter \"lfs\"]\nclean = git-lfs clean -- %f\nsmudge = git-lfs smudge -- %f\nprocess = git-lfs filter-process\nrequired = true\n\
            [credential]\nhelper = osxkeychain\nhelper = cache --timeout=300\nhelper =\n[remote \"o\"]\nurl = https://h/x\n[protocol \"file\"]\nallow = always\n[submodule \"s\"]\nupdate = rebase\n[merge]\ntool = x\n[user]\nname = a\n";
        assert_eq!(keys(ok), [""; 0]);
        let bad = "[filter \"lfs\"]\nprocess = git-lfs filter-process && x\n[credential \"https://h\"]\nhelper = /tmp/x\nhelper = !x\nhelper = \"store;x\"\n[protocol \"ext\"]\nallow = always\n[submodule \"s\"]\nupdate = !x\n[gpg \"ssh\"]\nprogram = x\n[merge \"m\"]\ndriver = x\n[pager]\nlog = x\n";
        assert_eq!(keys(bad).len(), 9);
    }
}
