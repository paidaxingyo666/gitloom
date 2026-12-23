//! 提交面板需要的仓库信息：身份、模板、待用消息、hook、可修正的提交。
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::git::GitCmd;
use crate::types::Person;
use crate::util::decode_text;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 一次读出的 git 配置，键为小写的 `section.name`（子节保持原样）。
pub struct Config(HashMap<String, String>);

impl Config {
    pub async fn read(eng: &Arc<Engine>, root: &Path) -> Result<Self> {
        let o = GitCmd::new(eng, root, "config").args(["--list", "-z"]).silent().run_ok().await?;
        let mut m = HashMap::new();
        for e in crate::base::split_z(&o.stdout) {
            let (k, v) = e.split_once('\n').unwrap_or((e.as_str(), "true"));
            m.insert(k.to_string(), v.to_string());
        }
        Ok(Self(m))
    }
    pub fn get(&self, k: &str) -> Option<&str> {
        self.0.get(k).map(|s| s.as_str())
    }
    pub fn is_true(&self, k: &str) -> bool {
        self.get(k).map(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1")).unwrap_or(false)
    }
    pub fn identity(&self) -> Option<Person> {
        let f = |k| self.get(k).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        Some(Person { name: f("user.name")?, email: f("user.email")? })
    }
    fn decode(&self, b: &[u8]) -> String {
        let enc = self.get("i18n.commitencoding").and_then(|e| encoding_rs::Encoding::for_label(e.as_bytes()));
        match enc {
            Some(e) if e != encoding_rs::UTF_8 => e.decode(b).0.replace("\r\n", "\n"),
            _ => decode_text(b).text,
        }
    }
    /// `commit.template` 的内容；文件不存在或为空白时忽略。
    pub fn template(&self, root: &Path) -> Option<String> {
        let t = self.get("commit.template")?;
        if t.is_empty() || t.ends_with('/') {
            return None;
        }
        let p = match t.strip_prefix("~/") {
            Some(r) => dirs::home_dir()?.join(r),
            None => root.join(t),
        };
        let s = self.decode(&std::fs::read(p).ok()?);
        (!s.trim().is_empty()).then_some(s)
    }
    /// 合并、squash、cherry-pick、revert 留下的消息。
    pub fn pending_message(&self, root: &Path) -> Option<String> {
        let g = crate::base::git_dir(root).ok()?;
        let read = |n: &str| std::fs::read(g.join(n)).map(|b| self.decode(&b)).unwrap_or_default();
        let merge = g.join("MERGE_MSG").exists();
        let squash = read("SQUASH_MSG");
        if !merge && squash.is_empty() {
            return None;
        }
        let text = squash + &read("MERGE_MSG");
        // 变基时注释字符被设成 \x01，显示前换回用户配置的字符。
        let comment = self.get("core.commentchar").filter(|c| *c != "auto").unwrap_or("#").to_string();
        let mut out = String::new();
        for l in text.split_inclusive('\n') {
            match l.strip_prefix('\u{1}') {
                Some(r) => {
                    out.push_str(&comment);
                    out.push_str(r);
                }
                None => out.push_str(l),
            }
        }
        (!out.trim().is_empty()).then_some(out)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LastCommit {
    hash: String,
    message: String,
    author: Person,
    merge: bool,
    pushed_to_protected: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RootInfo {
    root: PathBuf,
    identity: Option<Person>,
    template: Option<String>,
    pending_message: Option<String>,
    gpg_sign_configured: bool,
    has_hooks: bool,
    last_commit: Option<LastCommit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preparation {
    roots: Vec<RootInfo>,
    known_authors: Vec<Person>,
}

pub async fn prepare(eng: &Arc<Engine>, p: &Arc<Project>, used_authors: Vec<Person>) -> Result<Preparation> {
    let roots = p.roots.read().clone();
    let mut out = Preparation { roots: vec![], known_authors: used_authors };
    for root in &roots {
        let cfg = Config::read(eng, root).await?;
        out.roots.push(RootInfo {
            root: root.clone(),
            identity: cfg.identity(),
            template: cfg.template(root),
            pending_message: cfg.pending_message(root),
            gpg_sign_configured: cfg.is_true("commit.gpgsign"),
            has_hooks: has_hooks(eng, root).await?,
            last_commit: last_commit(eng, root).await?,
        });
        let log = GitCmd::new(eng, root, "log").args(["-n", "2000", "--format=%an%x00%ae%x00"]).silent().run().await?;
        if log.ok() {
            let text = log.text();
            let mut it = text.split('\0');
            while let (Some(n), Some(e)) = (it.next(), it.next()) {
                let a = Person { name: n.trim_start_matches(['\r', '\n']).to_string(), email: e.to_string() };
                if !a.name.is_empty() && !out.known_authors.contains(&a) {
                    out.known_authors.push(a);
                }
            }
        }
    }
    Ok(out)
}

async fn has_hooks(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let o = GitCmd::new(eng, root, "rev-parse").args(["--git-path", "hooks"]).silent().run_ok().await?;
    let text = o.text();
    let dir = text.trim_end_matches(['\r', '\n']);
    let dir = match dir.strip_prefix("~/") {
        Some(r) => dirs::home_dir().unwrap_or_default().join(r),
        None => root.join(dir),
    };
    Ok(["pre-commit", "commit-msg", "prepare-commit-msg", "post-commit"].iter().any(|n| runnable(&dir.join(n))))
}

fn runnable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.is_file() && m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    m.is_file()
}

async fn last_commit(eng: &Arc<Engine>, root: &Path) -> Result<Option<LastCommit>> {
    if crate::base::head(eng, root).await?.is_none() {
        return Ok(None);
    }
    let o = GitCmd::new(eng, root, "log").args(["-1", "--encoding=UTF-8", "--format=%H%x00%P%x00%an%x00%ae%x00%B%x00"]).silent().run_ok().await?;
    let text = o.text();
    let f: Vec<&str> = text.split('\0').collect();
    if f.len() < 5 {
        return Ok(None);
    }
    Ok(Some(LastCommit {
        hash: f[0].into(),
        merge: f[1].contains(' '),
        author: Person { name: f[2].into(), email: f[3].into() },
        message: f[4].trim_end_matches('\n').into(),
        pushed_to_protected: pushed_to_protected(eng, root).await?,
    }))
}

async fn pushed_to_protected(eng: &Arc<Engine>, root: &Path) -> Result<bool> {
    let remotes = GitCmd::new(eng, root, "remote").silent().run_ok().await?.lines();
    if remotes.is_empty() {
        return Ok(false);
    }
    let o = GitCmd::new(eng, root, "for-each-ref").args(["--contains=HEAD", "--format=%(refname)", "refs/remotes"]).silent().run_ok().await?;
    Ok(o.lines().iter().filter_map(|l| l.strip_prefix("refs/remotes/")).any(|full| {
        let short = remotes.iter().filter_map(|r| full.strip_prefix(r.as_str())?.strip_prefix('/')).min_by_key(|s| s.len());
        short.map(|b| b != "HEAD" && crate::base::is_protected(eng, b)).unwrap_or(false)
    }))
}
