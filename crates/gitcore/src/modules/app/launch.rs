//! 打开外部程序：编辑器、文件管理器、终端。
//!
//! 命令的构造与启动分开：构造部分不依赖当前平台，各平台行为都能在任意机器上测试。
use crate::engine::Engine;
use crate::error::{Result, RpcError};
use crate::modules::project::roots::real_path;
use serde_json::json;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Os {
    Mac,
    Windows,
    Linux,
}
const HERE: Os = if cfg!(windows) {
    Os::Windows
} else if cfg!(target_os = "macos") {
    Os::Mac
} else {
    Os::Linux
};

#[derive(Debug, Clone, PartialEq, Default)]
struct Launch {
    program: PathBuf,
    args: Vec<OsString>,
    /// 仅 Windows：不经标准引号规则、原样附在命令行末尾（explorer 有自己的解析方式）。
    raw: Option<String>,
    cwd: Option<PathBuf>,
    /// 仅 Windows：给控制台程序分配新窗口。
    new_console: bool,
}

impl Launch {
    fn new<A: Into<OsString>>(program: impl Into<PathBuf>, args: impl IntoIterator<Item = A>) -> Self {
        Self { program: program.into(), args: args.into_iter().map(Into::into).collect(), ..Default::default() }
    }
}

/// explorer 以逗号分隔参数，路径必须始终加引号；Windows 文件名不可能含引号。
fn explorer(prefix: &str, path: &Path) -> Launch {
    Launch { raw: Some(format!("{prefix}\"{}\"", path.to_string_lossy().replace('/', "\\"))), ..Launch::new("explorer.exe", [""; 0]) }
}

/// 可以放心交给系统默认程序的类型：图片、文档，以及关联程序只会显示内容的文本。
///
/// 仓库内容不可信，“打开源文件”绝不能变成运行它，而哪些扩展名会被执行取决于装了什么
/// （如 Git for Windows 让双击 `.sh` 直接运行），所以只列安全的，不列危险的。
/// 工程文件（.sln、.gradle 等）加载时会执行构建脚本，也不在此列。
fn opens_safely(os: Os, path: &Path, executable_bit: bool) -> bool {
    const SAFE: &[&str] = &[
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tif", "tiff", "heic", "avif", "psd", "ai", "sketch", "fig", "mp3", "wav", "ogg", "flac", "mp4", "mov", "webm", "mkv", "ttf", "otf",
        "woff", "woff2", "pdf", "rtf", "docx", "xlsx", "pptx", "odt", "ods", "odp", "epub", "txt", "text", "md", "markdown", "mdx", "rst", "adoc", "log", "csv", "tsv", "json", "json5", "jsonc", "yaml",
        "yml", "toml", "properties", "proto", "graphql", "sql", "diff", "patch", "css", "scss", "sass", "less", "vue", "svelte", "ts", "mts", "cts", "tsx", "jsx", "c", "h", "cc", "cpp", "cxx", "hpp", "hh",
        "m", "mm", "java", "kt", "go", "rs", "swift", "cs", "scala", "dart", "zig",
    ];
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    // Windows 上 .js 由 Windows Script Host 执行，其他系统只会打开编辑器。
    (os == Os::Windows || !executable_bit) && (SAFE.contains(&ext.as_str()) || (os != Os::Windows && matches!(ext.as_str(), "js" | "mjs" | "cjs")))
}

/// 用系统默认程序打开；类型不在安全名单内时改用文本编辑器。`path` 须已解析符号链接，否则链接名可以掩盖真实类型。
fn default_open(os: Os, path: &Path, executable_bit: bool) -> Launch {
    let safe = opens_safely(os, path, executable_bit);
    match os {
        Os::Mac if safe => Launch::new("/usr/bin/open", [path]),
        Os::Mac => Launch::new("/usr/bin/open", [OsStr::new("-t"), path.as_os_str()]),
        Os::Windows if safe => explorer("", path),
        Os::Windows => Launch::new("notepad.exe", [path]),
        Os::Linux if safe => Launch::new("xdg-open", [path]),
        // Linux 没有通用的“文本编辑器”入口，退而在文件管理器里定位。
        Os::Linux => reveal_launch(os, path),
    }
}

/// 未配置外部编辑器时的打开方式。
fn system_open(path: &Path) -> Launch {
    let real = real_path(path);
    if real.is_dir() { reveal_launch(HERE, path) } else { default_open(HERE, &real, executable_bit(&real)) }
}

fn reveal_launch(os: Os, path: &Path) -> Launch {
    match os {
        Os::Mac => Launch::new("/usr/bin/open", [OsStr::new("-R"), path.as_os_str()]),
        Os::Windows => explorer("/select,", path),
        Os::Linux => Launch::new("xdg-open", [path.parent().unwrap_or(path)]),
    }
}

/// 按优先级给出候选终端；依次尝试直到启动成功。
fn terminal_launches(os: Os, dir: &Path) -> Vec<Launch> {
    let at = |l: Launch| Launch { cwd: Some(dir.to_path_buf()), ..l };
    match os {
        Os::Mac => vec![Launch::new("/usr/bin/open", [OsStr::new("-a"), OsStr::new("Terminal"), dir.as_os_str()])],
        // wt 会把参数里的分号当命令分隔符，因此经工作目录传递路径。
        Os::Windows => vec![
            at(Launch::new("wt.exe", ["-d", "."])),
            at(Launch { new_console: true, ..Launch::new("powershell.exe", ["-NoLogo"]) }),
            at(Launch { new_console: true, ..Launch::new("cmd.exe", [""; 0]) }),
        ],
        Os::Linux => {
            let custom = std::env::var_os("TERMINAL").map(PathBuf::from);
            let known = ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "alacritty", "kitty", "xterm"].iter().map(PathBuf::from);
            custom.into_iter().chain(known).map(|p| at(Launch::new(p, [""; 0]))).collect()
        }
    }
}

/// 把命令模板拆成参数数组：支持单双引号；非 Windows 还支持反斜杠转义。不展开变量，不经 shell。
fn split_template(t: &str, backslash_escapes: bool) -> Result<Vec<String>> {
    let mut out = vec![];
    let mut cur: Option<String> = None;
    let mut quote = None;
    let mut it = t.chars().peekable();
    while let Some(c) = it.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (None, '"') | (None, '\'') => {
                quote = Some(c);
                cur.get_or_insert_default();
            }
            (None, c) if c.is_whitespace() => out.extend(cur.take()),
            (q, '\\') if backslash_escapes && q != Some('\'') && it.peek().is_some() => cur.get_or_insert_default().extend(it.next()),
            (_, c) => cur.get_or_insert_default().push(c),
        }
    }
    if quote.is_some() {
        return Err(RpcError::invalid("Unbalanced quotes in external editor command"));
    }
    out.extend(cur);
    Ok(out)
}

/// 模板先拆分后替换，路径中的空格、引号不会影响参数边界。
fn editor_launch(os: Os, template: &str, file: &Path, line: Option<u32>) -> Result<Launch> {
    let mut parts = split_template(template, os != Os::Windows)?.into_iter();
    let Some(program) = parts.next() else { return Err(RpcError::invalid("Empty external editor command")) };
    let f = file.to_string_lossy();
    let mut has_file = false;
    let mut args: Vec<String> = parts
        .map(|a| {
            has_file |= a.contains("{file}");
            // 先换行号：文件名里可能恰好含有 “{line}”。
            a.replace("{line}", &line.unwrap_or(1).max(1).to_string()).replace("{file}", &f)
        })
        .collect();
    if !has_file {
        args.push(f.into_owned());
    }
    if os == Os::Mac && program.trim_end_matches('/').ends_with(".app") {
        // 应用包不能直接执行；open 只能传文件，行号无从传递。
        return Ok(Launch::new("/usr/bin/open", [OsStr::new("-a"), OsStr::new(&program), file.as_os_str()]));
    }
    Ok(Launch::new(program, args))
}

fn existing(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(RpcError::invalid(format!("Not an absolute path: {}", path.display())));
    }
    if path.symlink_metadata().is_err() {
        return Err(RpcError::not_found(format!("File not found: {}", path.display())).with(json!({"path": path})));
    }
    Ok(())
}

pub async fn open_in_editor(eng: &Arc<Engine>, path: &Path, line: Option<u32>) -> Result<()> {
    existing(path)?;
    let template = eng.settings.get().appearance.external_editor;
    let l = if template.trim().is_empty() {
        system_open(path)
    } else {
        editor_launch(HERE, &template, path, line)?
    };
    start(l).await
}

pub async fn reveal(path: &Path) -> Result<()> {
    existing(path)?;
    start(reveal_launch(HERE, path)).await
}

/// 请系统弹出“安装命令行工具”对话框；安装本身由系统完成。
pub async fn install_command_line_tools() -> Result<()> {
    if HERE != Os::Mac {
        return Err(RpcError::invalid("Only available on macOS"));
    }
    start(Launch::new("/usr/bin/xcode-select", ["--install"])).await
}

pub async fn terminal(path: &Path) -> Result<()> {
    existing(path)?;
    let dir = if path.is_dir() { path } else { path.parent().unwrap_or(path) };
    let mut last = RpcError::new("launchFailed", "No terminal found");
    for l in terminal_launches(HERE, dir) {
        match start(l).await {
            Ok(()) => return Ok(()),
            Err(e) => last = e,
        }
    }
    Err(last)
}

#[cfg(unix)]
fn executable_bit(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}
#[cfg(not(unix))]
fn executable_bit(_: &Path) -> bool {
    false
}

/// Windows 只会自动补 `.exe`，而 `code`、`idea` 等命令行入口多为 `.cmd`，需要自己查找。
#[cfg(windows)]
fn resolve(program: &Path) -> PathBuf {
    let exts = ["", ".exe", ".cmd", ".bat", ".com"];
    let with = |base: &Path| {
        exts.iter().map(|e| PathBuf::from(format!("{}{e}", base.display()))).find(|p| {
            // Windows Terminal 等应用别名是特殊的重解析点，metadata 会失败。
            p.extension().is_some() && p.symlink_metadata().map(|m| !m.is_dir()).unwrap_or(false)
        })
    };
    if program.components().count() > 1 {
        return with(program).unwrap_or_else(|| program.to_path_buf());
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let aliases = std::env::var_os("LOCALAPPDATA").map(|l| PathBuf::from(l).join("Microsoft\\WindowsApps"));
    let found = std::env::split_paths(&path).chain(aliases).find_map(|d| with(&d.join(program)));
    found.unwrap_or_else(|| program.to_path_buf())
}
#[cfg(not(windows))]
fn resolve(program: &Path) -> PathBuf {
    program.to_path_buf()
}

async fn start(l: Launch) -> Result<()> {
    let shown = l.program.to_string_lossy().into_owned();
    let failed = |m: String| RpcError::new("launchFailed", m).with(json!({"command": shown}));
    let mut c = Command::new(resolve(&l.program));
    c.args(&l.args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(p) = crate::platform::augmented_path() {
        c.env("PATH", p);
    }
    if let Some(d) = &l.cwd {
        c.current_dir(d);
    }
    #[cfg(windows)]
    {
        if let Some(r) = &l.raw {
            c.raw_arg(r);
        }
        const CREATE_NEW_CONSOLE: u32 = 0x10;
        if l.new_console {
            // 新控制台需要自己的标准句柄，不能重定向到空设备。
            c = Command::new(resolve(&l.program));
            c.args(&l.args).creation_flags(CREATE_NEW_CONSOLE);
            if let Some(d) = &l.cwd {
                c.current_dir(d);
            }
        } else {
            crate::platform::hide_console(&mut c);
        }
    }
    #[cfg(not(windows))]
    crate::platform::hide_console(&mut c);
    let mut child = c.spawn().map_err(|e| failed(e.to_string()))?;
    // 启动器类程序（open、xdg-open）找不到目标时会很快以非零码退出；编辑器本体则一直运行，不必等待。
    if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_millis(1500), child.wait()).await {
        // explorer 总是返回 1。
        if !s.success() && l.program != Path::new("explorer.exe") {
            return Err(failed(format!("Exited with {s}")));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strs(l: &Launch) -> Vec<String> {
        l.args.iter().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn template_is_split_before_substitution() {
        let f = Path::new("/a b/中文 \"q\" $(x);.rs");
        let l = editor_launch(Os::Linux, "idea --line {line} {file}", f, Some(7)).unwrap();
        assert_eq!(strs(&l), ["--line", "7", "/a b/中文 \"q\" $(x);.rs"]);
        let l = editor_launch(Os::Linux, "code -g {file}:{line}", Path::new("/x/{line}"), None).unwrap();
        assert_eq!(strs(&l), ["-g", "/x/{line}:1"]);
        // 未写 {file} 时追加到末尾。
        assert_eq!(strs(&editor_launch(Os::Linux, "vim", Path::new("/x"), None).unwrap()), ["/x"]);
        assert!(editor_launch(Os::Linux, "a \"b", Path::new("/x"), None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn links_are_judged_by_their_target() {
        let d = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(d.path()).unwrap();
        std::fs::write(dir.join("evil.terminal"), "x").unwrap();
        std::fs::write(dir.join("a.md"), "x").unwrap();
        for (target, link) in [("evil.terminal", "README.txt"), ("README.txt", "again.txt"), ("a.md", "ok.command")] {
            std::os::unix::fs::symlink(target, dir.join(link)).unwrap();
        }
        let evil = dir.join("evil.terminal").to_string_lossy().into_owned();
        for link in ["README.txt", "again.txt"] {
            let l = system_open(&dir.join(link));
            assert_eq!(l, default_open(HERE, Path::new(&evil), false), "{link}");
            if HERE == Os::Mac {
                assert_eq!(strs(&l), ["-t", &evil]);
            }
        }
        // 打开的是真实文件，链接名不参与判断。
        assert_eq!(system_open(&dir.join("ok.command")), default_open(HERE, &dir.join("a.md"), false));
    }

    #[test]
    fn quoting_rules() {
        assert_eq!(split_template(r#""C:\Program Files\x.exe" -n '' "a b"c"#, false).unwrap(), [r"C:\Program Files\x.exe", "-n", "", "a bc"]);
        assert_eq!(split_template(r"/a\ b/c x", true).unwrap(), ["/a b/c", "x"]);
        assert!(split_template("   ", true).unwrap().is_empty());
    }

    #[test]
    fn per_platform_commands() {
        let l = editor_launch(Os::Mac, "'/Applications/Sublime Text.app' {file}:{line}", Path::new("/f"), Some(3)).unwrap();
        assert_eq!(strs(&l), ["-a", "/Applications/Sublime Text.app", "/f"]);
        assert_eq!(reveal_launch(Os::Windows, Path::new("C:/a b/c,d.txt")).raw.as_deref(), Some("/select,\"C:\\a b\\c,d.txt\""));
        assert_eq!(default_open(Os::Windows, Path::new("run.BAT"), false).program, Path::new("notepad.exe"));
        assert_eq!(default_open(Os::Windows, Path::new("a.txt"), false).program, Path::new("explorer.exe"));
        assert_eq!(strs(&default_open(Os::Mac, Path::new("/x/tool"), true)), ["-t", "/x/tool"]);
        assert_eq!(strs(&default_open(Os::Mac, Path::new("/x/a.rs"), false)), ["/x/a.rs"]);
        // Git for Windows、Python 等会把这些类型关联为直接运行；未知类型与无扩展名同样不放行。
        for f in ["build.sh", "x.pyc", "x.pyz", "x.PYZW", "x.js", "x.py", "x.msix", "x.lnk", "x.url", "x.html", "x.docm", "x.sln", "Makefile", "x.unknown"] {
            assert_eq!(default_open(Os::Windows, Path::new(f), false).program, Path::new("notepad.exe"), "{f}");
        }
        for f in ["x.terminal", "x.command", "x.inetloc", "x.jar", "x.mobileconfig", "x.shortcut", "x.jnlp", "x.pl", "x.py"] {
            assert_eq!(strs(&default_open(Os::Mac, Path::new(f), false))[0], "-t", "{f}");
        }
        let t = terminal_launches(Os::Windows, Path::new("C:\\a;b"));
        assert_eq!((strs(&t[0]), t[0].cwd.as_deref()), (vec!["-d".into(), ".".into()], Some(Path::new("C:\\a;b"))));
    }
}
