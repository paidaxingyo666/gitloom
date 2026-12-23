//! Windows 专有处理：WebView2 快捷键与系统菜单。
use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
use windows::core::Interface;
use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::UI::WindowsAndMessaging::{
    EnableMenuItem, GetSystemMenu, IsZoomed, PostMessageW, TrackPopupMenu, MF_BYCOMMAND, MF_ENABLED, MF_GRAYED, SC_MAXIMIZE, SC_MOVE, SC_RESTORE, SC_SIZE, TPM_RETURNCMD, WM_SYSCOMMAND,
};

/// 关闭浏览器自带的 Ctrl+F、Ctrl+P、F5、Ctrl+Shift+N 等快捷键，否则会先于应用的快捷键触发。
/// 复制粘贴、撤销等编辑键不受影响。
pub fn disable_browser_keys(window: &WebviewWindow) {
    let _ = window.with_webview(|wv| unsafe {
        let settings = wv.controller().CoreWebView2().and_then(|c| c.Settings()).and_then(|s| s.cast::<ICoreWebView2Settings3>());
        if let Ok(s) = settings {
            let _ = s.SetAreBrowserAcceleratorKeysEnabled(false);
        }
    });
}

/// 在标题栏空白处右键时显示系统菜单（还原、移动、大小、最小化、最大化、关闭）。坐标为 CSS 像素。
pub fn show_system_menu(window: &WebviewWindow, x: f64, y: f64) {
    let w = window.clone();
    // 菜单必须在拥有窗口的线程上弹出。
    let _ = window.run_on_main_thread(move || unsafe {
        let (Ok(hwnd), Ok(scale)) = (w.hwnd(), w.scale_factor()) else { return };
        let hwnd = windows::Win32::Foundation::HWND(hwnd.0 as _);
        let menu = GetSystemMenu(hwnd, false);
        if menu.is_invalid() {
            return;
        }
        let zoomed = IsZoomed(hwnd).as_bool();
        let enable = |id: u32, on: bool| {
            let _ = EnableMenuItem(menu, id, MF_BYCOMMAND | if on { MF_ENABLED } else { MF_GRAYED });
        };
        enable(SC_RESTORE, zoomed);
        enable(SC_MAXIMIZE, !zoomed);
        enable(SC_MOVE, !zoomed);
        enable(SC_SIZE, !zoomed);
        let mut p = POINT { x: (x * scale) as i32, y: (y * scale) as i32 };
        let _ = ClientToScreen(hwnd, &mut p);
        let cmd = TrackPopupMenu(menu, TPM_RETURNCMD, p.x, p.y, None, hwnd, None);
        if cmd.0 != 0 {
            let _ = PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(cmd.0 as usize), LPARAM(0));
        }
    });
}
