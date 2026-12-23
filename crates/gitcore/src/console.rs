//! Console 标签的数据源：保存最近的命令与输出，并实时推送 `console` 事件。
use crate::events::{AppEvent, EventSink};
use crate::git::GitOutput;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use std::collections::VecDeque;
use std::path::Path;

const LIMIT: usize = 5000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleLine {
    pub seq: u64,
    pub time: i64,
    pub root: String,
    /// "command" | "stdout" | "stderr"
    pub kind: String,
    pub text: String,
}

pub struct Console {
    sink: EventSink,
    state: Mutex<(u64, VecDeque<ConsoleLine>)>,
}

impl Console {
    pub fn new(sink: EventSink) -> Self {
        Self { sink, state: Mutex::new((0, VecDeque::new())) }
    }
    fn push(&self, root: &Path, kind: &str, text: &str) {
        let line = {
            let mut s = self.state.lock();
            s.0 += 1;
            let line = ConsoleLine {
                seq: s.0,
                time: crate::util::now_ms(),
                root: root.to_string_lossy().into_owned(),
                kind: kind.into(),
                text: crate::util::mask_url_password(text),
            };
            s.1.push_back(line.clone());
            if s.1.len() > LIMIT {
                s.1.pop_front();
            }
            line
        };
        (self.sink)(AppEvent { name: "console".into(), payload: json!(line) });
    }
    pub fn command(&self, root: &Path, text: &str) {
        self.push(root, "command", text);
    }
    pub fn output(&self, root: &Path, text: &str, err: bool) {
        self.push(root, if err { "stderr" } else { "stdout" }, text);
    }
    /// 写类命令的 stdout 也显示；读取类命令的输出太大，只显示失败时的内容。
    pub fn finish(&self, root: &Path, command: &str, out: &GitOutput) {
        const SHOW: [&str; 17] = [
            "commit", "merge", "rebase", "checkout", "switch", "pull", "push", "fetch", "stash", "reset", "revert",
            "cherry-pick", "branch", "tag", "clean", "worktree", "submodule",
        ];
        if !out.ok() || SHOW.contains(&command) {
            for l in out.text().lines().take(200) {
                self.push(root, "stdout", l);
            }
        }
    }
    pub fn snapshot(&self) -> Vec<ConsoleLine> {
        self.state.lock().1.iter().cloned().collect()
    }
    pub fn clear(&self) {
        self.state.lock().1.clear();
    }
}
