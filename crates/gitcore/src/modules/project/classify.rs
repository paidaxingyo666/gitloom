//! 把监听到的路径归类为仓库变化类别（规格 08 §18 的表）。纯函数，便于测试。
use crate::types::RepoChangeKind;

/// git 目录内一个路径的归类结果。
#[derive(Debug, Clone, PartialEq)]
pub enum GitChange {
    Kind(RepoChangeKind),
    /// 某个引用变化；是否为当前分支由刷新时对照 HEAD 判断。
    Ref(String),
    /// 引用以整体方式存储（reftable），分不清是哪个，按 HEAD 也变了处理。
    AllRefs,
    /// 影响忽略规则或检出范围，工作区需整体重查。
    Rules,
}

/// `rel` 为相对 git 目录、以 `/` 分隔的路径。
/// `own`：该目录是本工作树自己的 git 目录；`common`：是多工作树共享的 git 目录。普通仓库两者都为真。
pub fn git_path(rel: &str, own: bool, common: bool) -> Option<GitChange> {
    use GitChange::*;
    use RepoChangeKind::*;
    if rel.is_empty() || rel.ends_with(".lock") {
        return None;
    }
    let top = rel.split('/').next().unwrap_or(rel);
    if own {
        match top {
            "HEAD" => return Some(Kind(Head)),
            "index" | "ORIG_HEAD" | "COMMIT_EDITMSG" => return Some(Kind(Index)),
            "rebase-merge" | "rebase-apply" | "sequencer" | "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" | "MERGE_MSG" | "BISECT_LOG" => {
                return Some(Kind(State))
            }
            "config.worktree" => return Some(Kind(Config)),
            "info" if rel == "info/sparse-checkout" => return Some(Rules),
            _ => {}
        }
    }
    if common {
        match top {
            "refs" if rel == "refs/stash" => return Some(Kind(Stash)),
            "refs" => return Some(Ref(rel.into())),
            "packed-refs" | "shallow" => return Some(Kind(Refs)),
            "reftable" => return Some(AllRefs),
            "config" => return Some(Kind(Config)),
            "logs" => return (rel == "logs/refs/stash").then_some(Kind(Stash)),
            "info" if matches!(rel, "info/exclude" | "info/attributes") => return Some(Rules),
            // 主工作树切换分支会影响工作树列表。
            "HEAD" if !own => return Some(Kind(Refs)),
            "worktrees" => {
                let rest: Vec<&str> = rel.split('/').skip(1).collect();
                let relevant = matches!(rest[..], [] | [_] | [_, "HEAD" | "gitdir" | "locked"]);
                return relevant.then_some(Kind(Refs));
            }
            // 子模块的检出提交变化体现为父仓库工作区改动。
            "modules" => return rel.ends_with("/HEAD").then_some(Kind(Worktree)),
            _ => {}
        }
    }
    None
}

/// 这些文件决定其他文件是否被忽略、如何转换，变化后工作区需整体重查。
pub fn is_rules_file(rel: &str) -> bool {
    matches!(rel.rsplit('/').next(), Some(".gitignore" | ".gitattributes"))
}

/// 自身之外的所有上级目录：`a/b/c` → `a`, `a/b`。
pub fn parents(rel: &str) -> impl Iterator<Item = &str> {
    rel.match_indices('/').map(move |(i, _)| &rel[..i])
}

#[cfg(test)]
mod tests {
    use super::*;
    use GitChange::*;
    use RepoChangeKind::*;

    #[test]
    fn main_repository_paths() {
        let c = |p| git_path(p, true, true);
        assert_eq!(c("HEAD"), Some(Kind(Head)));
        assert_eq!(c("index"), Some(Kind(Index)));
        assert_eq!(c("index.lock"), None);
        assert_eq!(c("refs/heads/特性/x"), Some(Ref("refs/heads/特性/x".into())));
        assert_eq!(c("refs/heads/x.lock"), None);
        assert_eq!(c("refs/stash"), Some(Kind(Stash)));
        assert_eq!(c("logs/refs/stash"), Some(Kind(Stash)));
        assert_eq!(c("logs/HEAD"), None);
        assert_eq!(c("objects/ab/cdef"), None);
        assert_eq!(c("packed-refs"), Some(Kind(Refs)));
        assert_eq!(c("reftable/0x1.ref"), Some(AllRefs));
        assert_eq!(c("rebase-merge/done"), Some(Kind(State)));
        assert_eq!(c("MERGE_HEAD"), Some(Kind(State)));
        assert_eq!(c("config"), Some(Kind(Config)));
        assert_eq!(c("info/exclude"), Some(Rules));
        assert_eq!(c("worktrees/w/HEAD"), Some(Kind(Refs)));
        assert_eq!(c("worktrees/w/index"), None);
        assert_eq!(c("modules/sub/HEAD"), Some(Kind(Worktree)));
        assert_eq!(c("modules/sub/index"), None);
        assert_eq!(c("FETCH_HEAD"), None);
        assert_eq!(c(""), None);
    }

    #[test]
    fn linked_worktree_separates_own_and_common() {
        assert_eq!(git_path("HEAD", true, false), Some(Kind(Head)));
        assert_eq!(git_path("refs/bisect/bad", true, false), None);
        assert_eq!(git_path("index", false, true), None);
        assert_eq!(git_path("HEAD", false, true), Some(Kind(Refs)));
        assert_eq!(git_path("MERGE_HEAD", false, true), None);
        assert_eq!(git_path("refs/tags/v1", false, true), Some(Ref("refs/tags/v1".into())));
    }

    #[test]
    fn helpers() {
        assert_eq!(parents("a/b/c").collect::<Vec<_>>(), ["a", "a/b"]);
        assert!(is_rules_file("sub/.gitignore") && !is_rules_file("x.gitignore"));
    }
}
