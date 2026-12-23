//! 桌面壳：窗口、以及把 gitcore 的 rpc / 事件接到 WebView。菜单由前端按动作表构建。
use gitcore::{Engine, EngineOptions, RpcError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

#[cfg(windows)]
mod windows_ext;

struct Core(Arc<Engine>);

#[derive(Clone, Deserialize)]
struct OpenProject {
    id: String,
    path: String,
    name: String,
}

/// 窗口标签 → 其中打开的项目；窗口销毁时据此释放后端资源。
#[derive(Default)]
struct Windows {
    projects: Mutex<HashMap<String, OpenProject>>,
    /// 用户选择了退出：最后一个窗口关闭后结束进程（macOS 平时会留在程序坞）。
    quitting: AtomicBool,
}

#[derive(Serialize)]
struct WindowInfo {
    label: String,
    path: Option<String>,
    name: Option<String>,
    current: bool,
}

#[tauri::command]
async fn rpc(core: State<'_, Core>, cmd: String, args: Value) -> Result<Value, RpcError> {
    let eng = core.0.clone();
    // 独立任务：窗口关闭时不要在半途中断写操作。
    tauri::async_runtime::spawn(async move { gitcore::rpc::rpc(&eng, &cmd, args).await })
        .await
        .map_err(|e| RpcError::internal(e.to_string()))?
}

/// 新开窗口；`path` 为空时显示欢迎页，否则直接打开该项目（已打开则切换过去）。
#[tauri::command]
async fn open_window(app: AppHandle, path: Option<String>) -> Result<(), String> {
    show_project(&app, path, true).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_window_project(window: WebviewWindow, state: State<'_, Windows>, project: Option<OpenProject>) {
    {
        let mut map = state.projects.lock().unwrap();
        match project {
            Some(p) => map.insert(window.label().into(), p),
            None => map.remove(window.label()),
        };
    }
    let _ = window.app_handle().emit("windows-changed", ());
}

#[tauri::command]
fn list_windows(window: WebviewWindow, state: State<'_, Windows>) -> Vec<WindowInfo> {
    let map = state.projects.lock().unwrap();
    let mut list: Vec<_> = window
        .app_handle()
        .webview_windows()
        .into_keys()
        .map(|label| {
            let p = map.get(&label);
            WindowInfo { path: p.map(|p| p.path.clone()), name: p.map(|p| p.name.clone()), current: label == window.label(), label }
        })
        .collect();
    // 固定顺序，“下一个窗口”才能依次经过每一个。
    list.sort_by(|a, b| a.label.cmp(&b.label));
    list
}

#[tauri::command]
fn focus_window(app: AppHandle, label: String) {
    if let Some(w) = app.get_webview_window(&label) {
        focus(&w);
    }
}

/// 逐个请求关闭窗口，让每个窗口有机会处理未保存的内容。
#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, Windows>) {
    state.quitting.store(true, Ordering::SeqCst);
    let windows = app.webview_windows();
    if windows.is_empty() {
        app.exit(0);
    }
    for w in windows.values() {
        let _ = w.close();
    }
}

#[tauri::command]
fn cancel_quit(state: State<'_, Windows>) {
    state.quitting.store(false, Ordering::SeqCst);
}

#[tauri::command]
fn show_system_menu(window: WebviewWindow, x: f64, y: f64) {
    #[cfg(windows)]
    windows_ext::show_system_menu(&window, x, y);
    #[cfg(not(windows))]
    let _ = (window, x, y);
}

fn focus(w: &WebviewWindow) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

fn same_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| {
        let p = p.trim_end_matches(['/', '\\']);
        if cfg!(windows) { p.replace('/', "\\").to_lowercase() } else { p.to_string() }
    };
    norm(a) == norm(b)
}

fn show_project(app: &AppHandle, path: Option<String>, welcome: bool) -> tauri::Result<()> {
    if let Some(p) = &path {
        let label = app.state::<Windows>().projects.lock().unwrap().iter().find(|(_, o)| same_path(&o.path, p)).map(|(l, _)| l.clone());
        if let Some(w) = label.and_then(|l| app.get_webview_window(&l)) {
            focus(&w);
            return Ok(());
        }
    }
    create_window(app, path, welcome)
}

/// `welcome` 为真时不恢复上次的项目，直接停在欢迎页。
fn create_window(app: &AppHandle, path: Option<String>, welcome: bool) -> tauri::Result<()> {
    let windows = app.webview_windows();
    let label = if windows.contains_key("main") { format!("w{}", gitcore::util::random_id()) } else { "main".to_string() };
    let url = match path {
        Some(p) => {
            let q: String = p.bytes().map(|b| format!("%{b:02X}")).collect();
            format!("index.html?project={q}")
        }
        None if welcome => "index.html?welcome=1".into(),
        None => "index.html".into(),
    };
    // 保持 Tauri 的拖放处理器开启：只有它能给出拖入目录的绝对路径。
    let mut b = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into())).title("GitLoom").inner_size(1360.0, 860.0).min_inner_size(820.0, 520.0);
    // 新窗口相对当前窗口错开，避免完全重叠。
    if let Some((w, pos, scale)) = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .and_then(|w| Some((w, w.outer_position().ok()?, w.scale_factor().ok()?)))
        .filter(|(w, ..)| !w.is_maximized().unwrap_or(false) && !w.is_fullscreen().unwrap_or(false))
    {
        let p = pos.to_logical::<f64>(scale);
        b = b.position(p.x + 28.0, p.y + 28.0);
        if let Ok(size) = w.inner_size() {
            let s = size.to_logical::<f64>(scale);
            b = b.inner_size(s.width, s.height);
        }
    }
    #[cfg(target_os = "macos")]
    let b = b.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true).traffic_light_position(tauri::LogicalPosition::new(13.0, 20.0));
    #[cfg(not(target_os = "macos"))]
    let b = b.decorations(false);
    let w = b.build()?;
    #[cfg(windows)]
    windows_ext::disable_browser_keys(&w);
    let _ = w.app_handle().emit("windows-changed", ());
    Ok(())
}

/// 窗口消失后释放它打开的项目：WebView 已销毁，前端来不及自己关闭。
fn on_destroyed(app: &AppHandle, label: &str) {
    let gone = app.state::<Windows>().projects.lock().unwrap().remove(label);
    if let Some(p) = gone {
        let eng = app.state::<Core>().0.clone();
        tauri::async_runtime::spawn(async move {
            let _ = gitcore::rpc::rpc(&eng, "project.close", json!({ "project": p.id })).await;
        });
    }
    let _ = app.emit("windows-changed", ());
}

fn directory_arg(args: &[String], cwd: &std::path::Path) -> Option<String> {
    let a = args.get(1).filter(|a| !a.starts_with('-'))?;
    let p = cwd.join(a);
    let p = if p.is_dir() { p } else { p.parent()?.to_path_buf() };
    let p = p.canonicalize().ok()?;
    // canonicalize 在 Windows 上返回 \\?\ 前缀，git 与资源管理器都不认。
    let s = p.to_string_lossy().into_owned();
    Some(match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.starts_with(r"UNC\") => format!(r"\\{}", &rest[4..]),
        Some(rest) => rest.to_string(),
        None => s,
    })
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // 再次启动：带目录则打开它，否则激活已有窗口。
            let path = directory_arg(&args, std::path::Path::new(&cwd));
            let existing = app.webview_windows().into_values().next();
            match (path, existing) {
                (None, Some(w)) => focus(&w),
                (path, _) => {
                    // 本回调在主线程的窗口过程里执行；Windows 上在其中创建 WebView 会死锁，须由其他线程发起。
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let _ = show_project(&app, path, false);
                    });
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // 标题栏样式由代码决定，不随旧状态恢复。
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::DECORATIONS & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .with_filter(|label| label == "main")
                .build(),
        )
        .manage(Windows::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            tauri::async_runtime::spawn(gitcore::platform::load_shell_env());
            let handle = app.handle().clone();
            let data_dir = app.path().app_data_dir()?;
            let sink = {
                let h = handle.clone();
                Arc::new(move |e: gitcore::events::AppEvent| {
                    let _ = h.emit("app-event", e);
                })
            };
            let eng = tauri::async_runtime::block_on(Engine::new(EngineOptions {
                data_dir,
                helper_exe: std::env::current_exe()?,
                sink,
            }))
            .map_err(|e| e.to_string())?;
            app.manage(Core(eng));
            let args: Vec<String> = std::env::args().collect();
            create_window(&handle, directory_arg(&args, &std::env::current_dir().unwrap_or_default()), false)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![rpc, open_window, set_window_project, list_windows, focus_window, quit_app, cancel_quit, show_system_menu])
        .build(tauri::generate_context!())
        .expect("error while running GitLoom")
        .run(|app, event| match event {
            RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } => on_destroyed(app, &label),
            // macOS：关掉最后一个窗口后应用留在程序坞；code 有值表示主动退出。
            #[cfg(target_os = "macos")]
            RunEvent::ExitRequested { api, code: None, .. } if !app.state::<Windows>().quitting.load(Ordering::SeqCst) => api.prevent_exit(),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { has_visible_windows: false, .. } => {
                if let Some(w) = app.webview_windows().into_values().next() {
                    focus(&w);
                } else {
                    let _ = create_window(app, None, true);
                }
            }
            RunEvent::Exit => tauri::async_runtime::block_on(app.state::<Core>().0.shutdown()),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_argument() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let args = |a: &str| vec!["app".to_string(), a.to_string()];
        assert_eq!(directory_arg(&args("--flag"), &dir), None);
        assert_eq!(directory_arg(&["app".to_string()], &dir), None);
        assert!(directory_arg(&args("."), &dir).is_some_and(|p| std::path::Path::new(&p).is_dir()));
    }

    #[test]
    fn path_comparison_ignores_trailing_separator() {
        assert!(same_path("/a/b/", "/a/b"));
        assert!(!same_path("/a/b", "/a/c"));
    }
}
