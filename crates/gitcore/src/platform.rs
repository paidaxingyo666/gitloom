//! 平台差异集中处：进程窗口、进程树终止、git 可执行文件探测、数据目录。
use once_cell::sync::OnceCell;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::process::{Child, Command};

#[cfg(windows)]
pub fn hide_console(c: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    c.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
pub fn hide_console(c: &mut Command) {
    // 独立进程组，取消时能连同 ssh / hook 子进程一起结束。
    c.process_group(0);
}

/// 给 git 自行收尾（删除 index.lock、临时文件）的时间，超过后强杀。
const GRACE: Duration = Duration::from_secs(3);

/// 一条命令及其全部后代（ssh、钩子、过滤器……）。
///
/// 取消分两步：先发中断信号让 git 自己清理，超时再强杀整棵树。强杀来不及清理锁文件，
/// 残留的 index.lock 会让之后所有写操作失败，因此强杀前先查明哪些锁正由这棵树打开着，
/// 确认进程都已结束后只删除这些。仅凭锁文件存在不能断定归属，它可能属于终端里的另一个 git。
pub struct ProcessTree {
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<win::Job>,
}

impl ProcessTree {
    /// 紧跟在启动之后调用。
    pub fn of(child: &Child) -> Self {
        Self {
            pid: child.id(),
            #[cfg(windows)]
            job: child.raw_handle().and_then(win::Job::with),
        }
    }

    /// `helper` 是应用自身的可执行文件；`locks` 为该命令可能创建的锁文件。
    pub async fn terminate(&self, child: &mut Child, helper: &Path, locks: &[PathBuf]) {
        // 取消与正常结束几乎同时发生时，进程可能已被回收，编号不再可靠。
        if child.id().is_none() {
            return;
        }
        if self.interrupt(helper).await && tokio::time::timeout(GRACE, self.exited(child)).await.is_ok() {
            return;
        }
        let mut held = vec![];
        for l in locks.iter().filter(|l| l.exists()) {
            if self.holds(l).await {
                held.push(l);
            }
        }
        self.kill().await;
        let _ = child.kill().await;
        if !held.is_empty() && tokio::time::timeout(GRACE, self.gone()).await.is_ok() {
            for l in held {
                let _ = std::fs::remove_file(l);
            }
        }
    }
}

#[cfg(unix)]
impl ProcessTree {
    fn group(&self) -> String {
        format!("-{}", self.pid.unwrap_or_default())
    }
    async fn signal(&self, signal: &str) -> bool {
        self.pid.is_some() && Command::new("/bin/kill").args([signal, "--", &self.group()]).output().await.is_ok_and(|o| o.status.success())
    }
    async fn interrupt(&self, _: &Path) -> bool {
        self.signal("-INT").await
    }
    async fn exited(&self, child: &mut Child) {
        let _ = child.wait().await;
    }
    async fn kill(&self) {
        self.signal("-KILL").await;
    }
    async fn gone(&self) {
        while self.signal("-0").await {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    /// 本进程组中是否有进程打开着该文件。
    async fn holds(&self, file: &Path) -> bool {
        let Some(pid) = self.pid else { return false };
        let exe = ["/usr/sbin/lsof", "/usr/bin/lsof"].into_iter().find(|p| Path::new(p).is_file()).unwrap_or("lsof");
        let mut c = Command::new(exe);
        c.args(["-w", "-t", "-a", "-g", &pid.to_string(), "--"]).arg(file).kill_on_drop(true);
        matches!(tokio::time::timeout(Duration::from_secs(5), c.output()).await, Ok(Ok(o)) if !o.stdout.trim_ascii().is_empty())
    }
}

#[cfg(windows)]
impl ProcessTree {
    /// 本程序是没有控制台的 GUI 进程，不能直接向子进程的隐藏控制台发事件；借助另一个自身实例附加过去再发。
    async fn interrupt(&self, helper: &Path) -> bool {
        let Some(pid) = self.pid else { return false };
        let mut c = Command::new(helper);
        c.args([crate::helper::INTERRUPT_FLAG, &pid.to_string()]).kill_on_drop(true);
        c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        hide_console(&mut c);
        matches!(tokio::time::timeout(Duration::from_secs(2), c.status()).await, Ok(Ok(s)) if s.success())
    }
    async fn exited(&self, child: &mut Child) {
        let _ = child.wait().await;
        // PATH 里的 git.exe 通常只是包装器，它退出不代表真正的 git 已经收尾。
        if self.job.is_some() {
            self.gone().await;
        }
    }
    async fn kill(&self) {
        // 作业对象在进程启动之后才附加，极短时间内创建的子进程可能漏掉，所以两种办法都用。
        if let Some(pid) = self.pid {
            let mut k = Command::new("taskkill");
            k.args(["/T", "/F", "/PID", &pid.to_string()]);
            hide_console(&mut k);
            let _ = k.output().await;
        }
        if let Some(j) = &self.job {
            j.terminate();
        }
    }
    async fn gone(&self) {
        // 没有作业对象就无法确认，保持等待直到调用处超时。
        while self.job.as_ref().is_none_or(|j| !j.is_empty()) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    async fn holds(&self, file: &Path) -> bool {
        self.job.as_ref().is_some_and(|j| win::users_of(file).into_iter().any(|p| j.contains(p)))
    }
}

/// 向 `pid` 所在控制台的全部进程发送 Ctrl+C。只在独立的 helper 进程里调用，它会改变自身的控制台。
///
/// 用 Ctrl+C 而不是 Ctrl+Break：git 只为 SIGINT 等信号注册了清理函数，Ctrl+Break 对应的 SIGBREAK
/// 没有处理函数，进程会被直接结束并留下锁。每条命令都有自己的隐藏控制台（CREATE_NO_WINDOW），不会波及其他命令；
/// 也因此不能给子进程加 CREATE_NEW_PROCESS_GROUP，那会使它忽略 Ctrl+C。
#[cfg(windows)]
pub fn interrupt_console(pid: u32) -> bool {
    use windows_sys::Win32::System::Console::*;
    unsafe {
        FreeConsole();
        if AttachConsole(pid) == 0 {
            return false;
        }
        SetConsoleCtrlHandler(None, 1);
        let sent = GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) != 0;
        // 事件是异步投递的，附加期间保持控制台存活。
        std::thread::sleep(Duration::from_millis(100));
        sent
    }
}
#[cfg(not(windows))]
pub fn interrupt_console(_: u32) -> bool {
    false
}

/// “忽略 Ctrl+C”会从启动本程序的进程继承而来，并继续传给 git，使取消只能强杀；启动时恢复默认。
pub fn allow_interrupt() {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0);
    }
}

#[cfg(windows)]
mod win {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::Path;
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::JobObjects::*;
    use windows_sys::Win32::System::RestartManager::*;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    /// 只用来跟踪后代；没有设置随句柄关闭而结束，钩子启动的后台进程不受影响。
    pub struct Job(OwnedHandle);

    impl Job {
        pub fn with(process: RawHandle) -> Option<Self> {
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return None;
                }
                let job = Self(OwnedHandle::from_raw_handle(h));
                (AssignProcessToJobObject(h, process) != 0).then_some(job)
            }
        }
        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
        pub fn is_empty(&self) -> bool {
            unsafe {
                let mut i: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                let size = std::mem::size_of_val(&i) as u32;
                let ok = QueryInformationJobObject(self.0.as_raw_handle(), JobObjectBasicAccountingInformation, (&raw mut i).cast(), size, std::ptr::null_mut());
                ok != 0 && i.ActiveProcesses == 0
            }
        }
        pub fn contains(&self, pid: u32) -> bool {
            unsafe {
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if h.is_null() {
                    return false;
                }
                let p = OwnedHandle::from_raw_handle(h);
                let mut inside = 0;
                IsProcessInJob(p.as_raw_handle(), self.0.as_raw_handle(), &mut inside) != 0 && inside != 0
            }
        }
    }

    /// 正打开着该文件的进程（重启管理器）。
    pub fn users_of(file: &Path) -> Vec<u32> {
        let name: Vec<u16> = file.as_os_str().encode_wide().chain([0]).collect();
        let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
        let mut session = 0;
        let mut out: Vec<RM_PROCESS_INFO> = vec![];
        unsafe {
            if RmStartSession(&mut session, 0, key.as_mut_ptr()) != ERROR_SUCCESS {
                return vec![];
            }
            if RmRegisterResources(session, 1, &name.as_ptr(), 0, std::ptr::null(), 0, std::ptr::null()) == ERROR_SUCCESS {
                // 首次调用只为得到数量；期间数量可能变化，最多重试几次。
                for _ in 0..4 {
                    let (mut needed, mut count, mut reasons) = (0, out.len() as u32, 0);
                    match RmGetList(session, &mut needed, &mut count, out.as_mut_ptr(), &mut reasons) {
                        ERROR_MORE_DATA => out = vec![std::mem::zeroed(); needed as usize + 4],
                        ERROR_SUCCESS => {
                            out.truncate(count as usize);
                            break;
                        }
                        _ => {
                            out.clear();
                            break;
                        }
                    }
                }
            }
            RmEndSession(session);
        }
        out.iter().map(|p| p.Process.dwProcessId).collect()
    }
}

type ShellEnv = Vec<(OsString, OsString)>;
static SHELL_ENV: OnceCell<ShellEnv> = OnceCell::new();

/// 登录 shell 的环境；尚未载入或不需要时为 None。
pub fn shell_env() -> Option<&'static ShellEnv> {
    SHELL_ENV.get()
}

/// 从访达启动时进程没有用户在 shell 配置里设置的变量（PATH、SSH_AUTH_SOCK、代理等），
/// 钩子、gpg、git-lfs 会因此失败。读取一次登录 shell 的环境供 git 子进程使用。
#[cfg(target_os = "macos")]
pub async fn load_shell_env() {
    // 从终端启动时已经继承了完整环境。
    if std::env::var_os("TERM").is_some() || SHELL_ENV.get().is_some() {
        return;
    }
    let shell = std::env::var_os("SHELL").filter(|s| Path::new(s).is_file()).unwrap_or_else(|| "/bin/zsh".into());
    let mut c = Command::new(shell);
    // 标记之前可能有 shell 启动脚本自己打印的内容。
    c.args(["-l", "-i", "-c", &format!("printf '%s\\0' {ENV_MARK}; /usr/bin/env -0")]);
    if let Some(h) = dirs::home_dir() {
        c.current_dir(h);
    }
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    hide_console(&mut c);
    if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(10), c.output()).await {
        if let Some(vars) = parse_shell_env(&o.stdout) {
            let _ = SHELL_ENV.set(vars);
        }
    }
}

#[cfg(unix)]
const ENV_MARK: &str = "__GITLOOM_ENV__";

#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_shell_env(out: &[u8]) -> Option<ShellEnv> {
    use std::os::unix::ffi::OsStrExt;
    let mark = [ENV_MARK.as_bytes(), b"\0"].concat();
    let at = out.windows(mark.len()).position(|w| w == mark)? + mark.len();
    let vars: ShellEnv = out[at..]
        .split(|b| *b == 0)
        .filter_map(|e| {
            let i = e.iter().position(|b| *b == b'=')?;
            let (k, v) = (&e[..i], &e[i + 1..]);
            // 描述 shell 进程自身的变量没有意义。
            let own = matches!(k, b"PWD" | b"OLDPWD" | b"SHLVL" | b"_" | b"TERM") || k.is_empty();
            (!own).then(|| (std::ffi::OsStr::from_bytes(k).into(), std::ffi::OsStr::from_bytes(v).into()))
        })
        .collect();
    vars.iter().any(|(k, _)| k == "PATH").then_some(vars)
}

fn path_var() -> Option<OsString> {
    let shell = shell_env().and_then(|e| e.iter().find(|(k, _)| k == "PATH")).map(|(_, v)| v.clone());
    shell.or_else(|| std::env::var_os("PATH"))
}

fn in_path(name: &str) -> Option<PathBuf> {
    let paths = path_var()?;
    std::env::split_paths(&paths).map(|p| p.join(name)).find(|p| p.is_file())
}

/// 自动探测 git。返回可直接执行的路径；都找不到时退回裸命令名。
#[cfg(windows)]
pub fn detect_git() -> PathBuf {
    if let Some(p) = in_path("git.exe") {
        return p;
    }
    let mut roots: Vec<PathBuf> = vec![];
    for hive in [winreg::enums::HKEY_LOCAL_MACHINE, winreg::enums::HKEY_CURRENT_USER] {
        if let Ok(k) = winreg::RegKey::predef(hive).open_subkey("SOFTWARE\\GitForWindows") {
            if let Ok(p) = k.get_value::<String, _>("InstallPath") {
                roots.push(PathBuf::from(p));
            }
        }
    }
    for v in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(p) = std::env::var_os(v) {
            roots.push(Path::new(&p).join("Git"));
        }
    }
    if let Some(p) = std::env::var_os("LOCALAPPDATA") {
        roots.push(Path::new(&p).join("Programs").join("Git"));
    }
    for r in roots {
        for sub in ["cmd\\git.exe", "bin\\git.exe"] {
            let p = r.join(sub);
            if p.is_file() {
                return p;
            }
        }
    }
    PathBuf::from("git.exe")
}
#[cfg(not(windows))]
pub fn detect_git() -> PathBuf {
    // 从 Finder 启动时 PATH 只有系统目录，因此显式检查常见位置。
    for p in ["/usr/local/bin/git", "/opt/homebrew/bin/git", "/opt/local/bin/git"] {
        if Path::new(p).is_file() {
            return p.into();
        }
    }
    if let Some(p) = in_path("git") {
        return p;
    }
    PathBuf::from("/usr/bin/git")
}

/// Windows 上用户常误选终端启动器，也有人只填安装目录；换成同一安装里真正的 git。
pub fn resolve_git(exe: &Path) -> PathBuf {
    let name = exe.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if matches!(name.as_str(), "git-cmd.exe" | "git-bash.exe") {
        if let Some(d) = exe.parent() {
            return d.join("bin").join("git.exe");
        }
    }
    if exe.is_dir() {
        return exe.join(if cfg!(windows) { "git.exe" } else { "git" });
    }
    exe.to_path_buf()
}

/// 从 GUI 启动时补全 PATH，否则 hook / gpg / git-lfs 找不到。
pub fn augmented_path() -> Option<OsString> {
    if cfg!(windows) {
        return None;
    }
    let cur = path_var().unwrap_or_default();
    let mut list: Vec<PathBuf> = std::env::split_paths(&cur).collect();
    let mut extra: Vec<PathBuf> = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"].iter().map(PathBuf::from).collect();
    if let Some(h) = dirs::home_dir() {
        extra.push(h.join(".local/bin"));
        extra.push(h.join(".cargo/bin"));
    }
    for e in extra {
        if !list.contains(&e) && e.is_dir() {
            list.push(e);
        }
    }
    std::env::join_paths(list).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn shell_env_is_parsed() {
        let out = b"welcome!\n__GITLOOM_ENV__\0PATH=/a:/b\0MULTI=x\ny=1\0PWD=/x\0_=/usr/bin/env\0";
        let vars = parse_shell_env(out).unwrap();
        assert_eq!(vars, [("PATH".into(), "/a:/b".into()), ("MULTI".into(), OsString::from("x\ny=1"))]);
        assert!(parse_shell_env(b"exec: not found").is_none());
    }
}

#[cfg(test)]
mod git_path_tests {
    use super::*;

    #[test]
    fn launcher_is_replaced() {
        assert_eq!(resolve_git(Path::new("/G/git-bash.exe")), Path::new("/G/bin/git.exe"));
        assert_eq!(resolve_git(Path::new("/G/bin/git.exe")), Path::new("/G/bin/git.exe"));
    }
}
