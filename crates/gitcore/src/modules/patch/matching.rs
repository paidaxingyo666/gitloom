//! 为补丁中的文件寻找工作区目标，对应 `MatchPatchPaths`。
use super::apply::weight_context;
use super::parse::Parsed;
use crate::engine::{Engine, Project};
use crate::error::Result;
use crate::git::GitCmd;
use crate::types::{FileId, FileStatus};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 参与内容比较的最大字节数。
const BIG_FILE: usize = 100_000;

#[derive(Debug, Clone)]
pub struct Target {
    pub file: FileId,
    pub strip: usize,
}

/// 项目内文件与目录的名字索引。
pub struct Index {
    base: PathBuf,
    roots: Vec<PathBuf>,
    files: HashMap<String, Vec<PathBuf>>,
    dirs: HashMap<String, HashSet<PathBuf>>,
}

pub fn parts(p: &str) -> Vec<String> {
    p.replace('\\', "/").split('/').filter(|s| !s.is_empty() && *s != ".").map(String::from).collect()
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// 从 `idx` 起向上比较目录名，返回匹配不上时的目录与剩余层数。
fn climb(parts: &[String], dir: &Path, idx: usize) -> Option<(PathBuf, usize)> {
    let mut dir = dir.to_path_buf();
    let mut left = idx;
    while left > 0 && name_of(&dir) == parts[left - 1] {
        dir = dir.parent()?.to_path_buf();
        left -= 1;
    }
    Some((dir, left))
}

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

impl Index {
    pub async fn load(eng: &Arc<Engine>, project: &Project) -> Result<Self> {
        let roots = project.roots.read().clone();
        let mut ix = Self { base: project.path.clone(), roots, files: HashMap::new(), dirs: HashMap::new() };
        for root in ix.roots.clone() {
            let out = GitCmd::new(eng, &root, "ls-files").args(["-z", "--cached", "--others", "--exclude-standard"]).silent().run_ok().await?;
            let mut seen = HashSet::new();
            ix.add_dir(&root);
            for f in crate::base::split_z(&out.stdout) {
                // 未跟踪的嵌套仓库以目录形式出现，冲突文件会重复出现。
                if f.is_empty() || f.ends_with('/') || !seen.insert(f.to_string()) {
                    continue;
                }
                let abs = f.split('/').fold(root.clone(), |p, s| p.join(s));
                let mut d = abs.parent();
                while let Some(p) = d.filter(|p| *p != root && ix.dirs.get(&name_of(p)).is_none_or(|s| !s.contains(*p))) {
                    ix.add_dir(p);
                    d = p.parent();
                }
                ix.files.entry(name_of(&abs)).or_default().push(abs);
            }
        }
        Ok(ix)
    }

    fn add_dir(&mut self, p: &Path) {
        self.dirs.entry(name_of(p)).or_default().insert(p.to_path_buf());
    }

    /// 绝对路径归属到最内层的仓库根。
    pub fn locate(&self, abs: &Path) -> Option<FileId> {
        let root = self.roots.iter().filter(|r| abs.starts_with(r) && abs != r.as_path()).max_by_key(|r| r.components().count())?;
        let rel: Vec<String> = abs.strip_prefix(root).ok()?.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
        Some(FileId { root: root.clone(), path: rel.join("/") })
    }

    pub fn find(&self, p: &Parsed) -> Option<Target> {
        let f = &p.file;
        if f.status != FileStatus::Added {
            // 非 git 补丁两侧名字可能不同（如 `x.orig` 与 `x`），依次尝试。
            for name in [&f.old_path, &f.new_path].into_iter().flatten().take(if f.status == FileStatus::Modified { 2 } else { 1 }) {
                if let Some(t) = self.existing(p, name) {
                    return Some(t);
                }
            }
            return None;
        }
        self.new_file(f.new_path.as_deref()?)
    }

    fn existing(&self, p: &Parsed, name: &str) -> Option<Target> {
        let parts = parts(name);
        let mut found: Vec<PathBuf> = self.files.get(parts.last()?).into_iter().flatten().filter(|p| p.symlink_metadata().is_ok()).cloned().collect();
        if parts[0] == ".." {
            let abs = normalize(&parts.iter().fold(self.base.clone(), |p, s| p.join(s)));
            if abs.is_file() && !found.contains(&abs) {
                found.push(abs);
            }
        }
        // (文件, 剥离后的基准目录, 剥离层数)
        let mut v: Vec<(PathBuf, PathBuf, usize)> = found
            .into_iter()
            .filter_map(|f| {
                let (dir, strip) = climb(&parts, f.parent()?, parts.len() - 1)?;
                Some((f, dir, strip))
            })
            .collect();
        if v.len() > 1 && v.iter().any(|c| c.2 == 0) {
            v.retain(|c| c.2 == 0);
        }
        let best = if v.len() <= 1 {
            0
        } else if p.file.binary || p.is_special() {
            let ups = parts.iter().take_while(|s| *s == "..").count();
            let up_base = normalize(&(0..ups).fold(self.base.clone(), |p, _| p.join("..")));
            v.iter().position(|c| c.2 == ups && c.1 == up_base).unwrap_or_else(|| (0..v.len()).min_by_key(|i| v[*i].2).unwrap_or(0))
        } else {
            let score: Vec<usize> = v.iter().map(|c| matching_lines(&c.0, p)).collect();
            let max = score.iter().copied().max().unwrap_or(0);
            let top: Vec<usize> = (0..v.len()).filter(|i| score[*i] == max).collect();
            // 得分相同时优先项目根目录下的，再优先剥离层数最少的。
            top.iter().copied().find(|i| v[*i].1 == self.base).or_else(|| top.iter().copied().min_by_key(|i| v[*i].2)).unwrap_or(0)
        };
        let (file, _, strip) = v.into_iter().nth(best)?;
        Some(Target { file: self.locate(&file)?, strip })
    }

    /// 新文件没有同名文件可参照，改为匹配其所在目录。
    fn new_file(&self, name: &str) -> Option<Target> {
        let parts = parts(name);
        parts.last()?;
        let mut best: Option<(PathBuf, usize)> = None;
        let mut unique = true;
        for i in (0..parts.len() - 1).rev() {
            for d in self.dirs.get(&parts[i]).into_iter().flatten() {
                let Some(m) = climb(&parts, d, i + 1).filter(|m| m.1 < i) else { continue };
                let better = |a: &(PathBuf, usize), b: &(PathBuf, usize)| a.1 < b.1 || (a.1 == b.1 && a.0 == self.base);
                match &best {
                    Some(b) if !better(&m, b) => unique &= m.0 == b.0 || better(b, &m),
                    _ => (best, unique) = (Some(m), true),
                }
            }
        }
        let (dir, strip) = best.filter(|_| unique).unwrap_or_else(|| (self.base.clone(), 0));
        let abs = normalize(&parts[strip..].iter().fold(dir, |p, s| p.join(s)));
        // 项目目录本身不在仓库里时，单仓库项目按仓库根解释路径。
        let fallback = || (self.roots.len() == 1 && parts[0] != "..").then(|| FileId { root: self.roots[0].clone(), path: parts.join("/") });
        match self.locate(&abs) {
            Some(file) => Some(Target { file, strip }),
            None => Some(Target { file: fallback()?, strip: 0 }),
        }
    }
}

fn matching_lines(file: &Path, p: &Parsed) -> usize {
    use std::io::Read;
    let mut bytes = vec![];
    let ok = std::fs::File::open(file).and_then(|f| f.take(BIG_FILE as u64).read_to_end(&mut bytes));
    if ok.is_err() {
        return 0;
    }
    weight_context(&crate::util::decode_text(&bytes).text, &p.file.hunks)
}
