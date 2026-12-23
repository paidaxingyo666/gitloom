//! 解析 git / ssh 的凭据提示，转成前端对话框，并在内存里做会话级缓存。
//!
//! 每条远程命令对应一个 [`AuthSession`]，编号经环境变量传给 helper 再带回来，因此能知道是哪条命令在提问；
//! 同一任务里的命令共用一个 [`Batch`]：一次只弹一个框，取消一个等于取消全部，刚输入的凭据直接复用。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::git::GitCmd;
use crate::task::TaskCtx;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Weak};

static USER: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Username for '(.+)'").unwrap());
static PASS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Password for '(.+)'").unwrap());
static PHRASE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^Enter passphrase for (?:key )?'?(.+?)'?:?$").unwrap());
/// 由 gpg.rs 提出，不是外部程序的提示。
const GPG: &str = "Enter passphrase for GPG key ";
static PIN: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^Enter PIN for '?(.+?)'?:?$").unwrap());
static SSH_PASS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^\(?(.+?)\)?(?:'s)? password:").unwrap());

#[derive(Debug, PartialEq)]
pub enum Prompt {
    Username { url: String },
    Password { url: String, user: Option<String> },
    Passphrase { key: String },
    GpgPassphrase { key: String },
    Pin { token: String },
    SshPassword { target: String },
    Confirm { text: String },
    Other { text: String },
}

pub fn parse_prompt(p: &str) -> Prompt {
    let p = p.trim();
    if let Some(c) = USER.captures(p) {
        return Prompt::Username { url: c[1].to_string() };
    }
    if let Some(c) = PASS.captures(p) {
        // git 把用户名拼进 URL：https://user@host
        let full = &c[1];
        if let Some((scheme, rest)) = full.split_once("://") {
            if let Some((user, host)) = rest.rsplit_once('@') {
                return Prompt::Password { url: format!("{scheme}://{host}"), user: Some(user.to_string()) };
            }
        }
        return Prompt::Password { url: full.to_string(), user: None };
    }
    if p.contains("(yes/no") || p.contains("Are you sure you want to continue connecting") {
        return Prompt::Confirm { text: p.to_string() };
    }
    if let Some(key) = p.strip_prefix(GPG) {
        return Prompt::GpgPassphrase { key: key.to_string() };
    }
    if let Some(c) = PHRASE.captures(p) {
        return Prompt::Passphrase { key: c[1].trim().to_string() };
    }
    if let Some(c) = PIN.captures(p) {
        return Prompt::Pin { token: c[1].trim().to_string() };
    }
    if let Some(c) = SSH_PASS.captures(p) {
        return Prompt::SshPassword { target: c[1].to_string() };
    }
    Prompt::Other { text: p.to_string() }
}

#[derive(Clone, PartialEq)]
struct Login {
    user: String,
    password: String,
}

/// 只存在于内存，退出应用即丢弃。
#[derive(Default)]
struct Known {
    /// 键为 git 提示中的地址。
    http: Mutex<HashMap<String, Login>>,
    /// 键为“种类\n对象”，例如密钥口令。
    ssh: Mutex<HashMap<String, String>>,
}

/// 同一任务里的远程命令共用的状态。
#[derive(Default)]
pub struct Batch {
    known: Known,
    hosts: Mutex<HashMap<String, bool>>,
    /// 持有者正在提问。
    gate: tokio::sync::Mutex<()>,
    canceled: AtomicBool,
    use_helper: AtomicBool,
}

impl Batch {
    pub fn canceled(&self) -> bool {
        self.canceled.load(SeqCst)
    }
}

#[derive(Default)]
pub struct SecretCache {
    /// 用户勾选了“记住”且用过一次没有失败的凭据。
    remembered: Known,
    sessions: Mutex<HashMap<String, Weak<AuthSession>>>,
    batches: Mutex<HashMap<String, Weak<Batch>>>,
}

impl SecretCache {
    /// 当前任务的批次；没有任务编号的调用各成一批。
    pub fn batch(&self, ctx: &TaskCtx) -> Arc<Batch> {
        let Some(id) = &ctx.id else { return Arc::default() };
        let mut all = self.batches.lock();
        all.retain(|_, b| b.strong_count() > 0);
        if let Some(b) = all.get(id).and_then(Weak::upgrade) {
            return b;
        }
        let b = Arc::<Batch>::default();
        all.insert(id.clone(), Arc::downgrade(&b));
        b
    }
}

/// 一条远程命令的认证过程。
pub struct AuthSession {
    pub id: String,
    /// 取消提问时用它立即结束命令，不等 git / ssh 自己放弃。
    pub ctx: TaskCtx,
    root: PathBuf,
    silent: bool,
    /// 上一次尝试使用的用户名；有值说明这是认证失败后的重试。
    retry: Option<String>,
    batch: Arc<Batch>,
    asked: AtomicBool,
    canceled: AtomicBool,
    use_helper: AtomicBool,
    http: Mutex<Option<(String, Login, bool)>>,
    ssh: Mutex<HashSet<String>>,
}

impl AuthSession {
    pub fn new(eng: &Arc<Engine>, root: &Path, silent: bool, batch: &Arc<Batch>, retry: Option<String>) -> Arc<Self> {
        let ctx = crate::task::current();
        let s = Arc::new(Self {
            id: crate::util::random_id(),
            ctx: TaskCtx { id: ctx.id, cancel: ctx.cancel.child_token() },
            root: root.to_path_buf(),
            silent,
            retry,
            batch: batch.clone(),
            asked: Default::default(),
            canceled: Default::default(),
            use_helper: Default::default(),
            http: Default::default(),
            ssh: Default::default(),
        });
        let mut all = eng.secrets.sessions.lock();
        all.retain(|_, s| s.strong_count() > 0);
        all.insert(s.id.clone(), Arc::downgrade(&s));
        s
    }

    /// 命令确实索取过 HTTP 凭据，而不是由凭据助手直接提供。
    pub fn asked(&self) -> bool {
        self.asked.load(SeqCst)
    }
    pub fn canceled(&self) -> bool {
        self.canceled.load(SeqCst)
    }
    pub fn use_helper(&self) -> bool {
        self.use_helper.load(SeqCst)
    }
    pub fn username(&self) -> Option<String> {
        self.http.lock().as_ref().map(|h| h.1.user.clone())
    }

    /// 命令结束且不是认证失败：按用户的选择记住。
    pub fn succeeded(&self, eng: &Engine) {
        if let Some((url, login, true)) = &*self.http.lock() {
            eng.secrets.remembered.http.lock().insert(url.clone(), login.clone());
        }
    }

    /// 清掉本次用过的凭据；其他主机的不受影响。
    pub fn failed(&self, eng: &Engine) {
        for k in [&eng.secrets.remembered, &self.batch.known] {
            if let Some((url, login, _)) = &*self.http.lock() {
                let mut m = k.http.lock();
                if m.get(url) == Some(login) {
                    m.remove(url);
                }
            }
            for key in &*self.ssh.lock() {
                k.ssh.lock().remove(key);
            }
        }
    }

    fn stop(&self) {
        self.ctx.cancel.cancel();
    }

    async fn ask(&self, eng: &Arc<Engine>, kind: &str, payload: Value) -> Result<Value> {
        if self.silent {
            return Err(RpcError::canceled());
        }
        let r = eng.interact(kind, payload).await;
        // 任务本身被取消时整条链都会结束，不必再标记。
        if r.is_err() {
            self.batch.canceled.store(true, SeqCst);
            self.canceled.store(true, SeqCst);
            self.stop();
        }
        r
    }

    /// 等到轮到自己提问；期间批次可能已被取消，或改用了凭据助手。
    async fn turn(&self) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        let g = self.batch.gate.lock().await;
        if self.batch.canceled() {
            self.canceled.store(true, SeqCst);
        } else if self.batch.use_helper.load(SeqCst) {
            self.use_helper.store(true, SeqCst);
        } else {
            return Ok(g);
        }
        self.stop();
        Err(RpcError::canceled())
    }

    fn known_login(&self, eng: &Engine, url: &str, user: Option<&str>) -> Option<(Login, bool)> {
        let find = |k: &Known| k.http.lock().get(url).filter(|l| user.is_none_or(|u| u == l.user)).cloned();
        find(&eng.secrets.remembered).map(|l| (l, true)).or_else(|| find(&self.batch.known).map(|l| (l, false)))
    }

    async fn login(&self, eng: &Arc<Engine>, url: &str, user: Option<&str>) -> Result<Login> {
        self.asked.store(true, SeqCst);
        let _g = self.turn().await?;
        if let Some((l, remember)) = self.known_login(eng, url, user) {
            *self.http.lock() = Some((url.into(), l.clone(), remember));
            return Ok(l);
        }
        // 静默模式不必为界面查询配置。
        let helper = if self.silent { None } else { self.helper(eng, url).await };
        let v = self.ask(eng, "credentials", json!({"url": url, "username": user, "lastUsername": self.retry, "failed": self.retry.is_some(), "helper": helper})).await?;
        if v["useHelper"] == true {
            let next = eng.settings.patch(json!({"git": {"useCredentialHelper": true}}))?;
            eng.emit("settings.changed", serde_json::to_value(next)?);
            self.batch.use_helper.store(true, SeqCst);
            self.use_helper.store(true, SeqCst);
            self.stop();
            return Err(RpcError::canceled());
        }
        let l = Login { user: user.map(str::to_string).unwrap_or_else(|| field(&v, "username")), password: field(&v, "password") };
        self.batch.known.http.lock().insert(url.into(), l.clone());
        *self.http.lock() = Some((url.into(), l.clone(), v["remember"] == true));
        Ok(l)
    }

    /// "active"：git 会自己把凭据交给助手保存；"available"：已配置，但应用设置为不使用。
    async fn helper(&self, eng: &Arc<Engine>, url: &str) -> Option<&'static str> {
        let o = GitCmd::new(eng, &self.root, "config").args(["--get-urlmatch", "credential.helper", url]).silent().run().await.ok()?;
        (o.ok() && !o.text().trim().is_empty()).then(|| if eng.settings.get().git.use_credential_helper { "active" } else { "available" })
    }

    async fn secret(&self, eng: &Arc<Engine>, kind: &str, of: &str, mut payload: Value) -> Result<String> {
        let key = format!("{kind}\n{of}");
        let _g = self.turn().await?;
        // 同一条命令里再次询问同一对象，说明刚才给的不对。
        let again = !self.ssh.lock().insert(key.clone());
        let caches = [&eng.secrets.remembered, &self.batch.known];
        for k in caches {
            if again {
                k.ssh.lock().remove(&key);
            } else if let Some(v) = k.ssh.lock().get(&key) {
                return Ok(v.clone());
            }
        }
        payload["failed"] = json!(again);
        let v = self.ask(eng, kind, payload).await?;
        let value = field(&v, "value");
        self.batch.known.ssh.lock().insert(key.clone(), value.clone());
        if v["remember"] == true {
            eng.secrets.remembered.ssh.lock().insert(key, value.clone());
        }
        Ok(value)
    }
}

fn field(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or_default().to_string()
}

pub async fn answer(eng: &Arc<Engine>, session: &str, prompt: &str) -> Result<String> {
    let s = eng.secrets.sessions.lock().get(session).and_then(Weak::upgrade).ok_or_else(|| RpcError::internal("unknown auth session"))?;
    // 命令被取消时对话框要一起关闭，因此沿用命令自己的任务上下文。
    crate::task::scope(s.ctx.clone(), respond(eng, &s, prompt)).await
}

async fn respond(eng: &Arc<Engine>, s: &AuthSession, prompt: &str) -> Result<String> {
    match parse_prompt(prompt) {
        Prompt::Username { url } => Ok(s.login(eng, &url, None).await?.user),
        Prompt::Password { url, user } => {
            // 密码已随用户名一起填好。
            let ready = s.http.lock().as_ref().filter(|(u, l, _)| *u == url && user.as_ref().is_none_or(|n| *n == l.user)).map(|h| h.1.password.clone());
            match ready {
                Some(p) => Ok(p),
                None => Ok(s.login(eng, &url, user.as_deref()).await?.password),
            }
        }
        Prompt::Passphrase { key } => s.secret(eng, "passphrase", &key, json!({"key": key})).await,
        Prompt::GpgPassphrase { key } => s.secret(eng, "passphrase", &key, json!({"key": key, "gpg": true})).await,
        Prompt::SshPassword { target } => s.secret(eng, "sshPassword", &target, json!({"target": target})).await,
        Prompt::Pin { token } => {
            let _g = s.turn().await?;
            Ok(field(&s.ask(eng, "secret", json!({"text": prompt.trim(), "pin": token})).await?, "value"))
        }
        Prompt::Confirm { text } => {
            let _g = s.turn().await?;
            let known = s.batch.hosts.lock().get(&text).copied();
            let accept = match known {
                Some(a) => a,
                None => s.ask(eng, "hostKey", json!({"text": text})).await?["accept"] == true,
            };
            s.batch.hosts.lock().insert(text, accept);
            Ok(if accept { "yes" } else { "no" }.into())
        }
        Prompt::Other { text } => {
            let _g = s.turn().await?;
            Ok(field(&s.ask(eng, "secret", json!({"text": text})).await?, "value"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts() {
        assert_eq!(parse_prompt("Username for 'https://github.com': "), Prompt::Username { url: "https://github.com".into() });
        assert_eq!(
            parse_prompt("Password for 'https://bob@github.com': "),
            Prompt::Password { url: "https://github.com".into(), user: Some("bob".into()) }
        );
        assert_eq!(parse_prompt("Enter passphrase for key '/Users/a/.ssh/id_rsa': "), Prompt::Passphrase { key: "/Users/a/.ssh/id_rsa".into() });
        assert_eq!(parse_prompt("Enter passphrase for /Users/a/.ssh/id_rsa: "), Prompt::Passphrase { key: "/Users/a/.ssh/id_rsa".into() });
        assert_eq!(parse_prompt("Enter passphrase for key '/o'neil's/k:1:2': "), Prompt::Passphrase { key: "/o'neil's/k:1:2".into() });
        assert_eq!(parse_prompt("Enter passphrase for key 'C:\\Users\\a\\.ssh\\id_rsa': "), Prompt::Passphrase { key: "C:\\Users\\a\\.ssh\\id_rsa".into() });
        assert_eq!(parse_prompt("Enter PIN for 'YubiKey PIV': "), Prompt::Pin { token: "YubiKey PIV".into() });
        assert_eq!(parse_prompt("git@host.com's password: "), Prompt::SshPassword { target: "git@host.com".into() });
        assert_eq!(parse_prompt("(git@host.com) Password: "), Prompt::SshPassword { target: "git@host.com".into() });
        assert!(matches!(parse_prompt("(git@host.com) Verification code: "), Prompt::Other { .. }));
        assert!(matches!(parse_prompt("The authenticity of host...\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "), Prompt::Confirm { .. }));
    }
}
