//! Windows-only window tweaks.
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

/// WS_EX_NOACTIVATE: clicking the island never steals focus from the app you're in.
/// WS_EX_TOOLWINDOW: keeps it out of Alt+Tab and the taskbar.
pub fn apply_overlay_styles(win: &tauri::WebviewWindow) {
    let Ok(h) = win.hwnd() else { return };
    // Tauri may link a different `windows` crate version, so go through the raw pointer.
    let hwnd = HWND(h.0 as _);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(
            hwnd,
            GWL_EXSTYLE,
            ex | WS_EX_NOACTIVATE.0 as isize | WS_EX_TOOLWINDOW.0 as isize,
        );
    }
}

/// Show without taking focus and keep it above everything: used to flash the volume pill
/// over a fullscreen app. A normal show could activate the island and knock a game or video
/// out of fullscreen.
pub fn show_no_activate(win: &tauri::WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE};
    let Ok(h) = win.hwnd() else { return };
    let hwnd = HWND(h.0 as _);
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

/// Hide again after `show_no_activate`. This has to go straight to Windows too: Tauri still
/// remembers the island as hidden (from when the fullscreen app came up), so its own hide()
/// thinks there's nothing to do and the island would stay on screen.
pub fn hide_raw(win: &tauri::WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let Ok(h) = win.hwnd() else { return };
    unsafe {
        let _ = ShowWindow(HWND(h.0 as _), SW_HIDE);
    }
}

/// Tell the page whether it's on screen. A hidden window alone doesn't do that here (native
/// occlusion tracking is switched off for the island), so the page would keep drawing its
/// animations and waveform at full frame rate while hidden for a game. Marked invisible, it
/// stops drawing; its timers and events keep running (background throttling is off).
pub fn set_page_visible(win: &tauri::WebviewWindow, visible: bool) {
    let _ = win.with_webview(move |wv| unsafe {
        let _ = wv.controller().SetIsVisible(visible);
    });
}

/// Ask the page to give back the memory it can spare (it's been hidden for a while), or to
/// go back to normal.
pub fn set_page_memory_low(win: &tauri::WebviewWindow, low: bool) {
    let _ = win.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use webview2_core::Interface;
        // (Not in very old WebView2 versions: then nothing happens.)
        if let Ok(page) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_19>()) {
            let _ = page.SetMemoryUsageTargetLevel(if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL });
        }
    });
}

/// A program an installer starts inherits the installer's surroundings: Windows runs setup
/// programs, and whatever they start, in a compatibility mode. Things behave subtly
/// differently in there (the glass's screen capture didn't leave the island out, on the first
/// run after installing or updating, and only then). So that first run has Explorer start
/// Islander again, exactly as if you'd opened it yourself, and ends. True: that's been done.
#[allow(dead_code)]
pub fn restarted_from_installer() -> bool {
    use std::time::Duration;
    let from_setup = parent_exe().is_some_and(|n| n.contains("setup") || n.contains("install"));
    if !from_setup && std::env::var_os("__COMPAT_LAYER").is_none() {
        return false;
    }
    // Once only, whatever happens: never go round in circles.
    let mark = std::env::temp_dir().join("islander-restarted");
    let recent = std::fs::metadata(&mark).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e < Duration::from_secs(60));
    if recent || std::fs::write(&mark, b"").is_err() {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else { return false };
    std::process::Command::new("explorer.exe").arg(exe).env_remove("__COMPAT_LAYER").spawn().is_ok()
}

/// The file name of the program that started this one, in lower case.
fn parent_exe() -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut all: Vec<(u32, u32, String)> = Vec::with_capacity(400);
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
            all.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..len]).to_lowercase()));
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
        let me = std::process::id();
        let parent = all.iter().find(|p| p.0 == me)?.1;
        all.into_iter().find(|p| p.0 == parent).map(|p| p.2)
    }
}

/// The island is never the active window, and Windows may run programs that aren't at
/// reduced speed (slower cores, lower clocks), most of all on battery. Its animations then
/// have to run while the processor is being held back. Opt out, for Islander and for the
/// browser processes that draw it. It uses next to nothing while idle either way.
pub fn spawn_full_speed() {
    std::thread::spawn(|| {
        // The browser processes start over the first few seconds; later ones (Settings, or one
        // that was restarted) are picked up once a minute.
        for wait in [1u64, 2, 5, 12] {
            std::thread::sleep(std::time::Duration::from_secs(wait));
            full_speed();
        }
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            full_speed();
        }
    });
}

fn full_speed() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::Threading::{
        OpenProcess, ProcessPowerThrottling, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION,
    };
    unsafe {
        // Every process and its parent; ours and everything started from it.
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut all: Vec<(u32, u32, bool)> = Vec::with_capacity(400);
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
            all.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..len]).eq_ignore_ascii_case("msedgewebview2.exe")));
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
        let mut family = vec![std::process::id()];
        let mut i = 0;
        while i < family.len() {
            let parent = family[i];
            for &(pid, ppid, browser) in &all {
                if browser && ppid == parent && !family.contains(&pid) {
                    family.push(pid);
                }
            }
            i += 1;
        }
        // "Decided by the program: not held back."
        let state = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        for pid in family {
            let Ok(h) = OpenProcess(PROCESS_SET_INFORMATION, false, pid) else { continue };
            let _ = SetProcessInformation(h, ProcessPowerThrottling, &state as *const _ as *const _, std::mem::size_of_val(&state) as u32);
            let _ = CloseHandle(h);
        }
    }
}

/// Move a window straight from the calling thread. Tauri's own call is first handed to the UI
/// thread and queued behind whatever that is doing, which shows while following the mouse.
pub fn move_raw(hwnd: isize, x: i32, y: i32) {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER};
    unsafe {
        let _ = SetWindowPos(HWND(hwnd as _), None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
}

/// Waits for the screen's next frame, so something moving is placed exactly once per frame, at
/// the same moment in each: even steps. (A plain timer drifts against the screen, and some
/// frames then show a longer step than others.)
pub struct FramePace {
    last: std::time::Instant,
    /// Longest believable wait for this screen.
    limit: f64,
    bad: u8,
}

impl FramePace {
    /// `display`: the monitor's name ("\\.\DISPLAY1").
    pub fn new(display: Option<&String>) -> Self {
        use windows::core::HSTRING;
        use windows::Win32::Graphics::Gdi::{EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS};
        let mut mode = DEVMODEW { dmSize: std::mem::size_of::<DEVMODEW>() as u16, ..Default::default() };
        let hz = display
            .filter(|n| unsafe { EnumDisplaySettingsW(&HSTRING::from(n.as_str()), ENUM_CURRENT_SETTINGS, &mut mode) }.as_bool())
            .map_or(60, |_| mode.dmDisplayFrequency)
            .clamp(30, 500);
        Self { last: std::time::Instant::now(), limit: 1.7 / hz as f64, bad: 0 }
    }

    pub fn wait(&mut self) {
        use std::time::{Duration, Instant};
        if self.bad > 5 {
            std::thread::sleep(Duration::from_millis(3));
            return;
        }
        let ok = unsafe { windows::Win32::Graphics::Dwm::DwmFlush() }.is_ok();
        let took = self.last.elapsed().as_secs_f64();
        self.last = Instant::now();
        // With several screens Windows may keep time with a slower one, and it returns at once
        // when there's nothing to wait for: after a few of those, use a plain timer.
        if !ok || took < 0.0008 || took > self.limit {
            self.bad += 1;
            if took < 0.0008 {
                std::thread::sleep(Duration::from_millis(3));
            }
        } else {
            self.bad = self.bad.saturating_sub(1);
        }
    }
}

/// Let this thread go ahead of ordinary work (it does very little): the island has to notice
/// the cursor at once even while the PC is busy, e.g. right after signing in.
pub fn prefer_this_thread() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL};
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }
}

/// A popup menu only closes on outside clicks if its owner window is in the foreground.
pub fn bring_to_foreground(win: &tauri::WebviewWindow) {
    let Ok(h) = win.hwnd() else { return };
    unsafe {
        let _ = windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow(HWND(h.0 as _));
    }
}

/// Allow/deny keyboard focus. The island normally never takes focus (so clicking it
/// doesn't steal focus from your app); the AI panel needs it to type.
pub fn set_activatable(win: &tauri::WebviewWindow, activatable: bool) {
    let Ok(h) = win.hwnd() else { return };
    let hwnd = HWND(h.0 as _);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let na = WS_EX_NOACTIVATE.0 as isize;
        let new = if activatable { ex & !na } else { ex | na };
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new);
    }
}

/// Why the island is hidden from screen captures (several features can ask at once).
pub const CAPTURE_GLASS: u8 = 1;
pub const CAPTURE_RECORDING: u8 = 2;
pub const CAPTURE_SCREENSHOT: u8 = 4;
static CAPTURE_REASONS: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Hide the island from screen captures while any reason asks for it.
pub fn exclude_from_capture(win: &tauri::WebviewWindow, reason: u8, on: bool) {
    use std::sync::atomic::Ordering;
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE};
    let before = if on { CAPTURE_REASONS.fetch_or(reason, Ordering::SeqCst) } else { CAPTURE_REASONS.fetch_and(!reason, Ordering::SeqCst) };
    let mask = if on { before | reason } else { before & !reason };
    // Changing the display affinity makes Windows redraw the window (a visible blink),
    // so only touch it when the island actually switches between shown and hidden.
    if (before != 0) == (mask != 0) {
        return;
    }
    let Ok(h) = win.hwnd() else { return };
    unsafe {
        let _ = SetWindowDisplayAffinity(HWND(h.0 as _), if mask != 0 { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE });
    }
}

/// The glass effect's reason (see glass.rs).
pub fn set_capture_excluded(win: &tauri::WebviewWindow, excluded: bool) {
    exclude_from_capture(win, CAPTURE_GLASS, excluded);
}

/// True when the app in front covers the whole monitor the island is on (a game,
/// a fullscreen video, a presentation) — the island gets out of the way then.
pub fn fullscreen_in_front(win: &tauri::WebviewWindow) -> bool {
    let (yes, why) = fs_check(win);
    *FS_WHY.lock().unwrap() = why;
    yes
}

/// Why the last fullscreen check decided what it did (for the log).
static FS_WHY: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
pub fn fullscreen_why() -> String {
    FS_WHY.lock().unwrap().clone()
}

fn fs_check(win: &tauri::WebviewWindow) -> (bool, String) {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow, GetWindowRect, IsZoomed};
    let Ok(h) = win.hwnd() else { return (false, "no island window".into()) };
    let island = HWND(h.0 as _);
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() || fg == island {
            return (false, if fg.0.is_null() { "no foreground window".into() } else { "the island itself is in front".into() });
        }
        // Our own windows (Settings, the drop-zone layer while moving) never count.
        let mut pid = 0u32;
        windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(fg, Some(&mut pid as *mut u32));
        if pid == std::process::id() {
            return (false, "one of Islander's own windows is in front".into());
        }
        // The desktop and taskbar are "fullscreen" windows too — ignore them.
        let mut cls = [0u16; 64];
        let n = GetClassNameW(fg, &mut cls).max(0) as usize;
        let class = String::from_utf16_lossy(&cls[..n]);
        if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Windows.UI.Core.CoreWindow" | "XamlExplorerHostIslandWindow") {
            return (false, format!("shell window in front ({class})"));
        }
        let zoomed = IsZoomed(fg).as_bool();
        let mon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
        if mon != MonitorFromWindow(island, MONITOR_DEFAULTTONEAREST) {
            return (false, format!("{class} is on another monitor"));
        }
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(mon, &mut info).as_bool() {
            return (false, "no monitor info".into());
        }
        let mut r = RECT::default();
        if GetWindowRect(fg, &mut r).is_err() {
            return (false, "no window rect".into());
        }
        // True fullscreen (games, F11, video players) sits exactly on the monitor.
        let m = info.rcMonitor;
        let covers = (r.left - m.left).abs() <= 1 && (r.top - m.top).abs() <= 1 && (r.right - m.right).abs() <= 1 && (r.bottom - m.bottom).abs() <= 1;
        let desc = format!(
            "{class} rect {},{},{},{} monitor {},{},{},{} work {},{},{},{} maximized {zoomed}",
            r.left, r.top, r.right, r.bottom, m.left, m.top, m.right, m.bottom, info.rcWork.left, info.rcWork.top, info.rcWork.right, info.rcWork.bottom
        );
        if !covers {
            return (false, desc);
        }
        // Browsers keep a maximized window flagged "maximized" when a video goes fullscreen
        // (Firefox does this), so "maximized" alone doesn't rule it out. What does: a normal
        // maximized window never covers the taskbar. Only when the taskbar auto-hides (work
        // area = whole monitor) is a maximized window ambiguous; then it isn't fullscreen.
        let w = info.rcWork;
        let taskbar_visible = w.left != m.left || w.top != m.top || w.right != m.right || w.bottom != m.bottom;
        (!zoomed || taskbar_visible, desc)
    }
}

/// The island is a single overlay: if an older copy is still running (e.g. a dev
/// restart that didn't shut it down), close it so there's one island and the
/// hotkeys are free.
#[allow(dead_code)] // development builds only
pub fn close_other_instances() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::Threading::{GetCurrentProcessId, OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    let Ok(me) = std::env::current_exe() else { return };
    let Some(name) = me.file_name().map(|n| n.to_string_lossy().to_lowercase()) else { return };
    unsafe {
        let my_pid = GetCurrentProcessId();
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut e).is_ok() {
            loop {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let exe = String::from_utf16_lossy(&e.szExeFile[..len]).to_lowercase();
                if exe == name && e.th32ProcessID != my_pid {
                    if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, e.th32ProcessID) {
                        eprintln!("closing an older island instance (pid {})", e.th32ProcessID);
                        let _ = TerminateProcess(h, 0);
                        let _ = CloseHandle(h);
                    }
                }
                if Process32NextW(snap, &mut e).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
}

/// Bring a running app's main window to the front, by exe stem ("spotify",
/// "firefox"). Falls back to launching the exe again, which makes single-instance
/// apps (Spotify, Discord, browsers) show themselves — e.g. when minimised to tray.
pub fn focus_app(stem: &str) -> bool {
    use windows::core::BOOL;
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, GW_OWNER, SW_RESTORE,
    };
    struct Search {
        stem: String,
        found: Option<HWND>,
    }
    unsafe extern "system" fn visit(hwnd: HWND, lp: LPARAM) -> BOOL {
        let s = &mut *(lp.0 as *mut Search);
        // A real app window: visible, top-level (no owner) and titled.
        if !IsWindowVisible(hwnd).as_bool() || GetWindow(hwnd, GW_OWNER).map(|o| !o.0.is_null()).unwrap_or(false) || GetWindowTextLengthW(hwnd) == 0 {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
        if crate::audio::meters::exe_stem(pid).0 == s.stem {
            s.found = Some(hwnd);
            return BOOL(0); // stop
        }
        BOOL(1)
    }
    let mut search = Search { stem: stem.to_lowercase(), found: None };
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
        if let Some(h) = search.found {
            if IsIconic(h).as_bool() {
                let _ = ShowWindow(h, SW_RESTORE);
            }
            if SetForegroundWindow(h).as_bool() {
                return true;
            }
        }
    }
    let path = crate::audio::meters::exe_path(stem).or_else(|| crate::media::process_exe(stem));
    match path {
        Some(p) => crate::system::open(&p, "open").is_ok(),
        None => false,
    }
}

/// Debug: which of the island's windows accept OLE drops (have a registered
/// IDropTarget), plus their extended styles. Written to island-debug.log.
#[cfg(debug_assertions)]
pub fn probe_drop_targets(win: &tauri::WebviewWindow) -> String {
    use windows::core::w;
    use windows::core::BOOL;
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetClassNameW, GetPropW};
    let Ok(h) = win.hwnd() else { return "no hwnd".into() };
    let root = HWND(h.0 as _);
    let mut out = Vec::<String>::new();
    let describe = |hw: HWND| unsafe {
        let mut buf = [0u16; 128];
        let n = GetClassNameW(hw, &mut buf);
        let class = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
        let target = !GetPropW(hw, w!("OleDropTargetInterface")).is_invalid();
        let ex = GetWindowLongPtrW(hw, GWL_EXSTYLE);
        format!("{class} droptarget={target} exstyle={ex:#x}")
    };
    out.push(format!("root: {}", describe(root)));
    unsafe extern "system" fn each(hw: HWND, l: LPARAM) -> BOOL {
        let v = &mut *(l.0 as *mut Vec<HWND>);
        v.push(hw);
        BOOL(1)
    }
    let mut kids: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumChildWindows(Some(root), Some(each), LPARAM(&mut kids as *mut _ as isize));
    }
    for k in kids {
        out.push(format!("child: {}", describe(k)));
    }
    out.join(" | ")
}

/// Put `top` above every other always-on-top window, and `below` right under it
/// (the island over its own drop-zone layer). Never takes focus.
pub fn stack_above(top: &tauri::WebviewWindow, below: Option<&tauri::WebviewWindow>) {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
    let Ok(t) = top.hwnd() else { return };
    let t = HWND(t.0 as _);
    unsafe {
        let _ = SetWindowPos(t, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        if let Some(Ok(b)) = below.map(|b| b.hwnd()) {
            let _ = SetWindowPos(HWND(b.0 as _), Some(t), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
}

/* ---------------- display changes ---------------- */

static PREV_PROC: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
/// Set when Windows reports a resolution, scaling or monitor-layout change; the placement
/// watcher in main.rs puts the island back where it belongs once things settle.
pub static DISPLAY_CHANGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

unsafe extern "system" fn island_proc(
    hwnd: HWND,
    msg: u32,
    wp: windows::Win32::Foundation::WPARAM,
    lp: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use std::sync::atomic::Ordering;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, DefWindowProcW, MINMAXINFO, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_GETMINMAXINFO, WNDPROC,
    };
    let prev = PREV_PROC.load(Ordering::Relaxed);
    let r = if prev == 0 {
        unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
    } else {
        let prev: WNDPROC = unsafe { std::mem::transmute::<isize, WNDPROC>(prev) };
        unsafe { CallWindowProcW(prev, hwnd, msg, wp, lp) }
    };
    match msg {
        // Windows caps a window at roughly the screen's size; on a small display (720p)
        // that squashed the island's window and threw its layout off. Lift the cap: the
        // window is transparent and click-through outside the island anyway.
        WM_GETMINMAXINFO => {
            let mmi = lp.0 as *mut MINMAXINFO;
            if !mmi.is_null() {
                unsafe {
                    (*mmi).ptMaxTrackSize.x = 32000;
                    (*mmi).ptMaxTrackSize.y = 32000;
                }
            }
        }
        WM_DISPLAYCHANGE | WM_DPICHANGED => DISPLAY_CHANGED.store(true, Ordering::Relaxed),
        _ => {}
    }
    r
}

/// Hook the island's window messages for display changes. Call once, on the main thread.
pub fn watch_display_changes(win: &tauri::WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::GWLP_WNDPROC;
    let Ok(h) = win.hwnd() else { return };
    let hwnd = HWND(h.0 as _);
    if PREV_PROC.load(std::sync::atomic::Ordering::Relaxed) != 0 {
        return;
    }
    unsafe {
        let prev = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, island_proc as *const () as usize as isize);
        PREV_PROC.store(prev, std::sync::atomic::Ordering::Relaxed);
    }
}

/* ---------------- Alt+F4 ---------------- */

/// Alt+F4 reached the island (it had keyboard focus, e.g. after Search or Ask or its menu).
/// The island isn't something you close that way: pass the Alt+F4 on to what you'd expect it
/// to close instead. That's the window right under the island, or, on an empty desktop,
/// Windows' own "Shut Down Windows" dialog.
pub fn pass_alt_f4(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetShellWindow, GetWindow, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
        SetForegroundWindow, GW_HWNDNEXT, SC_CLOSE, WM_CLOSE, WM_SYSCOMMAND, WS_EX_TOOLWINDOW,
    };
    let Ok(h) = win.hwnd() else { return };
    let me = HWND(h.0 as _);
    let pid = std::process::id();
    unsafe {
        // The next real app window below the island (skipping our own and tool windows).
        let mut target: Option<HWND> = None;
        let mut w = GetWindow(me, GW_HWNDNEXT).unwrap_or_default();
        let mut guard = 0;
        while !w.is_invalid() && guard < 500 {
            guard += 1;
            let mut owner = 0u32;
            GetWindowThreadProcessId(w, Some(&mut owner));
            let ex = GetWindowLongPtrW(w, GWL_EXSTYLE);
            if owner != pid && IsWindowVisible(w).as_bool() && ex & WS_EX_TOOLWINDOW.0 as isize == 0 && GetWindowTextLengthW(w) > 0 {
                target = Some(w);
                break;
            }
            w = GetWindow(w, GW_HWNDNEXT).unwrap_or_default();
        }
        let is_desktop = |w: HWND| {
            let mut buf = [0u16; 32];
            let n = GetClassNameW(w, &mut buf).max(0) as usize;
            let class = String::from_utf16_lossy(&buf[..n]);
            class == "Progman" || class == "WorkerW"
        };
        match target {
            Some(t) if !is_desktop(t) => {
                let _ = SetForegroundWindow(t);
                let _ = PostMessageW(Some(t), WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0));
            }
            _ => {
                // Closing the desktop is how Windows opens its Shut Down dialog.
                let shell = GetShellWindow();
                if !shell.is_invalid() {
                    let _ = SetForegroundWindow(shell);
                    let _ = PostMessageW(Some(shell), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
        }
    }
}
