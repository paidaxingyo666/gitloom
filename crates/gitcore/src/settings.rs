//! 应用设置。新增字段必须有默认值；JSON 中未知字段会保留在 `ui` 里由前端自由使用。
use crate::error::Result;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

macro_rules! section {
    ($name:ident { $($(#[$m:meta])* $f:ident : $t:ty = $d:expr),* $(,)? }) => {
        #[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name { $($(#[$m])* pub $f: $t),* }
        impl Default for $name {
            fn default() -> Self { Self { $($f: $d),* } }
        }
    };
}

section!(GitSettings {
    /// 空字符串表示自动探测。
    executable: String = String::new(),
    /// "merge" | "rebase"
    update_method: String = "merge".into(),
    /// "stash" | "shelve"
    save_changes_policy: String = "shelve".into(),
    auto_update_if_push_rejected: bool = false,
    protected_branches: Vec<String> = vec!["master".into(), "main".into()],
    preview_push_on_commit_and_push: bool = true,
    preview_push_protected_only: bool = false,
    warn_about_crlf: bool = true,
    warn_about_detached_head: bool = true,
    warn_about_large_files: bool = true,
    large_file_limit_mb: u32 = 50,
    warn_about_bad_file_names: bool = true,
    /// 拣选已推送到受保护分支的提交时追加 "(cherry picked from commit ...)"。
    cherry_pick_add_suffix: bool = true,
    /// "none" | "all" | "followTags"
    push_tags: String = "none".into(),
    /// "" | "--prune-tags" | "--tags" | "--no-tags"
    fetch_tags_mode: String = String::new(),
    fetch_prune: bool = true,
    auto_fetch: bool = false,
    auto_fetch_interval_minutes: u32 = 20,
    run_hooks: bool = true,
    /// 同步操作多个仓库的同名分支。
    sync_branches: bool = true,
    combined_stashes_and_shelves: bool = false,
    staging_area_enabled: bool = false,
    /// IDEA 默认关闭并改用自己的密码库；本应用不保存密码，因此默认使用系统凭据助手。
    use_credential_helper: bool = true,
});

section!(CommitSettings {
    clear_initial_message: bool = false,
    force_non_empty_message: bool = false,
    subject_limit: u32 = 72,
    body_limit: u32 = 72,
    check_subject_limit: bool = true,
    check_body_limit: bool = true,
    check_blank_line: bool = true,
    /// 提交前检查。
    check_todo: bool = true,
    check_conflict_markers: bool = true,
    sign_off: bool = false,
    gpg_sign: bool = false,
    gpg_key: String = String::new(),
    recent_messages_limit: u32 = 25,
});

section!(ChangesSettings {
    changelists_enabled: bool = true,
    partial_changelists_enabled: bool = true,
    /// "ask" | "yes" | "no"
    delete_empty_inactive_list: String = "ask".into(),
    /// 拣选、还原遇到冲突时以提交消息新建变更列表并设为活动，提交后恢复。
    create_changelists_automatically: bool = false,
    show_ignored: bool = false,
    /// 本地更改默认平铺文件名并附灰色路径（IDEA 默认只按仓库分组）。
    group_by_directory: bool = false,
    group_by_repository: bool = true,
    /// 新文件创建时是否加入 git："ask" | "yes" | "no"
    add_unversioned: String = "ask".into(),
});

section!(DiffSettings {
    /// "default" | "trim" | "ignoreWhitespace" | "ignoreWhitespaceEmptyLines"
    ignore_policy: String = "default".into(),
    /// "words" | "lines" | "split" | "chars" | "none"
    highlight_policy: String = "words".into(),
    /// "side" | "unified"
    viewer: String = "side".into(),
    sync_scroll: bool = true,
    collapse_unchanged: bool = true,
    context_lines: u32 = 4,
    show_whitespaces: bool = false,
    show_line_numbers: bool = true,
    soft_wraps: bool = false,
    auto_apply_non_conflicted: bool = false,
    align_changes: bool = false,
    go_to_next_file: bool = true,
});

section!(LogSettings {
    show_ref_names: bool = false,
    compact_references: bool = true,
    labels_on_left: bool = false,
    show_commit_timestamp: bool = false,
    show_details: bool = true,
    show_diff_preview: bool = false,
    show_branches_panel: bool = true,
    show_long_edges: bool = false,
    show_changes_from_parents: bool = false,
    highlight_my_commits: bool = true,
    highlight_merge_commits: bool = true,
    highlight_current_branch: bool = true,
    highlight_cherry_picked: bool = true,
    /// "off" | "bek" | "linear"
    sort: String = "off".into(),
    columns: Vec<String> = vec!["subject".into(), "author".into(), "date".into()],
    /// 分支面板单击："navigate" | "filter" | "none"
    branch_click_action: String = "none".into(),
});

section!(AppearanceSettings {
    /// "system" | "dark" | "light"
    theme: String = "system".into(),
    /// "system" | "zh" | "en"
    language: String = "system".into(),
    ui_font_size: u32 = 13,
    editor_font: String = "JetBrains Mono".into(),
    editor_font_size: u32 = 13,
    /// 双击“Edit Source”时使用的外部编辑器命令模板，例如 `idea {file}:{line}`；空表示系统默认程序。
    external_editor: String = String::new(),
    compact_mode: bool = false,
    reopen_last_project: bool = true,
});

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub git: GitSettings,
    pub commit: CommitSettings,
    pub changes: ChangesSettings,
    pub diff: DiffSettings,
    pub log: LogSettings,
    pub appearance: AppearanceSettings,
    /// 前端自由使用：面板尺寸、折叠状态、“不再询问”等。
    pub ui: serde_json::Map<String, Value>,
}

pub struct SettingsStore {
    path: PathBuf,
    /// None 表示文件存在却没能读出来：暂按默认值运行，但不能写回。
    value: RwLock<Option<Settings>>,
}

impl SettingsStore {
    pub fn load(path: PathBuf) -> Self {
        let value = read(&path).ok();
        Self { path, value: RwLock::new(value) }
    }
    pub fn get(&self) -> Settings {
        self.value.read().clone().unwrap_or_default()
    }
    /// 启动时没能读出设置则再试一次，仍不行就报错，由界面告诉用户。
    pub fn read(&self) -> Result<Settings> {
        let mut w = self.value.write();
        if w.is_none() {
            *w = Some(read(&self.path)?);
        }
        Ok(w.clone().unwrap_or_default())
    }
    /// 深合并补丁（对象递归合并，其余类型整体替换；`ui` 中值为 null 的键会被删除）。
    pub fn patch(&self, patch: Value) -> Result<Settings> {
        self.read()?;
        let mut w = self.value.write();
        let mut cur = serde_json::to_value(&*w)?;
        merge(&mut cur, patch);
        let next: Settings = serde_json::from_value(cur)?;
        crate::util::write_atomic(&self.path, &serde_json::to_vec_pretty(&next)?)?;
        *w = Some(next.clone());
        Ok(next)
    }
}

fn read(path: &Path) -> Result<Settings> {
    Ok(crate::util::read_json(path)?.unwrap_or_default())
}

fn merge(a: &mut Value, b: Value) {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, v) in b {
                if v.is_null() {
                    a.remove(&k);
                } else {
                    let init = if v.is_object() { Value::Object(Default::default()) } else { Value::Null };
                    merge(a.entry(k).or_insert(init), v);
                }
            }
        }
        (a, b) => *a = b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn patch_merges_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("settings.json");
        let s = SettingsStore::load(p.clone());
        s.patch(json!({"git": {"updateMethod": "rebase"}, "ui": {"left": 300, "x": 1}})).unwrap();
        s.patch(json!({"ui": {"x": null}})).unwrap();
        let r = SettingsStore::load(p).get();
        assert_eq!(r.git.update_method, "rebase");
        assert_eq!(r.git.protected_branches, vec!["master", "main"]);
        assert_eq!(Value::Object(r.ui), json!({"left": 300}));
    }
}
