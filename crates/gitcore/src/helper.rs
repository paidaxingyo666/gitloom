//! git 回调应用的通道：GIT_ASKPASS / SSH_ASKPASS / GIT_EDITOR / GIT_SEQUENCE_EDITOR。
//!
//! 应用可执行文件自身兼任 helper：git 启动它时，[`maybe_run_helper`] 在 GUI 初始化之前
//! 识别出 helper 模式，通过 127.0.0.1 上带随机令牌的一次性 TCP 连接把请求转给主进程。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::Command;

const ENV_ADDR: &str = "GITLOOM_HELPER_ADDR";
const ENV_TOKEN: &str = "GITLOOM_HELPER_TOKEN";
const ENV_SESSION: &str = "GITLOOM_HELPER_SESSION";
const ENV_ASKPASS: &str = "GITLOOM_ASKPASS";
/// 认证会话编号；与编辑器会话分开，因为同一条命令可能两者都用。
const ENV_AUTH: &str = "GITLOOM_HELPER_AUTH";
const EDITOR_FLAG: &str = "--gitloom-editor";
/// 仅 Windows：代主进程中断另一个控制台里的 git，见 `platform::interrupt_console`。
pub const INTERRUPT_FLAG: &str = "--gitloom-interrupt";

#[derive(Serialize, Deserialize, Debug)]
struct Request {
    token: String,
    kind: String,
    session: String,
    /// askpass 的提示语，或编辑器要打开的文件绝对路径。
    value: String,
}
#[derive(Serialize, Deserialize, Debug)]
struct Response {
    ok: bool,
    value: String,
}

pub type EditorFuture = Pin<Box<dyn Future<Output = Result<()>> + Send>>;
/// 编辑器会话处理器：收到待编辑文件路径，改写文件后返回 Ok；返回 Err 等同编辑器失败退出。
pub type EditorHandler = Arc<dyn Fn(PathBuf) -> EditorFuture + Send + Sync>;

pub struct Helper {
    pub(crate) exe: PathBuf,
    token: String,
    addr: OnceCell<String>,
    editors: Mutex<HashMap<String, EditorHandler>>,
}

/// 编辑器会话句柄，析构时自动注销。
pub struct EditorSession {
    id: String,
    eng: Arc<Engine>,
}
impl EditorSession {
    pub fn id(&self) -> &str {
        &self.id
    }
}
impl Drop for EditorSession {
    fn drop(&mut self) {
        self.eng.helper.editors.lock().remove(&self.id);
    }
}

impl Helper {
    pub fn new(exe: PathBuf) -> Self {
        let token = format!("{}{}", crate::util::random_id(), crate::util::random_id());
        Self { exe, token, addr: OnceCell::new(), editors: Mutex::new(HashMap::new()) }
    }

    pub fn register_editor(eng: &Arc<Engine>, handler: EditorHandler) -> EditorSession {
        let id = crate::util::random_id();
        eng.helper.editors.lock().insert(id.clone(), handler);
        EditorSession { id, eng: eng.clone() }
    }

    pub async fn start(eng: &Arc<Engine>) -> Result<()> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let _ = eng.helper.addr.set(listener.local_addr()?.to_string());
        let weak = Arc::downgrade(eng);
        tokio::spawn(async move {
            while let Ok((sock, _)) = listener.accept().await {
                let Some(eng) = weak.upgrade() else { break };
                tokio::spawn(async move {
                    let (r, mut w) = sock.into_split();
                    let mut line = String::new();
                    let mut r = tokio::io::BufReader::new(r);
                    if r.read_line(&mut line).await.is_err() {
                        return;
                    }
                    let resp = match serde_json::from_str::<Request>(&line) {
                        Ok(q) if q.token == eng.helper.token => handle(&eng, q).await,
                        _ => Response { ok: false, value: String::new() },
                    };
                    let mut out = serde_json::to_string(&resp).unwrap_or_default();
                    out.push('\n');
                    let _ = w.write_all(out.as_bytes()).await;
                });
            }
        });
        Ok(())
    }

    pub fn apply_env(&self, c: &mut Command, auth_session: Option<&str>, editor_session: Option<&str>) {
        if let Some(p) = crate::platform::augmented_path() {
            c.env("PATH", p);
        }
        let Some(addr) = self.addr.get() else {
            c.env("GIT_EDITOR", ":").env("GIT_SEQUENCE_EDITOR", ":");
            return;
        };
        c.env(ENV_ADDR, addr).env(ENV_TOKEN, &self.token);
        match editor_session {
            Some(s) => {
                // git 用 sh 解析编辑器命令，Windows 下反斜杠会被吞掉，统一用正斜杠并加引号。
                let exe = self.exe.to_string_lossy().replace('\\', "/");
                let cmd = format!("\"{}\" {EDITOR_FLAG}", exe.replace('"', "\\\"").replace('$', "\\$").replace('`', "\\`"));
                c.env(ENV_SESSION, s).env("GIT_EDITOR", &cmd).env("GIT_SEQUENCE_EDITOR", &cmd);
            }
            None => {
                c.env("GIT_EDITOR", ":").env("GIT_SEQUENCE_EDITOR", ":");
            }
        }
        if let Some(auth) = auth_session {
            c.env(ENV_ASKPASS, "1")
                .env(ENV_AUTH, auth)
                .env("GIT_ASKPASS", &self.exe)
                .env("SSH_ASKPASS", &self.exe)
                .env("SSH_ASKPASS_REQUIRE", "force");
            if std::env::var_os("DISPLAY").is_none() {
                c.env("DISPLAY", ":0");
            }
        }
    }
}

async fn handle(eng: &Arc<Engine>, q: Request) -> Response {
    let res: Result<String> = match q.kind.as_str() {
        "askpass" => crate::askpass::answer(eng, &q.session, &q.value).await,
        "editor" => {
            let h = eng.helper.editors.lock().get(&q.session).cloned();
            match h {
                Some(h) => h(PathBuf::from(&q.value)).await.map(|_| String::new()),
                None => Err(RpcError::internal("unknown editor session")),
            }
        }
        _ => Err(RpcError::invalid("unknown helper request")),
    };
    match res {
        Ok(value) => Response { ok: true, value },
        Err(_) => Response { ok: false, value: String::new() },
    }
}

/// 必须在 `main` 最开头调用。若当前进程是被 git 作为 helper 启动的，处理后直接退出。
pub fn maybe_run_helper() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|a| a == INTERRUPT_FLAG) {
        let sent = args.get(2).and_then(|p| p.parse().ok()).is_some_and(crate::platform::interrupt_console);
        std::process::exit(if sent { 0 } else { 1 });
    }
    if crate::gpg::is_gpg_call(&args) {
        std::process::exit(crate::gpg::main(&args, |prompt| request("askpass", ENV_AUTH, prompt.into())));
    }
    let editor = args.get(1).map(|a| a == EDITOR_FLAG).unwrap_or(false);
    let askpass = std::env::var_os(ENV_ASKPASS).is_some();
    if !editor && !askpass {
        return;
    }
    let value = if editor {
        let p = args.get(2).cloned().unwrap_or_default();
        // git 可能传相对路径（相对当前工作目录）。
        std::path::absolute(&p).map(|a| a.to_string_lossy().into_owned()).unwrap_or(p)
    } else {
        args.get(1).cloned().unwrap_or_default()
    };
    let answer = if editor { request("editor", ENV_SESSION, value) } else { request("askpass", ENV_AUTH, value) };
    let Some(text) = answer else { std::process::exit(1) };
    if !editor {
        let mut o = std::io::stdout();
        let _ = o.write_all(text.as_bytes());
        let _ = o.write_all(b"\n");
        let _ = o.flush();
    }
    std::process::exit(0)
}

/// 向主进程请求一次；被取消或联系不上时为 None。
fn request(kind: &str, session: &str, value: String) -> Option<String> {
    let req = Request { token: std::env::var(ENV_TOKEN).ok()?, kind: kind.into(), session: std::env::var(session).unwrap_or_default(), value };
    let mut s = std::net::TcpStream::connect(std::env::var(ENV_ADDR).ok()?).ok()?;
    let mut line = serde_json::to_string(&req).ok()?;
    line.push('\n');
    s.write_all(line.as_bytes()).ok()?;
    let mut out = String::new();
    std::io::BufReader::new(s).read_line(&mut out).ok()?;
    let r: Response = serde_json::from_str(&out).ok()?;
    r.ok.then_some(r.value)
}
