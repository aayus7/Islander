// Hide the console window in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod battery;
mod clipboard;
mod crashlog;
mod dlmgr;
mod posters;
mod updater;
mod waveform;
mod dragout;
mod dropin;
mod ext;
mod geo;
mod glass;
mod hud;
mod media;
mod mic;
mod screenrec;
mod localsend;
#[cfg(windows)]
mod loopback;
mod localsend_core;
mod speech;
mod notify;
mod outputs;
mod power;
mod privacy;
mod radios;
mod settings;
mod shelf;
mod startup;
mod sysmon;
mod system;
mod takeover;
#[cfg(windows)]
mod win;

use serde::Deserialize;
use serde_json::{json, Value};
use settings::{Settings, Store};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuEvent, SubmenuBuilder};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Island window size in logical px at size scale 1.0. Big enough for the largest
/// expanded state plus the split bubble.
const WIN_W: f64 = 740.0;
const WIN_H: f64 = 1000.0; // tall enough for the AI panel and the cover card (posters ~half the screen) + tab dock; everything outside the island is click-through
/// Extra px around the island that still counts as "on the island".
const HIT_MARGIN: f64 = 4.0;
/// Extra slack while the island is open (see the hit tester).
const HIT_MARGIN_OPEN: f64 = 12.0;

/* ------------------------------------------------------------------ state */

#[derive(Clone, Copy, Debug, Default, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Rect {
    fn contains(&self, px: f64, py: f64, m: f64) -> bool {
        self.w > 0.0 && px >= self.x - m && px <= self.x + self.w + m && py >= self.y - m && py <= self.y + self.h + m
    }
}

#[derive(Default)]
struct HitRects {
    island: Rect,
    bubble: Option<Rect>,
    /// The second one, when two activities run beside the island.
    bubble2: Option<Rect>,
    /// The screen edge the island is docked on: the strip between the island and that
    /// edge counts as the island too (push the mouse to the edge to open it).
    edge: Edge,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum Edge {
    #[default]
    Top,
    Bottom,
    Left,
    Right,
}

struct AppState {
    hit: Mutex<HitRects>,
    store: Store,
    hidden: AtomicBool,
    /// Set while the user drags something on the island (e.g. the scrubber).
    hold: AtomicBool,
    /// Name+position of the monitor the island is on (for "follow mouse").
    monitor_key: Mutex<String>,
}

type St = Arc<AppState>;

/* --------------------------------------------------------------- commands */

/// The frontend reports where the island (and the split bubble) are, in CSS px
/// (already multiplied by the size scale).
#[tauri::command]
fn set_hit_rects(state: tauri::State<'_, St>, island: Rect, bubble: Option<Rect>, bubble2: Option<Rect>, edge: Option<String>) {
    let mut h = state.hit.lock().unwrap();
    h.island = island;
    h.bubble = bubble;
    h.bubble2 = bubble2;
    h.edge = match edge.as_deref() {
        Some("bottom") => Edge::Bottom,
        Some("left") => Edge::Left,
        Some("right") => Edge::Right,
        _ => Edge::Top,
    };
}

#[tauri::command]
async fn media_command(id: String, action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || media::command(&id, &action))
        .await
        .map_err(|e| e.to_string())?
}

/// Is the cursor over the island right now? (The island asks when it loads: the hover
/// may have started before it was listening, e.g. right after startup.)
static HOVERING: AtomicBool = AtomicBool::new(false);
/// The island is on screen (not hidden for a fullscreen app or by the user). While it isn't,
/// the audio meter skips its work: nobody can see the waveform.
pub(crate) static ISLAND_SHOWN: AtomicBool = AtomicBool::new(true);

/// Hide or show the island window, and tell its page too: a hidden page stops drawing
/// (animations, the waveform) instead of rendering frames nobody can see. Its timers and
/// events keep running, so nothing falls out of sync while it's away.
///
/// Hidden for a minute (a game, a film), the page also gives back the memory it can spare; on
/// return it gets it back and warms up again, unseen.
fn park(win: &WebviewWindow, show: bool) {
    ISLAND_SHOWN.store(show, Ordering::Relaxed);
    let turn = PARKED.fetch_add(1, Ordering::SeqCst) + 1;
    if show {
        #[cfg(windows)]
        win::set_page_visible(win, true);
        let _ = win.show();
        if SLIMMED.swap(false, Ordering::SeqCst) {
            #[cfg(windows)]
            win::set_page_memory_low(win, false);
            let app = win.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                let _ = app.emit("island://rewarm", ());
            });
        }
    } else {
        let _ = win.hide();
        #[cfg(windows)]
        win::set_page_visible(win, false);
        let win = win.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(60));
            if PARKED.load(Ordering::SeqCst) == turn {
                SLIMMED.store(true, Ordering::SeqCst);
                #[cfg(windows)]
                win::set_page_memory_low(&win, true);
            }
        });
    }
}
/// Counts hides and shows, so a late "still hidden?" check knows if anything happened since.
static PARKED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
/// The hidden page has been asked to give memory back.
static SLIMMED: AtomicBool = AtomicBool::new(false);
/// The island is hidden for a fullscreen app, but the volume just changed: show it (without
/// taking focus) until this moment, in ms since the Unix epoch, so the volume pill appears
/// over the game or video like Windows' own volume pop-up would.
static HUD_PEEK_UNTIL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
/// Called on every volume / mute change (hud.rs).
pub(crate) fn hud_peek() {
    // The pill fades out by itself after 1.6 s; the window goes once that has played.
    HUD_PEEK_UNTIL.store(now_ms() + 2000, Ordering::Relaxed);
}
#[tauri::command]
fn hover_state() -> bool {
    HOVERING.load(Ordering::Relaxed)
}

/// While held, the island stays open and clickable even if the cursor leaves it.
#[tauri::command]
fn set_hold(state: tauri::State<'_, St>, hold: bool) {
    state.hold.store(hold, Ordering::Relaxed);
}

/// Open the AI panel: show the island, let it take keyboard focus, tell the UI.
fn open_ai(app: &AppHandle, state: &St) {
    if state.hidden.load(Ordering::Relaxed) {
        set_island_hidden(app, state, false, "Search or Ask shortcut");
    }
    set_ai_focus(app, state, true);
    let _ = app.emit("ai://open", ());
}

fn set_ai_focus(app: &AppHandle, state: &St, focused: bool) {
    state.hold.store(focused, Ordering::Relaxed);
    if let Some(win) = app.get_webview_window("island") {
        #[cfg(windows)]
        win::set_activatable(&win, focused);
        if focused {
            let _ = win.set_ignore_cursor_events(false);
            #[cfg(windows)]
            win::bring_to_foreground(&win);
            let _ = win.set_focus();
        }
    }
}

/// The UI opened/closed the AI panel (e.g. Esc, click away, or the menu).
#[tauri::command]
fn ai_focus(app: AppHandle, state: tauri::State<'_, St>, focused: bool) {
    set_ai_focus(&app, &state, focused);
}

#[tauri::command]
fn open_ai_panel(app: AppHandle, state: tauri::State<'_, St>) {
    open_ai(&app, &state);
}

#[tauri::command]
fn glass_start(app: AppHandle, x: f64, y: f64, w: f64, h: f64) {
    glass::start(app, x, y, w, h);
}

/// Search or Ask's width, ahead of its first opening (the glass gets ready at that size).
#[tauri::command]
fn glass_prepare(app: AppHandle, w: f64) {
    glass::prepare(app, w);
}

#[tauri::command]
fn glass_update(x: f64, y: f64, w: f64, h: f64) {
    glass::update(x, y, w, h);
}

#[tauri::command]
fn glass_stop(app: AppHandle) {
    glass::stop(&app);
}

#[tauri::command]
async fn list_outputs() -> Result<Vec<outputs::OutputDevice>, String> {
    tauri::async_runtime::spawn_blocking(outputs::list).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn set_output(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || outputs::set_default(&id)).await.map_err(|e| e.to_string())?
}

/// Lets the UI write to this console window (AI request tracing etc.).
#[tauri::command]
fn ui_log(msg: String) {
    log_line(msg);
}

/// Log a line (stderr; development builds also append it to island-debug.log).
pub(crate) fn log_line(msg: String) {
    eprintln!("[ui] {msg}");
    // Development builds also keep a log file in the project folder, so problems
    // can be looked into after the fact.
    #[cfg(debug_assertions)]
    {
        use std::io::Write;
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("island-debug.log");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
            let _ = writeln!(f, "{t} {msg}");
        }
    }
}

/// How smooth an opening was (frame times), one line each in perf.log next to the settings.
/// It stays on this PC. Kept short: past 200 KB it starts over.
#[tauri::command]
fn perf_note(app: AppHandle, msg: String) {
    write_perf(&app, &msg);
}

pub(crate) fn write_perf(app: &AppHandle, msg: &str) {
    use std::io::Write;
    let Ok(dir) = app.path().app_config_dir() else { return };
    let path = dir.join("perf.log");
    if std::fs::metadata(&path).map(|m| m.len() > 200_000).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    let msg: String = msg.chars().filter(|c| !c.is_control()).take(300).collect();
    let kind = if cfg!(debug_assertions) { "dev" } else { "app" };
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} v{} {kind}, PC up {} min: {msg}", now_ms(), env!("CARGO_PKG_VERSION"), uptime_secs() / 60);
    }
}

fn uptime_secs() -> u64 {
    #[cfg(windows)]
    return unsafe { windows::Win32::System::SystemInformation::GetTickCount64() } / 1000;
    #[cfg(not(windows))]
    u64::MAX
}

#[tauri::command]
fn media_refresh() {
    media::request_refresh();
}

#[tauri::command]
fn get_settings(state: tauri::State<'_, St>) -> Settings {
    state.store.get()
}

#[tauri::command]
fn update_settings(app: AppHandle, state: tauri::State<'_, St>, patch: Value) -> Settings {
    let (old, new) = state.store.update(patch);
    apply_settings(&app, &state, &old, &new);
    new
}

#[tauri::command]
fn reset_settings(app: AppHandle, state: tauri::State<'_, St>) -> Settings {
    let (old, _) = state.store.reset();
    // Resetting preferences isn't reinstalling: Setup stays done.
    let (_, new) = state.store.update(json!({ "setupDone": old.setup_done, "setupNoBrowser": old.setup_no_browser }));
    apply_settings(&app, &state, &old, &new);
    new
}

#[tauri::command]
fn show_context_menu(app: AppHandle, state: tauri::State<'_, St>) -> Result<(), String> {
    let win = app.get_webview_window("island").ok_or("no island window")?;
    let menu = build_context_menu(&app, &win, &state.store.get()).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    win::bring_to_foreground(&win); // lets the menu close when you click elsewhere
    // Lock the island open while the menu is up (the menu blocks until it closes),
    // so moving the cursor onto the menu doesn't make the island collapse behind it.
    state.hold.store(true, Ordering::Relaxed);
    let r = win.popup_menu(&menu).map_err(|e| e.to_string());
    state.hold.store(false, Ordering::Relaxed);
    r
}

/// Setup is done: remember it, switch the island on and say hello.
/// `no_browser`: finished through "My browser isn't listed" (no extension connected).
#[tauri::command]
fn setup_finish(app: AppHandle, state: tauri::State<'_, St>, no_browser: bool) {
    let was_done = state.store.get().setup_done;
    let (old, new) = state.store.update(json!({ "setupDone": true, "setupNoBrowser": no_browser, "setupUpgrade": false }));
    apply_settings(&app, &state, &old, &new);
    if !was_done {
        if let Some(win) = app.get_webview_window("island") {
            let _ = win.set_ignore_cursor_events(true);
            let _ = win.show();
        }
        register_hotkey(&app, "", &new.hide_hotkey);
        register_hotkey(&app, "", &new.ai_hotkey);
        takeover::set_banners(&app, new.notifications && new.takeover);
        let _ = app.emit("island://welcome", ());
    }
    if let Some(w) = app.get_webview_window("setup") {
        let _ = w.destroy();
    }
}

/// Settings > About > "Run Setup again".
#[tauri::command]
async fn open_setup(app: AppHandle) -> Result<(), String> {
    open_setup_window(&app).map_err(|e| e.to_string())
}

/// Must be `async`: on Windows, creating a window from a synchronous command blocks the
/// main thread (the new window stays black and the island can freeze).
#[tauri::command]
async fn open_settings(app: AppHandle) -> Result<(), String> {
    open_settings_window(&app).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct MonitorInfo {
    index: usize,
    label: String,
    primary: bool,
}

#[tauri::command]
fn list_monitors(app: AppHandle) -> Vec<MonitorInfo> {
    let Some(win) = app.get_webview_window("island") else { return vec![] };
    let primary = win.primary_monitor().ok().flatten().map(|m| monitor_key(&m));
    win.available_monitors()
        .unwrap_or_default()
        .iter()
        .enumerate()
        .map(|(i, m)| MonitorInfo {
            index: i,
            label: format!("Display {} — {}×{}", i + 1, m.size().width, m.size().height),
            primary: Some(monitor_key(m)) == primary,
        })
        .collect()
}

#[tauri::command]
fn stats_watch(on: bool) {
    sysmon::watch(on);
}

#[tauri::command]
fn set_hidden(app: AppHandle, state: tauri::State<'_, St>, hidden: bool) {
    set_island_hidden(&app, &state, hidden, "settings");
}

/* ------------------------------------------------------------------- main */

fn main() {
    // Uninstaller / repair: give Windows back its own notification banners, then quit.
    if std::env::args().any(|a| a == "--restore-windows") {
        takeover::restore_from_backup_file();
        return;
    }
    // Started by the installer: start again the ordinary way.
    #[cfg(all(windows, not(debug_assertions)))]
    if win::restarted_from_installer() {
        return;
    }
    // If anything ever crashes, leave a note explaining why (crash.log next to settings.json,
    // plus a crash dump for Windows-level crashes).
    crashlog::init();
    let builder = tauri::Builder::default();
    // Release: one Islander at a time. Opening it again (Start menu, desktop shortcut)
    // brings up Settings in the copy that's already running, like any desktop app, and
    // brings the island back if it was hidden (the tray icon can do that too).
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        let state = app.state::<St>();
        if !state.store.get().setup_done {
            let _ = open_setup_window(app);
            return;
        }
        if state.hidden.load(Ordering::Relaxed) {
            set_island_hidden(app, &state, false, "Islander opened again");
        }
        let _ = open_settings_window(app);
    }));
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let state = app.state::<St>();
                    let s = state.store.get();
                    let is = |hk: &str| Shortcut::from_str(hk).map(|k| k.id() == shortcut.id()).unwrap_or(false);
                    if is(&s.ai_hotkey) {
                        open_ai(app, &state);
                    } else if is(&s.hide_hotkey) {
                        let hidden = state.hidden.load(Ordering::Relaxed);
                        set_island_hidden(app, &state, !hidden, "hide shortcut");
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            localsend::localsend_peers,
            localsend::localsend_scan,
            localsend::localsend_send,
            localsend::localsend_respond,
            localsend::localsend_cancel,
            localsend::localsend_info,
            localsend::localsend_allow_firewall,
            screenrec::rec_start,
            screenrec::rec_status,
            screenrec::rec_pause,
            screenrec::rec_resume,
            screenrec::rec_stop,
            mic::mic_start,
            mic::mic_stop,
            mic::mic_cancel,
            speech::speech_start,
            speech::speech_stop,
            speech::speech_cancel,
            dropin::drop_attach,
            startup::open_extension_folder,
            ext::ext_connected,
            setup_finish,
            open_setup,
            power::power_status,
            power::brightness_get,
            power::brightness_set,
            power::volume_get,
            power::volume_set,
            radios::wifi_state,
            radios::wifi_set,
            radios::wifi_connect,
            radios::wifi_disconnect,
            radios::bt_state,
            radios::bt_set,
            radios::bt_connect,
            radios::airplane_state,
            radios::airplane_set,
            set_hit_rects,
            media_command,
            media_refresh,
            set_hold,
            hover_state,
            ui_log,
            list_outputs,
            set_output,
            ai_focus,
            open_ai_panel,
            glass_prepare,
            glass_start,
            glass_update,
            glass_stop,
            get_settings,
            update_settings,
            reset_settings,
            show_context_menu,
            open_settings,
            set_hidden,
            list_monitors,
            stats_watch,
            perf_note,
            system::sys_state,
            system::sys_mute_toggle,
            system::sys_theme_toggle,
            system::sys_lock,
            system::sys_sleep,
            set_dark_probe,
            dark_around,
            island_scale_now,
            system::sys_screenshot,
            system::launch,
            system::file_icon,
            system::notify_open,
            system::reveal_path,
            dlmgr::download_cancel,
            posters::movie_poster,
            posters::hires_art,
            geo::geo_position,
            island_move_start,
            island_move_ready,
            island_move_place,
            island_land_now,
            island_move_anchor,
            updater::update_check,
            updater::update_status,
            updater::update_install,
            dragout::drag_out,
            shelf::shelf_list,
            shelf::shelf_elevated,
            shelf::shelf_add,
            shelf::shelf_remove,
            shelf::shelf_clear,
            shelf::shelf_open,
            shelf::shelf_reveal,
            shelf::shelf_convert,
            clipboard::clip_list,
            clipboard::clip_copy,
            clipboard::clip_pin,
            clipboard::clip_delete,
            clipboard::clip_clear,
        ])
        .on_menu_event(handle_menu_event)
        .setup(|app| {
            // Development: a restart that didn't shut the old copy down gets replaced.
            #[cfg(all(windows, debug_assertions))]
            win::close_other_instances();
            ui_log(format!("startup: elevated={} exe={:?}", shelf::shelf_elevated(), std::env::current_exe().ok()));
            if shelf::shelf_elevated() {
                eprintln!("NOTE: Islander is running as administrator. Windows blocks dragging files from Explorer onto admin apps, so the Shelf can't receive drops. Start it without admin rights.");
            }
            let path = app.path().app_config_dir().ok().map(|d| d.join("settings.json"));
            let state: St = Arc::new(AppState {
                hit: Mutex::new(HitRects {
                    island: Rect { x: (WIN_W - 126.0) / 2.0, y: 8.0, w: 126.0, h: 37.0 },
                    bubble: None,
                    bubble2: None,
                    edge: Edge::Top,
                }),
                store: Store::load(path),
                hidden: AtomicBool::new(false),
                hold: AtomicBool::new(false),
                monitor_key: Mutex::new(String::new()),
            });
            app.manage(state.clone());

            let win = app.get_webview_window("island").expect("island window missing");
            #[cfg(windows)]
            win::prefer_this_thread();
            // Alt+F4 while the island has focus would close Islander itself. It's passed on to
            // the window underneath (or opens Windows' Shut Down dialog on the desktop) instead.
            // Quitting from the tray doesn't go through here.
            {
                let w2 = win.clone();
                win.on_window_event(move |e| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                        api.prevent_close();
                        #[cfg(windows)]
                        win::pass_alt_f4(&w2);
                    }
                });
            }
            let s = state.store.get();
            settings::FPS.store(s.frame_rate, Ordering::Relaxed);
            // Keep the login entry pointing at this copy (it moves on reinstall/update).
            startup::set(s.launch_at_login);
            // Before sizing it: lifts Windows' screen-size cap on the window (small displays).
            #[cfg(windows)]
            {
                win::watch_display_changes(&win);
                spawn_display_watcher(app.handle().clone());
            }
            place_island(&win, &state, &s, None)?;
            #[cfg(windows)]
            win::apply_overlay_styles(&win);
            #[cfg(all(windows, debug_assertions))]
            {
                let w2 = win.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    ui_log(format!("drop probe: {}", win::probe_drop_targets(&w2)));
                });
            }
            // Everything except the island itself is click-through.
            win.set_ignore_cursor_events(true)?;
            // Dev runs (run-island.bat) skip Setup: it's for people installing the app.
            // To see it in a dev run: set ISLANDER_SETUP=1, or Settings > About > "Run Setup again".
            #[cfg(debug_assertions)]
            let s = if !s.setup_done && std::env::var_os("ISLANDER_SETUP").is_none() {
                ui_log("dev build: skipping Setup (set ISLANDER_SETUP=1 to see it)".to_string());
                state.store.update(json!({ "setupDone": true })).1
            } else {
                s
            };
            // First run (and the first start after the update that added it): Setup comes
            // first, and the island switches on only once it's finished.
            if s.setup_done {
                win.show()?;
                register_hotkey(app.handle(), "", &s.hide_hotkey);
                register_hotkey(app.handle(), "", &s.ai_hotkey);
            } else {
                open_setup_window(app.handle())?;
            }
            spawn_hit_tester(app.handle().clone(), state.clone());
            #[cfg(windows)]
            win::spawn_full_speed();
            // Started together with Windows: warm up again once the rush of other apps starting
            // is over (the first time ran in the middle of it).
            if uptime_secs() < 300 {
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    for wait in [40, 80] {
                        std::thread::sleep(Duration::from_secs(wait));
                        let _ = h.emit("island://rewarm", ());
                    }
                });
            }
            #[cfg(windows)]
            spawn_bg_probe(app.handle().clone(), state.clone());
            media::spawn(app.handle().clone());
            audio::spawn(app.handle().clone());
            audio::meters::spawn(media::mark_dirty);
            // Get Search or Ask's glass capture ready in the background a few seconds after
            // start-up, so even its first opening shows the finished glass straight away.
            if s.ai_glass {
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    glass::warm(h);
                });
            }
            takeover::KEYS.store(s.hud && s.takeover, Ordering::Relaxed);
            takeover::install_exit_guard();
            takeover::spawn_keys();
            takeover::set_banners(app.handle(), s.setup_done && s.notifications && s.takeover);
            ext::set_app(app.handle().clone());
            dlmgr::spawn();
            updater::spawn(app.handle().clone());
            ext::spawn(media::mark_dirty);
            sysmon::spawn(app.handle().clone());
            privacy::spawn(app.handle().clone());
            hud::spawn(app.handle().clone());
            clipboard::spawn(app.handle().clone());
            notify::spawn(app.handle().clone());
            battery::spawn(app.handle().clone());
            power::spawn(app.handle().clone());
            radios::spawn(app.handle().clone());
            localsend::spawn(app.handle().clone(), s.nearby_sharing, s.nearby_name.clone());
            // Tray icon: a way back to Settings, and to show/hide or quit, from the taskbar.
            if let Err(e) = build_tray(app.handle()) {
                log_line(format!("tray: {e}"));
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the island")
        .run(|_app, event| {
            // Quitting: give Windows its own popups back.
            if let tauri::RunEvent::Exit = event {
                takeover::restore_on_exit();
            }
        });
}

/* -------------------------------------------------------------- settings */

fn apply_settings(app: &AppHandle, state: &St, old: &Settings, new: &Settings) {
    settings::FPS.store(new.frame_rate, Ordering::Relaxed);
    takeover::KEYS.store(new.hud && new.takeover, Ordering::Relaxed);
    #[cfg(windows)]
    if (old.hud && old.takeover) && !(new.hud && new.takeover) {
        takeover::restore_osd();
    }
    let banners = |s: &Settings| s.notifications && s.takeover;
    if banners(old) != banners(new) {
        takeover::set_banners(app, banners(new));
    }
    if let Some(win) = app.get_webview_window("island") {
        let moved = old.size_scale != new.size_scale
            || old.auto_scale != new.auto_scale
            || old.offset_x != new.offset_x
            || old.offset_y != new.offset_y
            || old.monitor != new.monitor;
        if moved {
            let _ = place_island(&win, state, new, None);
        }
    }
    if old.show_in_recordings != new.show_in_recordings {
        screenrec::island_in_recording(app, new.show_in_recordings);
    }
    if old.launch_at_login != new.launch_at_login {
        startup::set(new.launch_at_login);
    }
    if old.nearby_sharing != new.nearby_sharing || old.nearby_name != new.nearby_name {
        localsend::configure(new.nearby_sharing, &new.nearby_name);
    }
    if old.hide_hotkey != new.hide_hotkey {
        register_hotkey(app, &old.hide_hotkey, &new.hide_hotkey);
    }
    if old.ai_hotkey != new.ai_hotkey {
        register_hotkey(app, &old.ai_hotkey, &new.ai_hotkey);
    }
    let _ = app.emit("settings://changed", new);
}

fn register_hotkey(app: &AppHandle, old: &str, new: &str) {
    let gs = app.global_shortcut();
    if let Ok(sc) = Shortcut::from_str(old) {
        let _ = gs.unregister(sc);
    }
    if new.trim().is_empty() {
        return;
    }
    match Shortcut::from_str(new) {
        Ok(sc) => {
            if gs.register(sc).is_err() {
                // Usually the previous instance hasn't released it yet (dev restarts): retry.
                let app = app.clone();
                let new = new.to_string();
                std::thread::spawn(move || {
                    for _ in 0..20 {
                        std::thread::sleep(Duration::from_millis(500));
                        if app.global_shortcut().register(sc).is_ok() {
                            return;
                        }
                    }
                    eprintln!("could not register hotkey {new} (another app is using it)");
                });
            }
        }
        Err(e) => eprintln!("invalid hotkey {new}: {e}"),
    }
}

/// Islander's icon in the taskbar's notification area. Left-click opens Settings; the menu
/// shows or hides the island, opens Settings, or quits.
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let toggle = MenuItem::with_id(app, "tray_toggle", "Show / hide island", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "tray_settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray_quit", "Quit Islander", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&toggle, &settings, &sep, &quit])?;
    let mut tray = TrayIconBuilder::with_id("islander")
        .tooltip("Islander")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            // Until Setup is finished the island isn't on yet: anything but Quit brings Setup back.
            "tray_toggle" | "tray_settings" if !app.state::<St>().store.get().setup_done => {
                let _ = open_setup_window(app);
            }
            "tray_toggle" => {
                let state = app.state::<St>();
                let hide = !state.hidden.load(Ordering::Relaxed);
                set_island_hidden(app, &state, hide, "tray menu");
            }
            "tray_settings" => {
                let _ = open_settings_window(app);
            }
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                let app = tray.app_handle();
                let _ = if app.state::<St>().store.get().setup_done { open_settings_window(app) } else { open_setup_window(app) };
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn set_island_hidden(app: &AppHandle, state: &St, hidden: bool, why: &str) {
    let was = state.hidden.swap(hidden, Ordering::Relaxed);
    if was != hidden {
        log_line(format!("island {} ({why})", if hidden { "hidden" } else { "shown" }));
    }
    if let Some(win) = app.get_webview_window("island") {
        if hidden {
            HOVERING.store(false, Ordering::Relaxed);
            let _ = app.emit("island://hover", false);
            let _ = win.set_ignore_cursor_events(true);
            if was {
                park(&win, false);
            } else {
                // Say it before going: a hidden island leaves nothing on screen, so without this
                // a stray shortcut press looks like the app vanished. The island shows how to
                // bring it back, then parks itself (unless it was brought back meanwhile).
                let hotkey = state.store.get().hide_hotkey;
                let _ = app.emit("island://hiding", hotkey);
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(HIDE_NOTICE_MS));
                    let state = app.state::<St>();
                    if state.hidden.load(Ordering::Relaxed) {
                        if let Some(win) = app.get_webview_window("island") {
                            park(&win, false);
                        }
                    }
                });
            }
        } else {
            let _ = win.set_ignore_cursor_events(true);
            park(&win, true);
        }
    }
    let _ = app.emit("island://hidden", hidden);
}

/// How long the island shows "hidden — press … to bring it back" before it goes.
const HIDE_NOTICE_MS: u64 = 2600;

/* ------------------------------------------------------------- placement */

fn monitor_key(m: &Monitor) -> String {
    format!("{}@{},{}", m.name().cloned().unwrap_or_default(), m.position().x, m.position().y)
}

/// Which monitor the settings ask for. `follow` = the one under the cursor (passed in).
fn pick_monitor(win: &WebviewWindow, s: &Settings, follow: Option<Monitor>) -> Option<Monitor> {
    match s.monitor.as_str() {
        "follow" => follow.or_else(|| {
            let c = win.cursor_position().ok()?;
            win.monitor_from_point(c.x, c.y).ok().flatten()
        }),
        "primary" => None,
        idx => idx
            .parse::<usize>()
            .ok()
            .and_then(|i| win.available_monitors().ok()?.into_iter().nth(i)),
    }
    .or_else(|| win.primary_monitor().ok().flatten())
}

/// After a resolution, scaling or monitor-layout change, put the island back in place on
/// its display (it kept its old pixel position and size, so it could end up off-centre,
/// half off-screen or on the wrong monitor). Waits for the change to settle first:
/// Windows sends several messages while it switches modes.
#[cfg(windows)]
fn spawn_display_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(400));
        if !win::DISPLAY_CHANGED.swap(false, Ordering::Relaxed) {
            continue;
        }
        // Let the mode switch finish (more messages may follow), then place once.
        loop {
            std::thread::sleep(Duration::from_millis(1200));
            if !win::DISPLAY_CHANGED.swap(false, Ordering::Relaxed) {
                break;
            }
        }
        if MOVING.load(Ordering::Relaxed) {
            continue;
        }
        let Some(w) = app.get_webview_window("island") else { continue };
        let state = app.state::<St>();
        let s = state.store.get();
        let here = w.current_monitor().ok().flatten();
        log_line("display changed: placing the island again".to_string());
        let _ = place_island(&w, &state, &s, here);
    });
}

/// Size the window for the current scale and put it at the top-centre of the chosen monitor.
fn place_island(win: &WebviewWindow, state: &St, s: &Settings, follow: Option<Monitor>) -> tauri::Result<()> {
    let Some(mon) = pick_monitor(win, s, follow) else { return Ok(()) };
    let fit = screen_factor(&mon, s);
    let old = f64::from_bits(SCREEN_FACTOR.swap(fit.to_bits(), Ordering::Relaxed));
    let k = island_scale(&mon, s);
    let (w, h) = (WIN_W * k, WIN_H * k);
    win.set_size(LogicalSize::new(w, h))?;
    // The page draws everything at this scale (and reports the island's area in it).
    let _ = win.emit("island://scale", k);
    if (old - fit).abs() > 0.001 {
        log_line(format!("fit to screen: {:.2} on {:?}", fit, mon.name()));
    }
    let pos = dock_position(&mon, s);
    win.set_position(pos)?;
    log_line(format!(
        "place: dock {} {} on {:?} ({}x{} at {},{}; setting {:?}, offset {},{}) -> window at {},{}",
        s.dock, s.dock_along, mon.name(), mon.size().width, mon.size().height, mon.position().x, mon.position().y, s.monitor, s.offset_x, s.offset_y, pos.x, pos.y
    ));
    *state.monitor_key.lock().unwrap() = monitor_key(&mon);
    Ok(())
}

/// Where the island window goes for its dock: flush against that screen edge (the island
/// sits against the matching edge of its window), at the start, centre or end of it.
/// The top edge uses the whole display; the others stay clear of the taskbar.
fn dock_position(mon: &Monitor, s: &Settings) -> PhysicalPosition<i32> {
    let scale = mon.scale_factor();
    let k = island_scale(mon, s);
    let w = (WIN_W * k * scale).round() as i32;
    let h = (WIN_H * k * scale).round() as i32;
    let (mx, my) = (mon.position().x, mon.position().y);
    let mw = mon.size().width as i32;
    let wa = mon.work_area();
    let (wx, wy, ww, wh) = (wa.position.x, wa.position.y, wa.size.width as i32, wa.size.height as i32);
    let along = |lo: i32, len: i32, size: i32| match s.dock_along.as_str() {
        "start" => lo,
        "end" => lo + len - size,
        _ => lo + (len - size) / 2,
    };
    match s.dock.as_str() {
        "bottom" => PhysicalPosition::new(along(wx, ww, w), wy + wh - h),
        "left" => PhysicalPosition::new(wx, along(wy, wh, h)),
        "right" => PhysicalPosition::new(wx + ww - w, along(wy, wh, h)),
        _ => {
            let nudge = if s.dock_along == "center" { (s.offset_x * scale).round() as i32 } else { 0 };
            PhysicalPosition::new(along(mx, mw, w) + nudge, my + (s.offset_y * scale).round() as i32)
        }
    }
}

/* ------------------------------------------------------------ moving the island */
//
// Press and hold the island (or right-click → Move Island…): it lifts and follows the
// mouse, glowing drop zones appear along every screen edge, and letting go docks it to
// the nearest one — top, bottom, left or right, at the start, middle or end.

static MOVING: AtomicBool = AtomicBool::new(false);

/* ------------------------------------------------------------ fitting to the screen */

/// The island is designed on a 1440-pixel-tall screen (logical px, after Windows' display
/// scaling). On other screens it's scaled by the square root of the height ratio: it keeps
/// roughly the same share of a big screen without getting tiny or unreadable on a small one.
const DESIGN_H: f64 = 1440.0;
/// The current screen's factor (f64 bits), for code that has no monitor at hand.
static SCREEN_FACTOR: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0x3FF0_0000_0000_0000); // 1.0

fn screen_factor(mon: &Monitor, s: &Settings) -> f64 {
    if !s.auto_scale {
        return 1.0;
    }
    let h = mon.size().height as f64 / mon.scale_factor().max(0.5);
    if h <= 0.0 {
        return 1.0;
    }
    // Rounded to 5 %, so tiny differences between screens don't resize anything.
    ((h / DESIGN_H).sqrt().clamp(0.85, 1.3) * 20.0).round() / 20.0
}

/// Size setting × fit-to-screen for this monitor: what the island window is drawn at.
fn island_scale(mon: &Monitor, s: &Settings) -> f64 {
    s.size_scale * screen_factor(mon, s)
}

/// The same, for the screen the island is on now.
fn current_island_scale(s: &Settings) -> f64 {
    s.size_scale * f64::from_bits(SCREEN_FACTOR.load(Ordering::Relaxed))
}

/// The page asks once at start-up (later changes arrive as "island://scale").
#[tauri::command]
fn island_scale_now(state: tauri::State<'_, St>) -> f64 {
    current_island_scale(&state.store.get())
}
/// Where the island's centre is inside its window (logical px), so it stays under the cursor.
static ANCHOR: std::sync::Mutex<(f64, f64)> = std::sync::Mutex::new((WIN_W / 2.0, 26.0));

/// `glide`: the page is moving the island there over the next moment (a new edge came near),
/// so the window makes up for it with the same motion. Otherwise it's there already.
#[tauri::command]
fn island_move_anchor(x: f64, y: f64, glide: Option<bool>) {
    *ANCHOR.lock().unwrap() = (x, y);
    if glide != Some(true) {
        ANCHOR_JUMP.store(true, Ordering::SeqCst);
    }
}
static ANCHOR_JUMP: AtomicBool = AtomicBool::new(false);

/// `click`: from the menu — follow the mouse until the next click. Otherwise (press and
/// hold) until the button is released.
/// Set when the drop-zone layer (or the island) is clicked while placing by click. A quick
/// tap — a touchpad tap-to-click especially — can come and go between two polls of the
/// mouse button, so the click itself tells us.
static PLACE_NOW: AtomicBool = AtomicBool::new(false);
/// The page has let go of the island inside its window and it's on its way to its spot there:
/// the window glides to its own place at the same moment (see `Glide`).
static LANDED: AtomicBool = AtomicBool::new(false);
/// The window is gliding into place after a drop (nothing else may move it meanwhile).
static GLIDING: AtomicBool = AtomicBool::new(false);
/// Set by a drop: when, and where the cursor was. Until the cursor really moves again, it
/// resting on the island doesn't count as pointing at it (see the hit tester).
static DROPPED: Mutex<Option<(Instant, f64, f64)>> = Mutex::new(None);

/// (x, y): the island's spot inside the window, where the page is moving it to.
#[tauri::command]
fn island_land_now(x: f64, y: f64) {
    *ANCHOR.lock().unwrap() = (x, y);
    LANDED.store(true, Ordering::SeqCst);
}
#[tauri::command]
fn island_move_place() {
    PLACE_NOW.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn island_move_start(app: AppHandle, click: bool) {
    start_move(&app, click);
}

fn start_move(app: &AppHandle, click: bool) {
    if MOVING.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = app.emit("move://begin", ());
    let app = app.clone();
    std::thread::spawn(move || {
        #[cfg(windows)]
        let glide = run_move(&app, click);
        #[cfg(not(windows))]
        let _ = click;
        #[cfg(windows)]
        GLIDING.store(glide.is_some(), Ordering::SeqCst);
        *DROPPED.lock().unwrap() = Some((Instant::now(), 0.0, 0.0));
        MOVING.store(false, Ordering::SeqCst);
        let _ = app.emit("move://end", ());
        // The move is over (hovering and picking it up again work from here on) while the
        // window is still gliding home.
        #[cfg(windows)]
        if let Some(g) = glide {
            g.run(&app);
        }
    });
}

/// The end of a move. The island has to go from the cursor to its docking spot, which is
/// somewhere else both on screen and inside its window. It used to happen in one step: the
/// window jumped to its place while the page shifted the island back by the same distance, and
/// whenever one of the two reached the screen a frame before the other, the island flashed up
/// hundreds of pixels away. Now nothing jumps: the island springs home on screen, and the
/// window is wherever that puts it, given where the island is inside it. (Usually it's at its
/// spot inside already, moved there while it was carried, and only the window moves.)
#[cfg(windows)]
struct Glide {
    win: WebviewWindow,
    /// The island's centre on screen (px), and how fast it was going (px/s).
    from: (f64, f64),
    speed: (f64, f64),
    /// Its centre inside the window (logical px), still on its way to ANCHOR.
    held: (f64, f64),
    held_speed: (f64, f64),
    scale: f64,
    to: PhysicalPosition<i32>,
    old: Option<Settings>,
    new: Settings,
}

/// One step of the motion the page uses for the island inside its window (CARRY in Island.tsx:
/// stiffness 14², damping 2 × 14, so it never overshoots). Returns how far it moved.
#[cfg(windows)]
fn carry_step(x: &mut f64, v: &mut f64, goal: f64, dt: f64) -> f64 {
    const W: f64 = 14.0;
    *v += (W * W * (goal - *x) - 2.0 * W * *v) * dt;
    *x += *v * dt;
    *v * dt
}

#[cfg(windows)]
impl Glide {
    fn run(mut self, app: &AppHandle) {
        // The same spring as LAND in Island.tsx (stiffness 420, damping 36, mass 0.9).
        let (w0, z) = ((420.0f64 / 0.9).sqrt(), 36.0 / (2.0 * (420.0f64 * 0.9).sqrt()));
        let wd = w0 * (1.0 - z * z).sqrt();
        let axis = |from: f64, to: f64, speed: f64| {
            let x0 = from - to;
            // Keep the momentum of the throw, but not enough to shoot past the edge.
            let v0 = if x0 * speed < 0.0 { speed.signum() * speed.abs().min(0.85 * w0 * x0.abs()) } else { speed.clamp(-900.0, 900.0) };
            move |t: f64| to + (-z * w0 * t).exp() * (x0 * (wd * t).cos() + (v0 + z * w0 * x0) / wd * (wd * t).sin())
        };
        let spot = *ANCHOR.lock().unwrap();
        let x = axis(self.from.0, self.to.x as f64 + spot.0 * self.scale, self.speed.0);
        let y = axis(self.from.1, self.to.y as f64 + spot.1 * self.scale, self.speed.1);
        let mut prev = Instant::now();
        let hwnd = self.win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        let mut pace = win::FramePace::new(self.win.current_monitor().ok().flatten().as_ref().and_then(|m| m.name()));
        let t0 = Instant::now();
        let mut last = (i32::MIN, i32::MIN);
        loop {
            let t = t0.elapsed().as_secs_f64();
            // Picked up again: it's the new move's window now.
            if MOVING.load(Ordering::SeqCst) {
                GLIDING.store(false, Ordering::SeqCst);
                return;
            }
            if t > 0.7 {
                break;
            }
            let dt = prev.elapsed().as_secs_f64().clamp(0.0, 0.05);
            prev = Instant::now();
            carry_step(&mut self.held.0, &mut self.held_speed.0, spot.0, dt);
            carry_step(&mut self.held.1, &mut self.held_speed.1, spot.1, dt);
            let at = ((x(t) - self.held.0 * self.scale).round() as i32, (y(t) - self.held.1 * self.scale).round() as i32);
            if at != last {
                last = at;
                win::move_raw(hwnd, at.0, at.1);
            }
            pace.wait();
        }
        let _ = self.win.set_position(self.to);
        let state = app.state::<St>();
        match self.old {
            Some(old) => apply_settings(app, &state, &old, &self.new),
            None => {
                let _ = place_island(&self.win, &state, &self.new, None);
            }
        }
        // Dropped on a screen of another size: refit the island to it.
        if let Some(mon) = self.win.current_monitor().ok().flatten() {
            let s = state.store.get();
            if (screen_factor(&mon, &s) - f64::from_bits(SCREEN_FACTOR.load(Ordering::Relaxed))).abs() > 0.001 {
                let _ = place_island(&self.win, &state, &s, Some(mon));
            }
        }
        GLIDING.store(false, Ordering::SeqCst);
    }
}

/// The nearest screen edge to the cursor, and which third of it.
fn zone_at(mon: &Monitor, x: i32, y: i32) -> (&'static str, &'static str) {
    let (mx, my) = (mon.position().x, mon.position().y);
    let (mw, mh) = (mon.size().width as i32, mon.size().height as i32);
    let edges = [("top", y - my), ("bottom", my + mh - y), ("left", x - mx), ("right", mx + mw - x)];
    let dock = edges.iter().min_by_key(|e| e.1).map(|e| e.0).unwrap_or("top");
    let t = if dock == "top" || dock == "bottom" { (x - mx) as f64 / mw as f64 } else { (y - my) as f64 / mh as f64 };
    let along = if t < 1.0 / 3.0 {
        "start"
    } else if t > 2.0 / 3.0 {
        "end"
    } else {
        "center"
    };
    (dock, along)
}

/// The island is being held down and may be picked up in a moment: get the drop-zone layer
/// ready. Making it takes the UI thread a while, which used to stall the start of the first move.
#[tauri::command]
fn island_move_ready(app: AppHandle) {
    prepare_zones(&app);
}

/// Make the layer in the background if it isn't there. It's only needed while moving: it's
/// freed again a minute after it was last used, instead of keeping a hidden page in memory.
fn prepare_zones(app: &AppHandle) {
    static USED: Mutex<Option<Instant>> = Mutex::new(None);
    let waiting = USED.lock().unwrap().replace(Instant::now()).is_some();
    if waiting {
        return; // there already, with something keeping an eye on it
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let _ = zones_window(&app);
        loop {
            std::thread::sleep(Duration::from_secs(10));
            let mut used = USED.lock().unwrap();
            if MOVING.load(Ordering::Relaxed) {
                *used = Some(Instant::now());
            } else if used.map_or(true, |t| t.elapsed() > Duration::from_secs(60)) {
                *used = None;
                break;
            }
        }
        if let Some(z) = app.get_webview_window("zones") {
            let _ = z.destroy();
        }
    });
}

/// The full-screen layer that shows the drop zones while moving (made on first use).
fn zones_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window("zones") {
        return Some(w);
    }
    let w = WebviewWindowBuilder::new(app, "zones", WebviewUrl::default())
        .title("Islander zones")
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .additional_browser_args(BROWSER_ARGS)
        .build()
        .ok()?;
    let _ = w.set_ignore_cursor_events(true);
    Some(w)
}

/// The fullscreen volume pill's own window (FsVolume.tsx): transparent, always on top,
/// click-through and never focused. It only ever draws the volume pill, so changing the
/// volume over a game or video never brings the island itself up.
const FSVOL_W: f64 = 320.0;
const FSVOL_H: f64 = 84.0;
fn fsvol_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window("fsvol") {
        return Some(w);
    }
    let w = WebviewWindowBuilder::new(app, "fsvol", WebviewUrl::default())
        .title("Islander volume")
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .inner_size(FSVOL_W, FSVOL_H)
        .additional_browser_args(BROWSER_ARGS)
        .build()
        .ok()?;
    let _ = w.set_ignore_cursor_events(true);
    #[cfg(windows)]
    win::apply_overlay_styles(&w);
    Some(w)
}

/// Put the pill window at the top centre of the monitor the island is on.
fn place_fsvol(island: &WebviewWindow, fv: &WebviewWindow) {
    let Ok(Some(m)) = island.current_monitor() else { return };
    let s = m.scale_factor();
    let (mx, my) = (m.position().x, m.position().y);
    let mw = m.size().width as f64;
    let w = (FSVOL_W * s).round();
    let _ = fv.set_size(PhysicalSize::new(w as u32, (FSVOL_H * s).round() as u32));
    let _ = fv.set_position(PhysicalPosition::new(mx + ((mw - w) / 2.0).round() as i32, my));
}

#[cfg(windows)]
fn run_move(app: &AppHandle, click: bool) -> Option<Glide> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let win = app.get_webview_window("island")?;
    let state = app.state::<St>();
    let ss = current_island_scale(&state.store.get());
    let pressed = |vk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY| unsafe { (GetAsyncKeyState(vk.0 as i32) as u16) & 0x8000 != 0 };
    prepare_zones(app); // normally there already: made while the button was being held
    let mut zones: Option<WebviewWindow> = None;
    let mut zones_on: Option<String> = None; // display the zones layer is showing on
    let mut last: Option<(&'static str, &'static str, Monitor)> = None;
    let mut seen_down = !click;
    let mut cancelled = false;
    // The island keeps the spot inside its window where it was picked up (ANCHOR, set by
    // the frontend); the window trails the cursor with a little weight.
    let anchor = || *ANCHOR.lock().unwrap();
    let mut pos = win.outer_position().map(|p| (p.x as f64, p.y as f64)).unwrap_or((0.0, 0.0));
    let mut scale = win.scale_factor().unwrap_or(1.0);
    let mut prev = Instant::now();
    let t0 = prev;
    // Forget the click that started this (choosing Move Island…), so only a new one places it.
    unsafe {
        let _ = GetAsyncKeyState(VK_LBUTTON.0 as i32);
    }
    PLACE_NOW.store(false, Ordering::SeqCst);
    // Where on the island it was grabbed (from its centre, px). It stays under the cursor right
    // there: centring it on the cursor made it hop, usually upwards, the moment it lifted. Only
    // when that point ends up outside the pill (picked up while open, it shrinks to a pill)
    // does it move, with the same motion as the shrinking, to just inside the pill's edge.
    let mut grab = (0.0f64, 0.0f64);
    let mut grab_speed = (0.0f64, 0.0f64);
    if !click {
        let mut p = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut p);
        }
        let (cx, cy) = anchor();
        grab = (p.x as f64 - pos.0 - cx * scale, p.y as f64 - pos.1 - cy * scale);
    }
    // Asked once: these questions go to the UI thread and wait for its answer.
    let screens = win.available_monitors().unwrap_or_default();
    let screen_at = |x: i32, y: i32| {
        screens.iter().find(|m| {
            let (p, z) = (m.position(), m.size());
            x >= p.x && y >= p.y && x < p.x + z.width as i32 && y < p.y + z.height as i32
        })
    };
    let hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    win::prefer_this_thread();
    let mut pace = win::FramePace::new(win.current_monitor().ok().flatten().as_ref().and_then(|m| m.name()));
    let mut put = (i32::MIN, i32::MIN);
    let mut speed = (0.0f64, 0.0f64);
    // Where the island is inside the window right now, following ANCHOR like the page does.
    let mut held = anchor();
    let mut held_speed = (0.0f64, 0.0f64);
    ANCHOR_JUMP.store(false, Ordering::SeqCst);
    let mut start: Option<(i32, i32)> = None;
    let mut told: Option<(&'static str, &'static str)> = None;
    let home = {
        let s = state.store.get();
        (s.dock.clone(), s.dock_along.clone())
    };
    loop {
        pace.wait();
        let dt = prev.elapsed().as_secs_f64().clamp(0.001, 0.05);
        prev = Instant::now();
        if pressed(VK_ESCAPE) || t0.elapsed() > Duration::from_secs(90) {
            cancelled = true;
            break;
        }
        let down = pressed(VK_LBUTTON);
        // Bit 0: pressed since the last check, so a click quicker than our 6 ms poll still counts.
        let tapped = unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 1 != 0 };
        if click {
            if PLACE_NOW.swap(false, Ordering::SeqCst) {
                break;
            }
            if down || tapped {
                seen_down = true;
            }
            if !down && seen_down {
                break;
            }
        } else if !down {
            break;
        }
        let mut p = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut p);
        }
        let Some(mon) = screen_at(p.x, p.y).cloned() else { continue };
        scale = mon.scale_factor();
        let spot = anchor();
        if ANCHOR_JUMP.swap(false, Ordering::SeqCst) {
            // (Moving from the menu: the page tells where it is a moment after the start.)
            held = spot;
            held_speed = (0.0, 0.0);
        }
        // The window moves back by exactly what the island moves forward in it, at once (not
        // through the trailing below): on screen the island stays with the cursor.
        pos.0 -= carry_step(&mut held.0, &mut held_speed.0, spot.0, dt) * scale;
        pos.1 -= carry_step(&mut held.1, &mut held_speed.1, spot.1, dt) * scale;
        let (cx, cy) = held;
        let upright = matches!(&last, Some((d, _, _)) if *d == "left" || *d == "right");
        let (long, short) = (50.0 * ss * scale, 10.0 * ss * scale);
        let (hx, hy) = if upright { (short, long) } else { (long, short) };
        let pull = |x: &mut f64, v: &mut f64, half: f64| {
            // Critically damped, and a moment after the page starts shrinking: any quicker and
            // an open panel rises before it gets smaller.
            const W: f64 = 14.0;
            if t0.elapsed() < Duration::from_millis(45) {
                return;
            }
            let goal = x.clamp(-half, half);
            *v += (W * W * (goal - *x) - 2.0 * W * *v) * dt;
            *x += *v * dt;
        };
        pull(&mut grab.0, &mut grab_speed.0, hx);
        pull(&mut grab.1, &mut grab_speed.1, hy);
        let target = (p.x as f64 - grab.0 - cx * scale, p.y as f64 - grab.1 - cy * scale);
        // Right with the cursor: only enough easing to take the grain out of the mouse's steps.
        // (It used to trail by 40 ms, for weight; it felt like lag.)
        let k = 1.0 - (-dt / 0.008).exp();
        let was = (pos.0 + cx * scale, pos.1 + cy * scale);
        pos.0 += (target.0 - pos.0) * k;
        pos.1 += (target.1 - pos.1) * k;
        speed = (speed.0 * 0.7 + (pos.0 + cx * scale - was.0) / dt * 0.3, speed.1 * 0.7 + (pos.1 + cy * scale - was.1) / dt * 0.3);
        let at = (pos.0.round() as i32, pos.1.round() as i32);
        if at != put {
            put = at;
            win::move_raw(hwnd, at.0, at.1);
        }
        // Drop zones on the display under the cursor.
        if zones.is_none() {
            zones = app.get_webview_window("zones");
        }
        let key = monitor_key(&mon);
        if let Some(z) = &zones {
            if zones_on.as_deref() != Some(key.as_str()) {
                let _ = z.set_position(*mon.position());
                let _ = z.set_size(*mon.size());
                // Placing by click (Move Island… in the menu or Settings): the layer catches that
                // click, so it doesn't also click whatever app is under the cursor.
                let _ = z.set_ignore_cursor_events(!click);
                let _ = z.show();
                // Keep the island above its own drop zones.
                win::stack_above(&win, Some(z));
                zones_on = Some(key);
                let _ = app.emit("move://begin", ());
            }
        }
        let (dock, along) = zone_at(&mon, p.x, p.y);
        // (Not while it has only just been picked up from there: nothing changes yet.)
        let from = *start.get_or_insert((p.x, p.y));
        let away = click || (p.x - from.0).abs().max((p.y - from.1).abs()) as f64 > 40.0 * scale;
        if told != Some((dock, along)) && (away || (dock, along) != (home.0.as_str(), home.1.as_str())) {
            told = Some((dock, along));
            let _ = app.emit("move://zone", json!({ "dock": dock, "along": along }));
        }
        last = Some((dock, along, mon));
    }
    if let Some(z) = &zones {
        let _ = z.hide();
        let _ = z.set_ignore_cursor_events(true);
    }
    // Where the window goes: the chosen spot, or back where it was (Esc).
    let (old, new, to) = match last.filter(|_| !cancelled) {
        Some((dock, along, mon)) => {
            let old_s = state.store.get();
            let mut patch = json!({ "dock": dock, "dockAlong": along, "offsetX": 0.0, "offsetY": 0.0, "moveTipShown": true });
            if old_s.monitor != "follow" {
                let key = monitor_key(&mon);
                let primary = win.primary_monitor().ok().flatten().map(|m| monitor_key(&m));
                patch["monitor"] = json!(if primary.as_deref() == Some(key.as_str()) {
                    "primary".to_string()
                } else {
                    win.available_monitors().unwrap_or_default().iter().position(|m| monitor_key(m) == key).map(|i| i.to_string()).unwrap_or_else(|| "primary".into())
                });
            }
            let (old, new) = state.store.update(patch);
            let to = dock_position(&mon, &new);
            (Some(old), new, to)
        }
        None => {
            let s = state.store.get();
            let mon = pick_monitor(&win, &s, None)?;
            let to = dock_position(&mon, &s);
            (None, s, to)
        }
    };
    // The page lets go of the island (it knows the new edge from this), then the window follows.
    LANDED.store(false, Ordering::SeqCst);
    let _ = app.emit("move://landing", json!({ "dock": new.dock, "along": new.dock_along }));
    let asked = Instant::now();
    while !LANDED.load(Ordering::SeqCst) && asked.elapsed() < Duration::from_millis(150) {
        std::thread::sleep(Duration::from_millis(1));
    }
    // The page needs the new edge before the move ends; the rest is applied once it's home.
    let _ = app.emit("settings://changed", &new);
    let from = (pos.0 + held.0 * scale, pos.1 + held.1 * scale);
    Some(Glide { win, from, speed, held, held_speed, scale, to, old, new })
}

/* ------------------------------------------------------------ dark surroundings */

/// Once a second, look at the screen just beside the island (two thin strips left and right
/// of it, a little way out so its shadow isn't counted). When it's near black (a black wallpaper, a dark app) a black
/// island would vanish into it, so the page shows the island's thin outline then.
#[cfg(windows)]
fn spawn_bg_probe(app: AppHandle, state: St) {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, DIB_RGB_COLORS, SRCCOPY,
    };
    std::thread::spawn(move || {
        let mut dark: Option<bool> = None;
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            // Only while the outline could matter: the island idle as the notch.
            if !DARK_PROBE.load(Ordering::Relaxed) || !ISLAND_SHOWN.load(Ordering::Relaxed) || MOVING.load(Ordering::Relaxed) {
                continue;
            }
            let Some(win) = app.get_webview_window("island") else { continue };
            let (Ok(origin), Ok(scale)) = (win.outer_position(), win.scale_factor()) else { continue };
            let i = state.hit.lock().unwrap().island;
            if i.w <= 0.0 || i.h <= 0.0 {
                continue;
            }
            // The island on screen (physical px), and the ring around it we look at.
            let (ix, iy) = (origin.x + (i.x * scale).round() as i32, origin.y + (i.y * scale).round() as i32);
            let (iw, ih) = ((i.w * scale).round() as i32, (i.h * scale).round() as i32);
            // Idle as the notch, the island itself is only a tiny seed inside the drop drawn at
            // the screen edge (66 px wide, 16 deep), so look beside the drop, not the seed.
            let (cx, half) = (ix + iw / 2, (iw / 2).max((34.0 * scale).round() as i32));
            let (ix, iw) = (cx - half, 2 * half);
            let gap = (14.0 * scale).round() as i32; // a little way out, past any soft edge
            let band = (12.0 * scale).round().max(2.0) as i32;
            let (bx, by) = (ix - gap - band, iy.min(origin.y + (2.0 * scale) as i32).max(origin.y));
            let (bw, bh) = (iw + 2 * (gap + band), ((iy - by) + ih).max((18.0 * scale).round() as i32));
            if bw <= 0 || bh <= 0 || bw > 4000 || bh > 2000 {
                continue;
            }
            let lum = unsafe {
                let screen = GetDC(None);
                if screen.is_invalid() {
                    continue;
                }
                let mem = CreateCompatibleDC(Some(screen));
                let bmp = CreateCompatibleBitmap(screen, bw, bh);
                let old = SelectObject(mem, bmp.into());
                let ok = BitBlt(mem, 0, 0, bw, bh, Some(screen), bx, by, SRCCOPY).is_ok();
                SelectObject(mem, old);
                let mut bmi = BITMAPINFO::default();
                bmi.bmiHeader = BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: bw,
                    biHeight: -bh,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                };
                let mut px = vec![0u8; (bw * bh * 4) as usize];
                let rows = if ok { GetDIBits(mem, bmp, 0, bh as u32, Some(px.as_mut_ptr() as _), &mut bmi, DIB_RGB_COLORS) } else { 0 };
                let _ = DeleteObject(bmp.into());
                let _ = DeleteDC(mem);
                ReleaseDC(None, screen);
                if rows == 0 {
                    continue;
                }
                // Average brightness of the two strips beside the island.
                let (mut sum, mut n) = (0f64, 0u32);
                for y in (0..bh).step_by(2) {
                    for x in (0..bw).step_by(2) {
                        if x >= band && x < bw - band {
                            continue;
                        }
                        let o = ((y * bw + x) * 4) as usize;
                        let (b, g, r) = (px[o] as f64, px[o + 1] as f64, px[o + 2] as f64);
                        sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
                        n += 1;
                    }
                }
                if n == 0 {
                    continue;
                }
                sum / n as f64
            };
            // Hysteresis, so a wallpaper right at the edge doesn't make the outline blink.
            // (Dark greys count too: a black drop is hard to see on anything below about #303030.)
            let now = match dark {
                Some(true) => lum < 56.0,
                _ => lum < 40.0,
            };
            if dark != Some(now) {
                dark = Some(now);
                DARK_AROUND.store(now, Ordering::Relaxed);
                let _ = app.emit("island://dark-around", now);
            }
        }
    });
}

/// The page asks when it loads (the answer may have come before it was listening).
static DARK_AROUND: AtomicBool = AtomicBool::new(false);
/// The page says when the island is idle as the notch (the only time the check matters).
static DARK_PROBE: AtomicBool = AtomicBool::new(false);
#[tauri::command]
fn set_dark_probe(on: bool) {
    DARK_PROBE.store(on, Ordering::Relaxed);
}
#[tauri::command]
fn dark_around() -> bool {
    DARK_AROUND.load(Ordering::Relaxed)
}

/* ------------------------------------------------------------ hit testing */

/// Cursor and island window position/size, in physical pixels.
struct Geometry {
    cx: f64,
    cy: f64,
    ox: i32,
    oy: i32,
    w: f64,
    h: f64,
}

#[cfg(windows)]
fn window_geometry(win: &WebviewWindow) -> Option<Geometry> {
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowRect};
    let h = win.hwnd().ok()?;
    let hwnd = HWND(h.0 as _);
    let (mut p, mut r) = (POINT::default(), RECT::default());
    unsafe {
        GetCursorPos(&mut p).ok()?;
        GetWindowRect(hwnd, &mut r).ok()?;
    }
    Some(Geometry {
        cx: p.x as f64,
        cy: p.y as f64,
        ox: r.left,
        oy: r.top,
        w: (r.right - r.left) as f64,
        h: (r.bottom - r.top) as f64,
    })
}

#[cfg(not(windows))]
fn window_geometry(win: &WebviewWindow) -> Option<Geometry> {
    let (c, o, z) = (win.cursor_position().ok()?, win.outer_position().ok()?, win.outer_size().ok()?);
    Some(Geometry { cx: c.x, cy: c.y, ox: o.x, oy: o.y, w: z.width as f64, h: z.height as f64 })
}

/// A transparent window would normally swallow every click in its rectangle.
/// This loop watches the cursor and only makes the window clickable while the
/// cursor is over the island or the bubble. It also drives hover-to-expand
/// (the webview can't see the mouse while click-through) and "follow mouse".
fn spawn_hit_tester(app: AppHandle, state: St) {
    std::thread::spawn(move || {
        #[cfg(windows)]
        win::prefer_this_thread();
        let mut interactive = false;
        let mut hovering = false;
        let mut tick: u32 = 0;
        let mut last_where: Option<(i32, i32, bool)> = None;
        // Hidden because a fullscreen app is in front (not the user's own "hide").
        let mut fs_hidden = false;
        // A change must be seen twice in a row (~1 s) before acting, so brief focus
        // changes (a toast, a menu, the "Press Esc" bubble) don't make the island blink.
        let mut fs_pending = 0u8;
        // Showing just the volume pill over a fullscreen app (see HUD_PEEK_UNTIL).
        let mut peeking = false;
        // How long to wait before the next look. 60 times a second while the cursor is near
        // the island (hover has to feel instant); when it's far away, ~25 times a second is
        // plenty to notice it coming and saves waking the CPU for nothing.
        let mut nap = 16u64;
        let mut near = false;
        let mut woken = Instant::now();
        let mut last_fs_check = Instant::now();
        let mut last_follow = Instant::now();
        let mut scale = 1.0f64;
        let mut scale_at: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(nap));
            nap = 16;
            tick = tick.wrapping_add(1);

            #[cfg(windows)]
            if last_fs_check.elapsed() >= Duration::from_millis(500) && !state.hidden.load(Ordering::Relaxed) && !MOVING.load(Ordering::Relaxed) {
                last_fs_check = Instant::now();
                if let Some(win) = app.get_webview_window("island") {
                    let want = state.store.get().hide_in_fullscreen && win::fullscreen_in_front(&win);
                    fs_pending = if want != fs_hidden { fs_pending + 1 } else { 0 };
                    if fs_pending >= 2 {
                        fs_pending = 0;
                        fs_hidden = want;
                        eprintln!("[island] {} [{}]", if want { "hiding: a fullscreen app is in front" } else { "back: fullscreen app closed" }, win::fullscreen_why());
                        if peeking {
                            peeking = false;
                            if let Some(fv) = app.get_webview_window("fsvol") {
                                win::hide_raw(&fv);
                            }
                        }
                        if want {
                            HOVERING.store(false, Ordering::Relaxed);
                            let _ = app.emit("island://hover", false);
                            park(&win, false);
                            // Get the volume pill's window ready (loaded, hidden) for this
                            // fullscreen session, so the first key press shows it at once.
                            if let Some(fv) = fsvol_window(&app) {
                                place_fsvol(&win, &fv);
                            }
                        } else {
                            park(&win, true);
                            // The pill window only exists for fullscreen sessions.
                            if let Some(fv) = app.get_webview_window("fsvol") {
                                let _ = fv.destroy();
                            }
                        }
                    }
                }
            }
            if fs_hidden {
                interactive = false;
                hovering = false;
                HOVERING.store(false, Ordering::Relaxed);
                // Volume keys in fullscreen: show only the separate volume pill window
                // (never the island), click-through and without focus, then hide it again.
                #[cfg(windows)]
                if let (Some(win), Some(fv)) = (app.get_webview_window("island"), app.get_webview_window("fsvol")) {
                    let show = now_ms() < HUD_PEEK_UNTIL.load(Ordering::Relaxed);
                    if show && !peeking {
                        peeking = true;
                        place_fsvol(&win, &fv);
                        win::show_no_activate(&fv);
                    } else if !show && peeking {
                        peeking = false;
                        win::hide_raw(&fv);
                    }
                }
                // Nothing to follow while hidden but the volume keys (and the fullscreen check).
                nap = if peeking { 16 } else { 33 };
                continue;
            }
            if state.hidden.load(Ordering::Relaxed) {
                interactive = false;
                hovering = false;
                HOVERING.store(false, Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            let Some(win) = app.get_webview_window("island") else { continue };
            // Read straight from Windows: Tauri's own getters each make a round trip through
            // the UI thread, and this runs up to 60 times a second. The display scale rarely
            // changes, so it's only re-read twice a second.
            let Some(g) = window_geometry(&win) else { continue };
            if scale_at.map_or(true, |t| t.elapsed() >= Duration::from_millis(500)) {
                scale_at = Some(Instant::now());
                if let Ok(f) = win.scale_factor() {
                    scale = f;
                }
            }
            let cursor = PhysicalPosition::new(g.cx, g.cy);
            let origin = PhysicalPosition::new(g.ox, g.oy);

            // Follow mouse: hop to the monitor under the cursor (twice a second, never mid-hover).
            if last_follow.elapsed() >= Duration::from_millis(500) && !interactive && !MOVING.load(Ordering::Relaxed) && !GLIDING.load(Ordering::Relaxed) {
                last_follow = Instant::now();
                let s = state.store.get();
                if s.monitor == "follow" {
                    if let Ok(Some(m)) = win.monitor_from_point(cursor.x, cursor.y) {
                        if *state.monitor_key.lock().unwrap() != monitor_key(&m) {
                            let _ = place_island(&win, &state, &s, Some(m));
                            continue;
                        }
                    }
                }
            }

            // Where the island window actually is (logged when it changes): lets a "the island
            // disappeared" report be traced to a position, a display or visibility.
            if tick % 120 == 0 {
                let vis = win.is_visible().unwrap_or(false);
                let key = (origin.x, origin.y, vis);
                if last_where != Some(key) {
                    last_where = Some(key);
                    log_line(format!("island window at {},{} visible={vis}", origin.x, origin.y));
                }
            }
            let lx = (cursor.x - origin.x as f64) / scale;
            let ly = (cursor.y - origin.y as f64) / scale;
            // The window's size in CSS px: it sits flush against the edge it's docked on.
            let (ww, wh) = (g.w / scale, g.h / scale);
            let held = state.hold.load(Ordering::Relaxed);
            let (on_island, on_bubble) = {
                let h = state.hit.lock().unwrap();
                let i = h.island;
                // Hysteresis: once the island is open, the cursor has to move clearly away
                // before it closes, so resting right on its edge can't make it flicker
                // open/closed. The strip between the island and the screen edge it's docked
                // on counts as the island too (push the mouse to that edge to open it), but
                // only that strip: never the rest of the window, which is click-through
                // space (on a side edge the window runs far above and below the island).
                let m = if hovering { HIT_MARGIN_OPEN } else { HIT_MARGIN };
                let across_x = lx >= i.x - m && lx <= i.x + i.w + m;
                let across_y = ly >= i.y - m && ly <= i.y + i.h + m;
                let to_edge = i.w > 0.0
                    && match h.edge {
                        Edge::Top => across_x && ly >= -1.0 && ly < i.y,
                        Edge::Bottom => across_x && ly > i.y + i.h && ly <= wh + 1.0,
                        Edge::Left => across_y && lx >= -1.0 && lx < i.x,
                        Edge::Right => across_y && lx > i.x + i.w && lx <= ww + 1.0,
                    };
                (
                    held || to_edge || i.contains(lx, ly, m),
                    [h.bubble, h.bubble2].iter().flatten().any(|b| b.contains(lx, ly, 2.0)),
                )
            };

            // While moving, the island is under the cursor the whole time: keep it clickable so
            // the click that places it (Move Island…) reaches it instead of the app below.
            let now_interactive = on_island || on_bubble || MOVING.load(Ordering::Relaxed);
            if now_interactive != interactive {
                interactive = now_interactive;
                #[cfg(debug_assertions)]
                if unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(0x01) } < 0 {
                    // Mouse button held while crossing the island = probably a drag.
                    ui_log(format!("hit: interactive={interactive} (button held) at {lx:.0},{ly:.0}"));
                }
                let _ = win.set_ignore_cursor_events(!interactive);
            }
            {
                // Far from the island (and nothing going on): look less often.
                let h = state.hit.lock().unwrap();
                let i = h.island;
                let dx = if lx < i.x { i.x - lx } else if lx > i.x + i.w { lx - (i.x + i.w) } else { 0.0 };
                let dy = if ly < i.y { i.y - ly } else if ly > i.y + i.h { ly - (i.y + i.h) } else { 0.0 };
                let away = i.w > 0.0 && dx.max(dy) > 160.0;
                let far = away && h.bubble.is_none() && h.bubble2.is_none();
                // On its way to the island after a while elsewhere: have the page ready to
                // draw by the time it gets there.
                if away {
                    if !hovering {
                        near = false;
                    }
                } else if !near {
                    near = true;
                    if woken.elapsed() > Duration::from_secs(4) {
                        let _ = app.emit("island://near", ());
                    }
                    woken = Instant::now();
                }
                if far && !hovering && !interactive && !held && !MOVING.load(Ordering::Relaxed) {
                    nap = 40;
                }
            }
            // Being carried, or just dropped with the cursor resting on it: that isn't pointing at
            // it, so it doesn't spring open in your hand. The moment the cursor moves on it
            // again, it is. (The page used to swallow that hover instead, and with the cursor
            // already there no other one ever came: it stayed closed until you left and came back.)
            let resting = MOVING.load(Ordering::Relaxed) || {
                let mut d = DROPPED.lock().unwrap();
                match d.as_mut() {
                    Some((at, x, y)) if at.elapsed() < Duration::from_millis(200) => {
                        (*x, *y) = (cursor.x, cursor.y);
                        true
                    }
                    Some((_, x, y)) if (cursor.x - *x).hypot(cursor.y - *y) < 3.0 && on_island => true,
                    _ => {
                        *d = None;
                        false
                    }
                }
            };
            // Only the island itself expands on hover; the bubble is a click target.
            let on_island = on_island && !resting;
            if on_island != hovering {
                hovering = on_island;
                #[cfg(debug_assertions)]
                ui_log(format!("hover: {hovering} at {lx:.0},{ly:.0}"));
                HOVERING.store(hovering, Ordering::Relaxed);
                let _ = app.emit("island://hover", hovering);
            }
        }
    });
}

/* ----------------------------------------------------------- context menu */

fn build_context_menu(app: &AppHandle, win: &WebviewWindow, s: &Settings) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let check = |id: &str, text: &str, on: bool| CheckMenuItemBuilder::with_id(id, text).checked(on).build(app);

    let mut anim = SubmenuBuilder::new(app, "Animation");
    for (id, label) in [("default", "Default"), ("bouncy", "Bouncy"), ("smooth", "Smooth"), ("snappy", "Snappy")] {
        anim = anim.item(&check(&format!("anim:{id}"), label, s.anim_style == id)?);
    }

    let mut size = SubmenuBuilder::new(app, "Size");
    for (v, label) in [(0.85, "Small"), (1.0, "Default"), (1.15, "Large"), (1.3, "Extra large")] {
        size = size.item(&check(&format!("size:{v}"), label, (s.size_scale - v).abs() < 0.01)?);
    }

    let idle = SubmenuBuilder::new(app, "When idle")
        .item(&check("idle:notch", "Notch", s.idle_style == "notch")?)
        .item(&check("idle:dot", "Dot", s.idle_style == "dot")?)
        .item(&check("idle:pill", "Pill", s.idle_style == "pill")?);

    let mut theme = SubmenuBuilder::new(app, "Theme");
    for (id, label) in [("black", "Black"), ("graphite", "Graphite"), ("midnight", "Midnight")] {
        theme = theme.item(&check(&format!("theme:{id}"), label, s.theme == id)?);
    }

    let mut alpha = SubmenuBuilder::new(app, "Transparency");
    for (v, label) in [(0.0, "Off"), (0.15, "Low"), (0.3, "Medium"), (0.5, "High")] {
        alpha = alpha.item(&check(&format!("alpha:{v}"), label, (s.transparency - v).abs() < 0.01)?);
    }

    let mut display = SubmenuBuilder::new(app, "Display");
    display = display
        .item(&check("mon:primary", "Primary display", s.monitor == "primary")?)
        .item(&check("mon:follow", "Follow mouse", s.monitor == "follow")?)
        .separator();
    for (i, m) in win.available_monitors().unwrap_or_default().iter().enumerate() {
        let label = format!("Display {} ({}×{})", i + 1, m.size().width, m.size().height);
        display = display.item(&check(&format!("mon:{i}"), &label, s.monitor == i.to_string())?);
    }

    let hide_label = if s.hide_hotkey.is_empty() {
        "Hide island".to_string()
    } else {
        format!("Hide island\t{}", s.hide_hotkey)
    };

    MenuBuilder::new(app)
        .item(&check("pin", "Pin open", s.pinned)?)
        .item(&check("hover", "Expand on hover", s.expand_on_hover)?)
        .separator()
        .item(&anim.build()?)
        .item(&size.build()?)
        .item(&idle.build()?)
        .item(&theme.build()?)
        .item(&alpha.build()?)
        .text("move", "Move Island…")
        .item(&display.build()?)
        .separator()
        .text("ai", if s.ai_hotkey.is_empty() { "Search or Ask".to_string() } else { format!("Search or Ask\t{}", s.ai_hotkey) })
        .text("hide", hide_label)
        .text("settings", "Settings…")
        .separator()
        .text("quit", "Quit Islander")
        .build()
}

fn handle_menu_event(app: &AppHandle, event: MenuEvent) {
    let state = app.state::<St>();
    let id = event.id().as_ref().to_string();
    let s = state.store.get();
    let patch = match id.split_once(':') {
        Some(("anim", v)) => json!({ "animStyle": v }),
        Some(("size", v)) => json!({ "sizeScale": v.parse::<f64>().unwrap_or(1.0) }),
        Some(("theme", v)) => json!({ "theme": v }),
        Some(("idle", v)) => json!({ "idleStyle": v }),
        Some(("alpha", v)) => json!({ "transparency": v.parse::<f64>().unwrap_or(0.0) }),
        Some(("mon", v)) => json!({ "monitor": v }),
        _ => match id.as_str() {
            "pin" => json!({ "pinned": !s.pinned }),
            "hover" => json!({ "expandOnHover": !s.expand_on_hover }),
            "hide" => {
                set_island_hidden(app, &state, true, "right-click menu");
                return;
            }
            "move" => {
                start_move(app, true);
                return;
            }
            "ai" => {
                open_ai(app, &state);
                return;
            }
            "settings" => {
                let _ = open_settings_window(app);
                return;
            }
            "quit" => {
                app.exit(0);
                return;
            }
            _ => return,
        },
    };
    let (old, new) = state.store.update(patch);
    apply_settings(app, &state, &old, &new);
}

/* -------------------------------------------------------- settings window */

/// The first-run Setup: a welcome, a short tour (skippable) and connecting the browser
/// extension. Closing it before it's finished quits Islander (the island isn't on yet);
/// the next start opens Setup again.
fn open_setup_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window("setup") {
        w.unminimize()?;
        w.show()?;
        w.set_focus()?;
        return Ok(());
    }
    let mica = windows_build() >= 22000;
    let mut b = WebviewWindowBuilder::new(app, "setup", WebviewUrl::default())
        .title("Set up Islander")
        .inner_size(960.0, 640.0)
        .resizable(false)
        .maximizable(false)
        .theme(Some(tauri::Theme::Dark))
        .additional_browser_args(BROWSER_ARGS)
        .center();
    if mica {
        b = b
            .transparent(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .effects(tauri::utils::config::WindowEffectsConfig {
                effects: vec![tauri::utils::WindowEffect::Mica],
                ..Default::default()
            })
            .initialization_script("document.documentElement.setAttribute('data-mica','')");
    } else {
        b = b.background_color(tauri::window::Color(20, 20, 22, 255));
    }
    let w = b.build()?;
    let handle = app.clone();
    w.on_window_event(move |e| {
        if let tauri::WindowEvent::CloseRequested { .. } = e {
            let state = handle.state::<St>();
            if !state.store.get().setup_done {
                handle.exit(0);
            }
        }
    });
    Ok(())
}

fn open_settings_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window("settings") {
        w.unminimize()?;
        w.show()?;
        w.set_focus()?;
        return Ok(());
    }
    // Same frontend; it renders the settings page because the window label is "settings".
    // On Windows 11 the window gets the system Mica material behind a dark theme, like
    // the built-in Settings app; older Windows gets a solid dark background.
    let mica = windows_build() >= 22000;
    let mut b = WebviewWindowBuilder::new(app, "settings", WebviewUrl::default())
        .title("Islander Settings")
        .inner_size(880.0, 620.0)
        .min_inner_size(720.0, 500.0)
        .theme(Some(tauri::Theme::Dark))
        .additional_browser_args(BROWSER_ARGS)
        .center();
    if mica {
        b = b
            .transparent(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .effects(tauri::utils::config::WindowEffectsConfig {
                effects: vec![tauri::utils::WindowEffect::Mica],
                ..Default::default()
            })
            .initialization_script("document.documentElement.setAttribute('data-mica','')");
    } else {
        b = b.background_color(tauri::window::Color(30, 30, 30, 255));
    }
    b.build()?;
    Ok(())
}

/// WebView2 switches shared by every window (they must match, or WebView2 refuses to
/// create the second window). The first part is Tauri's default; then GPU rasterisation
/// and zero-copy uploads for smooth animation, and no throttling when Windows thinks
/// the always-on-top island is covered. `--no-flush-bytecode`: the browser drops compiled code
/// that hasn't run for a while, so the first opening after a quiet spell had to compile the
/// island's own code again in the middle of the animation. It's ours and small: keep it, and
/// the object shapes it was tuned for (`--retain-maps-for-n-gc`).
pub const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --enable-gpu-rasterization --enable-zero-copy --disable-background-timer-throttling --disable-renderer-backgrounding --js-flags=--no-flush-bytecode,--retain-maps-for-n-gc=1000";

/// Windows build number (22000+ is Windows 11).
fn windows_build() -> u32 {
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let mut buf = [0u16; 32];
    let mut len = (buf.len() * 2) as u32;
    let ok = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"),
            w!("CurrentBuildNumber"),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut len),
        )
    };
    if ok.is_err() {
        return 0;
    }
    let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..n]).trim().parse().unwrap_or(0)
}
