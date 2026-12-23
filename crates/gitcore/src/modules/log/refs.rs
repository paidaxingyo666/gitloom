//! 引用快照与两种次序：图布局次序（决定谁在最左）与标签显示次序。
use crate::base;
use crate::engine::Engine;
use crate::error::Result;
use crate::git::GitCmd;
use crate::types::Person;
use serde::Serialize;
use std::cmp::Ordering;
use std::path::Path;
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RefKind {
    Head,
    Local,
    Remote,
    Tag,
}

#[derive(Clone, PartialEq, Debug)]
pub struct RefInfo {
    pub kind: RefKind,
    /// 短名，如 main、origin/main、v1.0。
    pub name: String,
    /// 指向的提交。
    pub hash: String,
    pub current: bool,
}

impl RefInfo {
    pub fn is_branch(&self) -> bool {
        self.kind != RefKind::Tag
    }
    pub fn full_name(&self) -> String {
        match self.kind {
            RefKind::Head => "HEAD".into(),
            RefKind::Local => format!("refs/heads/{}", self.name),
            RefKind::Remote => format!("refs/remotes/{}", self.name),
            RefKind::Tag => format!("refs/tags/{}", self.name),
        }
    }
    fn is_main(&self) -> bool {
        match self.kind {
            RefKind::Local => matches!(self.name.as_str(), "master" | "main"),
            RefKind::Remote => matches!(self.name.as_str(), "origin/master" | "origin/main"),
            _ => false,
        }
    }
    /// 图布局次序：远程分支永远比本地分支靠左，当前分支没有特权。
    fn layout_rank(&self) -> u8 {
        match (self.kind, self.is_main()) {
            (RefKind::Remote, true) => 0,
            (RefKind::Remote, false) => 1,
            (RefKind::Local, true) => 2,
            (RefKind::Local, false) => 3,
            (RefKind::Tag, _) => 4,
            (RefKind::Head, _) => 5,
        }
    }
    fn label_rank(&self) -> u8 {
        match (self.kind, self.is_main()) {
            (RefKind::Head, _) => 0,
            (RefKind::Local, _) if self.current => 1,
            (RefKind::Local, true) => 2,
            (RefKind::Remote, true) => 3,
            (RefKind::Local, false) => 4,
            (RefKind::Remote, false) => 5,
            (RefKind::Tag, _) => 6,
        }
    }
    pub fn layout_cmp(&self, o: &Self) -> Ordering {
        self.layout_rank().cmp(&o.layout_rank()).then_with(|| natural_cmp(&self.name, &o.name))
    }
    pub fn label_cmp(&self, o: &Self) -> Ordering {
        self.label_rank().cmp(&o.label_rank()).then_with(|| natural_cmp(&self.name, &o.name))
    }
}

/// 自然序：大小写不敏感，数字段按数值比较；整体相等时再区分大小写。
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a, b);
    loop {
        let (Some(cx), Some(cy)) = (x.chars().next(), y.chars().next()) else {
            return x.len().cmp(&y.len()).then_with(|| a.cmp(b));
        };
        if cx.is_ascii_digit() && cy.is_ascii_digit() {
            let split = |s: &str| s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
            let ((dx, rx), (dy, ry)) = (x.split_at(split(x)), y.split_at(split(y)));
            let (tx, ty) = (dx.trim_start_matches('0'), dy.trim_start_matches('0'));
            let o = tx.len().cmp(&ty.len()).then_with(|| tx.cmp(ty)).then_with(|| dx.len().cmp(&dy.len()));
            if o != Ordering::Equal {
                return o;
            }
            (x, y) = (rx, ry);
        } else {
            let o = cx.to_lowercase().cmp(cy.to_lowercase());
            if o != Ordering::Equal {
                return o;
            }
            (x, y) = (&x[cx.len_utf8()..], &y[cy.len_utf8()..]);
        }
    }
}

/// 与 Java `String.hashCode` 一致，颜色因此与 IDEA 相同。
pub fn java_hash(s: &str) -> i32 {
    s.encode_utf16().fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(c as i32))
}

/// 某仓库引用与影响历史读取的状态；相等即认为历史没有变化。
#[derive(Clone, PartialEq, Debug)]
pub struct RefsSnapshot {
    pub refs: Vec<RefInfo>,
    pub head: Option<String>,
    /// 浅克隆边界与 replace 引用：变化时已有提交的父会改变，必须全量重读。
    pub grafts: Vec<u8>,
    pub user: Person,
}

impl RefsSnapshot {
    pub async fn read(eng: &Arc<Engine>, root: &Path) -> Result<Self> {
        let fmt = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)";
        let list = GitCmd::new(eng, root, "for-each-ref").arg(fmt).args(["refs/heads", "refs/remotes", "refs/tags", "refs/replace"]).silent().run_ok();
        let user = GitCmd::new(eng, root, "config").args(["-z", "--get-regexp", r"^user\.(name|email)$"]).silent().run();
        let (list, user, branch) = tokio::join!(list, user, base::current_branch(eng, root));
        let (list, branch) = (list?, branch?);
        let mut refs = vec![];
        let mut grafts = std::fs::read(base::common_dir(root)?.join("shallow")).unwrap_or_default();
        for l in list.stdout.split(|b| *b == b'\n') {
            let f: Vec<String> = l.split(|b| *b == 0).map(|s| String::from_utf8_lossy(s).into_owned()).collect();
            let [full, oid, kind, peeled, peeled_kind, symref] = f.as_slice() else { continue };
            if let Some(n) = full.strip_prefix("refs/replace/") {
                grafts.extend(format!("{n} {oid}\n").bytes());
                continue;
            }
            let (kind_, name) = if let Some(n) = full.strip_prefix("refs/heads/") {
                (RefKind::Local, n)
            } else if let Some(n) = full.strip_prefix("refs/remotes/") {
                // origin/HEAD 只是 origin 默认分支的别名。
                if !symref.is_empty() {
                    continue;
                }
                (RefKind::Remote, n)
            } else if let Some(n) = full.strip_prefix("refs/tags/") {
                (RefKind::Tag, n)
            } else {
                continue;
            };
            let hash = match (kind.as_str(), peeled_kind.as_str()) {
                ("commit", _) => oid.clone(),
                ("tag", "commit") => peeled.clone(),
                // 旧版 git 对嵌套标签只剥一层。
                ("tag", "tag") => match base::rev_parse(eng, root, full).await? {
                    Some(h) => h,
                    None => continue,
                },
                _ => continue,
            };
            refs.push(RefInfo { current: kind_ == RefKind::Local && branch.as_deref() == Some(name), kind: kind_, name: name.into(), hash });
        }
        let head = match &branch {
            Some(b) => match refs.iter().find(|r| r.current) {
                Some(r) => Some(r.hash.clone()),
                // 大小写不敏感的文件系统上 HEAD 里的分支名大小写可能与引用不同。
                None => base::rev_parse(eng, root, &format!("refs/heads/{b}")).await?,
            },
            None => base::head(eng, root).await?,
        };
        if let Some(h) = &head {
            refs.push(RefInfo { kind: RefKind::Head, name: "HEAD".into(), hash: h.clone(), current: false });
        }
        let mut person = Person { name: String::new(), email: String::new() };
        for e in base::split_z(&user?.stdout) {
            if let Some((k, v)) = e.split_once('\n') {
                *(if k == "user.name" { &mut person.name } else { &mut person.email }) = v.trim().to_string();
            }
        }
        Ok(Self { refs, head, grafts, user: person })
    }

    /// 去重后的起点提交。
    pub fn tips(&self, with_tags: bool) -> Vec<&str> {
        let mut v: Vec<&str> = self.refs.iter().filter(|r| with_tags || r.is_branch()).map(|r| r.hash.as_str()).collect();
        v.sort_unstable();
        v.dedup();
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(kind: RefKind, name: &str) -> RefInfo {
        RefInfo { kind, name: name.into(), hash: String::new(), current: false }
    }

    /// 期望值取自 IDEA 的 GitBranchComparatorTest。
    #[test]
    fn layout_order() {
        use RefKind::*;
        let first = |v: &[(RefKind, &str)]| v.iter().map(|(k, n)| r(*k, n)).min_by(|a, b| a.layout_cmp(b)).unwrap().name;
        assert_eq!(first(&[(Local, "feature"), (Remote, "origin/139"), (Local, "139")]), "origin/139");
        assert_eq!(first(&[(Remote, "origin/139"), (Local, "master"), (Local, "139"), (Remote, "origin/master"), (Remote, "origin/135")]), "origin/master");
        assert_eq!(first(&[(Tag, "v1"), (Local, "feature")]), "feature");
        assert_eq!(first(&[(Tag, "v1"), (Head, "HEAD")]), "v1");
        assert_eq!(first(&[(Local, "feature"), (Local, "master")]), "master");
        assert_eq!(first(&[(Tag, "v1"), (Local, "feature"), (Tag, "v2")]), "feature");
        assert_eq!(first(&[(Local, "zoo"), (Local, "feature")]), "feature");
        assert_eq!(first(&[(Remote, "origin/feature"), (Remote, "origin/zoo"), (Local, "zoo")]), "origin/feature");
        assert_eq!(first(&[(Local, "feature"), (Head, "HEAD")]), "feature");
        assert_eq!(first(&[(Local, "zz"), (Local, "main")]), "main");
        assert_eq!(first(&[(Remote, "origin/z"), (Remote, "origin/main"), (Remote, "a/main")]), "origin/main");
    }

    #[test]
    fn label_order() {
        use RefKind::*;
        let mut v = vec![r(Tag, "v10"), r(Tag, "v9"), r(Remote, "origin/x"), r(Local, "b"), r(Remote, "origin/main"), r(Local, "main"), r(Head, "HEAD")];
        v[3].current = true;
        v.push(r(Local, "a"));
        v.sort_by(|a, b| a.label_cmp(b));
        assert_eq!(v.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(), ["HEAD", "b", "main", "origin/main", "a", "origin/x", "v9", "v10"]);
    }

    #[test]
    fn natural() {
        let mut v = vec!["a10", "a9", "B1", "a010", "中2", "中10", "a", "A"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["A", "a", "a9", "a10", "a010", "B1", "中2", "中10"]);
        assert_eq!(java_hash("origin/master"), "origin/master".bytes().fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(c as i32)));
        assert_eq!(java_hash("hello"), 99162322);
    }
}
