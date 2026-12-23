//! git 命令执行层。所有 git 进程都必须经由 [`GitCmd`] 启动。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::platform::ProcessTree;
use crate::task;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::json;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

/// git 退出后，多久没有新输出就不再等管道关闭，以及最多等多久。
const DRAIN_QUIET: Duration = Duration::from_millis(300);
const DRAIN_LIMIT: Duration = Duration::from_secs(5);

/// 执行结果。`stdout` 保留原始字节，文件内容不可按 UTF-8 假设处理。
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl GitOutput {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    pub fn lines(&self) -> Vec<String> {
        self.text().lines().map(|s| s.to_string()).collect()
    }
    /// stdout 与 stderr 合并后的文本；git 会把很多提示写到 stdout，识别错误时用它。
    pub fn all_text(&self) -> String {
        let out = self.text();
        if out.trim().is_empty() {
            self.stderr.clone()
        } else if self.stderr.trim().is_empty() {
            out
        } else {
            format!("{}\n{}", self.stderr.trim_end(), out)
        }
    }
    pub fn to_error(&self, command: &str) -> RpcError {
        let msg = clean_error(&self.all_text());
        let msg = if msg.is_empty() { format!("git {command} exited with code {}", self.code) } else { msg };
        // 错误会直接显示在通知里，而 git 有些输出（如子模块地址）带着明文密码。
        let mask = crate::util::mask_url_password;
        RpcError::new("git", mask(&msg)).with(json!({
            "command": command,
            "exitCode": self.code,
            "stderr": mask(&self.stderr),
            "stdout": mask(&self.text()),
        }))
    }
}

/// 去掉 `error: ` / `fatal: ` 前缀与 hint 行，与 IDEA 通知里展示的错误文本一致。
pub fn clean_error(text: &str) -> String {
    text.lines()
        .filter(|l| !l.starts_with("hint:") && !is_progress_line(l))
        .map(|l| {
            for p in ["error: ", "fatal: ", "ERROR: "] {
                if let Some(r) = l.strip_prefix(p) {
                    return r;
                }
            }
            l
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

pub fn is_progress_line(l: &str) -> bool {
    const P: [&str; 12] = [
        "Counting objects",
        "Enumerating objects",
        "Compressing objects",
        "Writing objects",
        "Receiving objects",
        "Resolving deltas",
        "Finding sources",
        "Updating files",
        "Checking out files",
        "Expanding reachable commits",
        "Delta compression using up to",
        "starting fsmonitor-daemon in ",
    ];
    static PCT: Lazy<Regex> = Lazy::new(|| Regex::new(r":\s*\d{1,3}% \(\d+/\d+\)").unwrap());
    let t = l.strip_prefix("remote: ").unwrap_or(l);
    P.iter().any(|p| t.starts_with(p)) || PCT.is_match(t)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum EditorMode {
    /// 任何编辑器调用都立即成功且不改内容（避免卡在终端编辑器）。
    None,
    /// 交给应用内注册的编辑器处理器（见 helper.rs）。
    Handler,
}

/// git 命令构建器。
///
/// ```ignore
/// let out = GitCmd::new(eng, root, "log").args(["-1", "--format=%H"]).run_ok().await?;
/// ```
pub struct GitCmd {
    eng: Arc<Engine>,
    root: PathBuf,
    command: String,
    config: Vec<String>,
    args: Vec<OsString>,
    stdin: Option<Vec<u8>>,
    env: Vec<(String, OsString)>,
    silent: bool,
    auth: Option<String>,
    editor: EditorMode,
    editor_session: Option<String>,
}

impl GitCmd {
    pub fn new(eng: &Arc<Engine>, root: impl AsRef<Path>, command: &str) -> Self {
        Self {
            eng: eng.clone(),
            root: root.as_ref().to_path_buf(),
            command: command.to_string(),
            config: vec![],
            args: vec![],
            stdin: None,
            env: vec![],
            silent: false,
            auth: None,
            editor: EditorMode::None,
            editor_session: None,
        }
    }
    pub fn arg(mut self, a: impl Into<OsString>) -> Self {
        self.args.push(a.into());
        self
    }
    pub fn args<I, S>(mut self, it: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.args.extend(it.into_iter().map(Into::into));
        self
    }
    pub fn arg_if(self, cond: bool, a: impl Into<OsString>) -> Self {
        if cond { self.arg(a) } else { self }
    }
    /// 追加 `-c key=value`。
    pub fn config(mut self, kv: impl Into<String>) -> Self {
        self.config.push(kv.into());
        self
    }
    /// 追加 `-- path...`。路径均为相对仓库根、以 `/` 分隔。
    pub fn paths<I, S>(mut self, it: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.args.push("--".into());
        self.args.extend(it.into_iter().map(Into::into));
        self
    }
    pub fn stdin(mut self, data: impl Into<Vec<u8>>) -> Self {
        self.stdin = Some(data.into());
        self
    }
    pub fn env(mut self, k: &str, v: impl Into<OsString>) -> Self {
        self.env.push((k.into(), v.into()));
        self
    }
    /// 不在 Console 里回显（用于高频读取命令）。
    pub fn silent(mut self) -> Self {
        self.silent = true;
        self
    }
    /// 需要访问远程：注入 askpass 凭据处理与 `--progress` 友好的环境。
    /// 不要直接调用，由 `sync::net` 建立认证会话并负责重试。
    pub fn remote(mut self, auth_session: &str) -> Self {
        self.auth = Some(auth_session.into());
        self
    }
    /// 让 git 启动的编辑器回调到 `eng.helper` 中登记的会话。
    pub fn editor_session(mut self, session: impl Into<String>) -> Self {
        self.editor = EditorMode::Handler;
        self.editor_session = Some(session.into());
        self
    }

    fn build(&self) -> Result<Command> {
        let exe = self.eng.git_executable();
        let mut c = Command::new(&exe);
        c.current_dir(&self.root);
        c.args(["-c", "core.quotepath=false", "-c", "log.showSignature=false", "-c", "color.ui=false"]);
        if !self.eng.settings.get().git.use_credential_helper && self.command != "config" {
            c.args(["-c", "credential.helper="]);
        }
        if matches!(self.command.as_str(), "rebase" | "pull") && !self.args.iter().any(|a| a == "--abort") {
            // 用 0x01 作注释字符，避免以 # 开头的提交消息行被当作注释删掉。
            c.args(["-c", "core.commentChar=\u{1}"]);
        }
        if crate::gpg::may_sign(&self.command) && self.eng.helper.exe.is_file() {
            // 缺少 pinentry 时由应用询问口令，见 gpg.rs。
            c.arg("-c").arg(format!("gpg.program={}", self.eng.helper.exe.display()));
        }
        for kv in &self.config {
            c.arg("-c").arg(kv);
        }
        c.arg(&self.command);
        c.args(&self.args);
        if let Some(vars) = crate::platform::shell_env() {
            c.envs(vars.iter().map(|(k, v)| (k, v)));
        }
        // 解析依赖英文输出，强制英文 UTF-8 区域。
        c.env("LC_ALL", "en_US.UTF-8")
            .env("LANGUAGE", "en_US:en")
            .env("LANG", "en_US.UTF-8")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TRACE", "0")
            .env("GIT_TRACE_PERFORMANCE", "0")
            .env("GIT_TRACE_SETUP", "0")
            .env("GIT_TRACE_PACKET", "")
            .env("GIT_TRACE_PACK_ACCESS", "")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_MERGE_AUTOEDIT", "no")
            .env("GIT_PAGER", "cat")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE");
        self.eng.helper.apply_env(&mut c, self.auth.as_deref(), match self.editor {
            EditorMode::None => None,
            EditorMode::Handler => self.editor_session.as_deref(),
        });
        for (k, v) in &self.env {
            c.env(k, v);
        }
        c.stdin(if self.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        c.kill_on_drop(true);
        crate::platform::hide_console(&mut c);
        Ok(c)
    }

    /// 这条命令可能持有的锁文件；尚无仓库（init、clone）时为空。
    fn locks(&self) -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = [crate::base::git_dir(&self.root), crate::base::common_dir(&self.root)].into_iter().flatten().collect();
        dirs.dedup();
        dirs.iter().flat_map(|d| ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"].map(|n| d.join(n))).collect()
    }

    fn display(&self) -> String {
        let mut s = String::from("git");
        for kv in &self.config {
            s.push_str(" -c ");
            s.push_str(&quote(kv));
        }
        s.push(' ');
        s.push_str(&self.command);
        for a in &self.args {
            s.push(' ');
            s.push_str(&quote(&a.to_string_lossy()));
        }
        crate::util::mask_url_password(&s)
    }

    /// 运行并返回输出；非零退出码不视为错误。
    pub async fn run(self) -> Result<GitOutput> {
        self.run_streaming(|_| {}).await
    }

    /// 运行并要求退出码为 0，否则返回 `git` 错误。
    pub async fn run_ok(self) -> Result<GitOutput> {
        let name = self.command.clone();
        let out = self.run().await?;
        if out.ok() { Ok(out) } else { Err(out.to_error(&name)) }
    }

    /// 运行并逐行回调 stderr（进度按 `\r` 也切行）。
    pub async fn run_streaming(mut self, mut on_stderr: impl FnMut(&str) + Send) -> Result<GitOutput> {
        let ctx = task::current();
        // 签名时 gpg 或 ssh-keygen 可能要口令；会话须活到命令结束。
        let _signing = (self.auth.is_none() && crate::gpg::may_sign(&self.command)).then(|| {
            let s = crate::askpass::AuthSession::new(&self.eng, &self.root, false, &self.eng.secrets.batch(&ctx), None);
            self.auth = Some(s.id.clone());
            s
        });
        if ctx.cancel.is_cancelled() {
            return Err(RpcError::canceled());
        }
        if !self.silent {
            self.eng.console.command(&self.root, &self.display());
        }
        let mut child = self.build()?.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound && self.root.exists() {
                RpcError::new("gitNotFound", format!("Cannot run git: {e}"))
            } else {
                RpcError::from(e)
            }
        })?;
        let tree = ProcessTree::of(&child);
        let mut stdin = child.stdin.take();
        let data = self.stdin.clone();
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = BufReader::new(child.stderr.take().unwrap());

        let write = async move {
            if let (Some(mut w), Some(d)) = (stdin.take(), data) {
                let _ = w.write_all(&d).await;
                let _ = w.shutdown().await;
            }
        };
        // 放弃读取时要保留已读到的内容，因此缓冲区放在读取任务之外。
        let (mut out, mut err) = (Vec::new(), String::new());
        let received = AtomicU64::new(0);
        let read_out = async {
            loop {
                let n = stdout.read_buf(&mut out).await?;
                if n == 0 {
                    return Ok::<_, std::io::Error>(());
                }
                received.fetch_add(n as u64, Relaxed);
            }
        };
        let eng = self.eng.clone();
        let root = self.root.clone();
        let silent = self.silent;
        let task_id = ctx.id.clone();
        let read_err = async {
            let mut chunk = Vec::new();
            let mut progress = Progress::default();
            loop {
                chunk.clear();
                let n = read_until_cr_or_lf(&mut stderr, &mut chunk).await?;
                if n == 0 {
                    return Ok::<_, std::io::Error>(());
                }
                received.fetch_add(n as u64, Relaxed);
                let line = String::from_utf8_lossy(&chunk);
                let line = line.trim_end_matches(['\r', '\n']);
                if line.is_empty() {
                    continue;
                }
                on_stderr(line);
                if let Some(id) = &task_id {
                    if let Some((text, frac)) = progress.update(line) {
                        eng.emit("task.progress", json!({"taskId": id, "text": text, "fraction": frac}));
                    }
                }
                if !is_progress_line(line) {
                    err.push_str(line);
                    err.push('\n');
                    if !silent {
                        eng.console.output(&root, line, true);
                    }
                }
            }
        };
        let mut io = Box::pin(async { tokio::join!(write, read_out, read_err) });
        let mut done = None;
        let status = loop {
            tokio::select! {
                r = &mut io, if done.is_none() => done = Some(r),
                s = child.wait() => break s?,
                _ = ctx.cancel.cancelled() => {
                    drop(io);
                    tree.terminate(&mut child, &self.eng.helper.exe, &self.locks()).await;
                    return Err(RpcError::canceled());
                }
            }
        };
        // 钩子留下的后台进程会一直占着管道。git 自己的输出在它退出时已全部写入，
        // 因此读到不再有新数据即可，不必等管道关闭。
        let deadline = Instant::now() + DRAIN_LIMIT;
        while done.is_none() && Instant::now() < deadline {
            let before = received.load(Relaxed);
            done = tokio::time::timeout(DRAIN_QUIET, &mut io).await.ok();
            if done.is_none() && received.load(Relaxed) == before {
                break;
            }
        }
        drop(io);
        if let Some((_, o, e)) = done {
            o?;
            e?;
        }
        let output = GitOutput { code: status.code().unwrap_or(-1), stdout: out, stderr: err };
        if !self.silent {
            self.eng.console.finish(&self.root, &self.command, &output);
        }
        Ok(output)
    }
}

async fn read_until_cr_or_lf<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R, out: &mut Vec<u8>) -> std::io::Result<usize> {
    let mut total = 0;
    loop {
        let buf = r.fill_buf().await?;
        if buf.is_empty() {
            return Ok(total);
        }
        if let Some(i) = buf.iter().position(|b| *b == b'\n' || *b == b'\r') {
            out.extend_from_slice(&buf[..=i]);
            r.consume(i + 1);
            return Ok(total + i + 1);
        }
        let n = buf.len();
        out.extend_from_slice(buf);
        r.consume(n);
        total += n;
    }
}

/// 一次网络传输的总进度：各阶段按权重累加，与 IDEA 的 GitStandardProgressAnalyzer 一致。
#[derive(Default)]
struct Progress {
    phase: usize,
    last: f64,
}

impl Progress {
    /// 返回显示文字与总进度；不属于传输阶段的进度（检出文件等）按自身百分比返回。
    fn update(&mut self, line: &str) -> Option<(String, Option<f64>)> {
        const WEIGHTS: [f64; 4] = [0.05, 0.10, 0.80, 0.05];
        if let Some((n, m)) = line.trim().strip_prefix("Rebasing (").and_then(|r| r.strip_suffix(')')?.split_once('/')) {
            let (n, m) = (n.parse::<f64>().ok()?, m.parse::<f64>().ok()?);
            return Some((line.trim().to_string(), (m > 0.0).then(|| (n / m).min(1.0))));
        }
        let l = line.strip_prefix("remote: ").unwrap_or(line);
        let (head, rest) = l.split_once(": ")?;
        if !is_progress_line(line) && !rest.contains('%') {
            return None;
        }
        let number = rest.trim_start().split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse::<f64>().ok());
        let percent = number.filter(|_| rest.contains('%')).map(|n| (n / 100.0).min(1.0));
        let (phase, part) = match head {
            // 总数未知时只有计数。
            "Enumerating objects" | "Counting objects" => (0, percent.unwrap_or_else(|| (number.unwrap_or(0.0) / 5000.0).min(1.0))),
            "Compressing objects" => (1, percent?),
            "Receiving objects" | "Writing objects" => (2, percent?),
            "Resolving deltas" => (3, percent?),
            _ => return Some((head.to_string(), percent)),
        };
        self.phase = self.phase.max(phase);
        // 前面的阶段一律算作已完成；本端与远端的同名阶段会交替出现，因此总进度只增不减。
        let total = WEIGHTS[..phase].iter().sum::<f64>() + WEIGHTS[phase] * part;
        if phase == self.phase {
            self.last = self.last.max(total);
        }
        Some((head.to_string(), Some(self.last)))
    }
}

fn quote(s: &str) -> String {
    if s.is_empty() || s.chars().any(|c| c.is_whitespace() || c == '"') {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_is_weighted() {
        let mut p = Progress::default();
        let mut at = |l: &str| p.update(l).map(|(t, f)| (t, f.map(|f| (f * 1000.0).round() / 1000.0)));
        assert_eq!(at("fatal: not a git repository"), None);
        assert_eq!(at("Cloning into 'x'..."), None);
        assert_eq!(at("remote: Enumerating objects: 2500, done."), Some(("Enumerating objects".into(), Some(0.025))));
        assert_eq!(at("remote: Compressing objects: 100% (3/3), done."), Some(("Compressing objects".into(), Some(0.15))));
        assert_eq!(at("Receiving objects:  45% (45/100)"), Some(("Receiving objects".into(), Some(0.51))));
        assert_eq!(at("Counting objects: 100% (5/5)"), Some(("Counting objects".into(), Some(0.51))), "不回退");
        assert_eq!(at("Resolving deltas: 100% (9/9), done."), Some(("Resolving deltas".into(), Some(1.0))));
        assert_eq!(at("Rebasing (2/5)"), Some(("Rebasing (2/5)".into(), Some(0.4))));
        assert_eq!(at("Updating files:  50% (1/2)"), Some(("Updating files".into(), Some(0.5))));
    }

    #[test]
    fn errors_are_cleaned() {
        assert_eq!(clean_error("error: boom\nhint: try again\nfatal: end\n"), "boom\nend");
    }
}
