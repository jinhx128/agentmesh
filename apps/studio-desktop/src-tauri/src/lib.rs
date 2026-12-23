use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{mpsc, Mutex, TryLockError},
    time::{Duration, Instant},
    process::Command,
};
use tauri::{
    webview::{cookie::SameSite, Cookie},
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};
use tauri_plugin_dialog::DialogExt;
mod dropped_files;
#[cfg(target_os = "macos")]
mod macos_quit;
#[cfg(target_os = "macos")]
mod macos_notify;
#[cfg(target_os = "macos")]
mod macos_dock_icon;

#[tauri::command]
async fn desktop_choose_workspace_directory(window: WebviewWindow) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(folder) = window.dialog().file().set_parent(&window)
            .set_title("选择工作空间").blocking_pick_folder() else { return Ok(None); };
        let path = folder.into_path().map_err(|_| "请选择本机文件夹。")?;
        if !path.is_absolute() || !path.is_dir() { return Err("请选择可访问的本机文件夹。".into()); }
        path.into_os_string().into_string().map(Some).map_err(|_| "文件夹路径编码不受支持。".into())
    }).await.map_err(|_| "无法打开文件夹选择器，请重试。".to_string())?
}

#[tauri::command]
fn desktop_drop_file_chunk(state: State<'_, dropped_files::DroppedFiles>, id: String, offset: u64, length: usize) -> Result<String, String> {
    state.chunk(&id, offset, length)
}
#[tauri::command]
fn desktop_drop_file_release(state: State<'_, dropped_files::DroppedFiles>, id: String) { state.release(&id); }
#[tauri::command]
async fn desktop_open_web_url(url: String) -> Result<(), String> {
    let url = url::Url::parse(&url).map_err(|_| "网址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none()
        || !url.username().is_empty() || url.password().is_some() {
        return Err("仅支持 HTTP 和 HTTPS 网页链接".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let result = open::that_detached(url.as_str());
        #[cfg(not(windows))]
        let result = open::that(url.as_str());
        result.map_err(|_| "无法打开系统默认浏览器".to_string())
    }).await.map_err(|_| "无法启动浏览器".to_string())?
}

#[tauri::command]
fn desktop_reveal_workspace_file(path: String) -> Result<(), String> {
    let candidate = std::fs::canonicalize(&path).map_err(|_| "找不到要显示的文件")?;
    let metadata = std::fs::symlink_metadata(&candidate).map_err(|_| "找不到要显示的文件")?;
    if !metadata.is_file() || metadata.is_symlink() || !candidate.is_absolute() { return Err("只能显示普通文件".into()); }
    #[cfg(target_os = "macos")]
    { Command::new("open").arg("-R").arg(&candidate).status().map_err(|_| "无法在访达中显示文件")?.success().then_some(()).ok_or_else(|| "无法在访达中显示文件".into()) }
    #[cfg(target_os = "linux")]
    { let parent = candidate.parent().ok_or_else(|| "无法打开文件所在位置".to_string())?; Command::new("xdg-open").arg(parent).status().map_err(|_| "无法打开文件所在位置")?.success().then_some(()).ok_or_else(|| "无法打开文件所在位置".into()) }
    #[cfg(target_os = "windows")]
    { Command::new("explorer").arg(format!("/select,{}", candidate.to_string_lossy())).spawn().map(|_| ()).map_err(|_| "无法在文件夹中显示文件".into()) }
}

/// A plain quit only detaches this window's proxy; stopping the shared runtime
/// is a separate, explicit request confirmed in the stop dialog.
#[derive(Default)]
struct DesktopQuitState {
    generation: u64,
    /// A stop dialog was requested and is waiting for the user.
    pending: bool,
    presented: bool,
    /// The app committed to exiting; it never goes back, so every later quit may terminate now.
    exiting: bool,
    /// The proxy is being closed before exit, by a plain quit or after a confirmed stop.
    detaching: bool,
    /// The user confirmed the stop and the UI may now stop the runtime; a later
    /// plain quit waits for that stop instead of racing it.
    stopping: bool,
    /// Counts stop claims, so a late release or timeout only ends the claim it belongs to.
    claim: u64,
    /// A quit arrived during a claimed stop; it runs as a plain quit if the stop does not finish.
    quit_deferred: bool,
    /// The page is checking for running conversations, or the user is deciding in its quit dialog.
    asking: bool,
    /// Bumped on every quit request, so only the page's answer to the latest one counts.
    ask: u64,
    /// The page showed its dialog; from then on only the user's answer ends the request.
    held: bool,
    /// The user (or the page, finding no running conversation) agreed to quit; quits detach now.
    confirmed: bool,
}

/// What a quit request does next.
#[derive(Debug, PartialEq)]
enum QuitStep { Exiting, Wait, Detach, Ask(u64) }

impl DesktopQuitState {
    /// A quit first asks the page whether a conversation is running; a confirmed quit, or one
    /// during a claimed stop, takes the plain detach path.
    fn request_quit(&mut self) -> QuitStep {
        if self.exiting { return QuitStep::Exiting; }
        // The page is already checking or the user is deciding; the pending answer covers this quit too.
        if self.asking { return QuitStep::Wait; }
        if !self.confirmed && !self.detaching && !self.stopping {
            self.asking = true;
            self.held = false;
            self.ask += 1;
            return QuitStep::Ask(self.ask);
        }
        if self.begin_detach() { QuitStep::Detach } else { QuitStep::Wait }
    }

    fn hold_quit(&mut self, ask: u64) -> bool {
        if !self.asking || self.ask != ask { return false; }
        self.held = true;
        true
    }

    fn answer_quit(&mut self, ask: u64, quit: bool) -> bool {
        if !self.asking || self.ask != ask { return false; }
        self.asking = false;
        self.held = false;
        self.confirmed = quit;
        true
    }

    /// A page that neither answered nor showed its dialog in time must not keep the app open.
    fn expire_quit(&mut self, ask: u64) -> bool {
        if !self.asking || self.held || self.ask != ask { return false; }
        self.answer_quit(ask, true)
    }

    fn begin_stop(&mut self) -> Option<u64> {
        if self.pending || self.exiting || self.detaching || self.asking { return None; }
        self.generation += 1;
        self.pending = true;
        self.presented = false;
        Some(self.generation)
    }

    fn begin_detach(&mut self) -> bool {
        if self.detaching || self.exiting { return false; }
        if self.stopping { self.quit_deferred = true; return false; }
        self.detaching = true;
        self.pending = false;
        true
    }

    /// Atomically claims the stop: from here a plain quit no longer starts its own detach.
    fn authorize_stop(&mut self) -> Option<u64> {
        if !self.pending || !self.presented || self.detaching || self.exiting || self.stopping { return None; }
        self.stopping = true;
        self.claim += 1;
        Some(self.claim)
    }

    /// Ends a claimed stop that did not finish (any claim when `claim` is None); returns
    /// whether a quit deferred by that stop must now run as a plain quit.
    fn release_stop(&mut self, claim: Option<u64>) -> bool {
        if !self.stopping || claim.is_some_and(|claim| claim != self.claim) { return false; }
        self.stopping = false;
        std::mem::take(&mut self.quit_deferred)
    }

    fn cancel_stop(&mut self) -> bool {
        self.pending = false;
        self.release_stop(None)
    }

    /// Ends the claim only if it is still the one the timeout was started for.
    fn expire_claim(&mut self, claim: u64) -> Option<bool> {
        (self.stopping && self.claim == claim).then(|| self.release_stop(None))
    }

    /// The runtime confirmed its stop: nothing may undo that, so the dialog, claim and
    /// deferred quit all end here and the app only closes the proxy before exiting.
    fn begin_final_exit(&mut self) {
        self.pending = false;
        self.stopping = false;
        self.quit_deferred = false;
        self.detaching = true;
    }

    /// The first caller wins; any later caller must neither reply nor exit again.
    fn commit_exit(&mut self) -> bool {
        !std::mem::replace(&mut self.exiting, true)
    }

    fn expire_unpresented(&mut self, generation: u64) -> bool {
        if !self.pending || self.presented || self.generation != generation { return false; }
        self.pending = false;
        true
    }
}

/// Upper bound, counted from the quit request, for the proxy to release its lease;
/// an unreleased lease expires on its own.
const DETACH_TIMEOUT: Duration = Duration::from_secs(5);
/// After the runtime confirmed its stop, how long the proxy may take to exit before we quit anyway.
const STOPPED_PROXY_TIMEOUT: Duration = Duration::from_secs(10);
/// Longer than the runtime stop request and drain (about 20s) plus the proxy exit
/// (`STOPPED_PROXY_TIMEOUT`), so only a lost or hung stop reaches it; a deferred quit then still completes.
const STOP_CLAIM_TIMEOUT: Duration = Duration::from_secs(60);

fn quit_log(app: &AppHandle, message: &str) {
    SidecarLog(app.path().app_log_dir().ok().map(|dir| dir.join("sidecar.log"))).write(message);
}

/// Runs on the main thread once, for the caller that won `commit_exit`. The log lines
/// around the native reply show where a slow exit spends its time.
fn finish_exit(app: &AppHandle, started: Instant) {
    #[cfg(target_os = "macos")]
    {
        quit_log(app, &format!("answering a waiting system quit after {}ms", started.elapsed().as_millis()));
        let replied = macos_quit::reply(true);
        quit_log(app, &format!("system quit answered={replied} after {}ms", started.elapsed().as_millis()));
        if !replied { app.exit(0); }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = started;
        app.exit(0);
    }
}

fn commit_exit_on_main_thread(app: &AppHandle, started: Instant) -> tauri::Result<()> {
    quit_log(app, &format!("exit queued for the main thread after {}ms", started.elapsed().as_millis()));
    let handle = app.clone();
    app.run_on_main_thread(move || {
        quit_log(&handle, &format!("exit task started on the main thread after {}ms", started.elapsed().as_millis()));
        let first = handle.state::<Mutex<DesktopQuitState>>().lock().map(|mut quit| quit.commit_exit()).unwrap_or(true);
        if first { finish_exit(&handle, started); }
    })
}

/// Waits for the proxy lock and its exit against one deadline, so a stop that
/// already holds the lock cannot stretch a plain quit beyond `DETACH_TIMEOUT`.
fn detach_proxy(app: &AppHandle, deadline: Instant) -> Result<(), String> {
    let sidecar = app.try_state::<Mutex<DesktopSidecar>>().ok_or("桌面代理状态不可用。")?;
    loop {
        match sidecar.try_lock() {
            Ok(mut proxy) => return proxy.stop(deadline.saturating_duration_since(Instant::now())),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Err(TryLockError::WouldBlock) => return Err("桌面代理正被占用，未等到断开确认。".into()),
            Err(TryLockError::Poisoned(_)) => return Err("桌面代理状态不可用。".into()),
        }
    }
}

/// How long the page may take to check for running conversations before the quit goes ahead.
const QUIT_ASK_TIMEOUT: Duration = Duration::from_secs(3);

/// Returns true when exit was already authorized, so a system quit may terminate now.
/// It never replies to AppKit synchronously: a reply is only valid after
/// `applicationShouldTerminate:` has returned `NSTerminateLater`.
fn request_desktop_quit(app: &AppHandle) -> bool {
    let step = app.state::<Mutex<DesktopQuitState>>().lock().map(|mut quit| quit.request_quit()).unwrap_or(QuitStep::Wait);
    match step {
        QuitStep::Exiting => true,
        QuitStep::Wait => false,
        QuitStep::Detach => { start_detach(app); false }
        QuitStep::Ask(ask) => { ask_page_before_quit(app, ask); false }
    }
}

/// Only running conversations need the user's answer; CLI calls, runs and flows keep going on
/// their own. The page answers at once when nothing is running, and a page that cannot answer
/// in time (still loading, local service unreachable) does not keep the app open.
fn ask_page_before_quit(app: &AppHandle, ask: u64) {
    quit_log(app, "quit requested; asking the page about running conversations");
    let emitted = app.get_webview_window("main").map(|window| window.emit("agentmesh:quit-requested", ask).is_ok()).unwrap_or(false);
    if !emitted {
        let confirmed = app.state::<Mutex<DesktopQuitState>>().lock().map(|mut quit| quit.answer_quit(ask, true)).unwrap_or(false);
        if confirmed { request_desktop_quit(app); }
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(QUIT_ASK_TIMEOUT);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let expired = handle.state::<Mutex<DesktopQuitState>>().lock().map(|mut quit| quit.expire_quit(ask)).unwrap_or(false);
            if expired {
                quit_log(&handle, "the page did not answer the quit check in time; quitting");
                request_desktop_quit(&handle);
            }
        });
    });
}

/// The page found running conversations and shows its dialog; the quit now waits for the user.
#[tauri::command]
fn desktop_quit_hold(app: AppHandle, ask: u64) -> bool {
    let held = app.state::<Mutex<DesktopQuitState>>().lock().map(|mut quit| quit.hold_quit(ask)).unwrap_or(false);
    if held {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    held
}

/// The page's answer: quit (after it paused the running conversations), or keep the app open.
/// A cancelled system quit is answered so AppKit stops waiting.
#[tauri::command]
fn desktop_quit_answer(app: AppHandle, ask: u64, quit: bool) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let answered = handle.state::<Mutex<DesktopQuitState>>().lock().map(|mut state| state.answer_quit(ask, quit)).unwrap_or(false);
        if !answered { return; }
        if quit { request_desktop_quit(&handle); return; }
        quit_log(&handle, "quit cancelled in the page");
        #[cfg(target_os = "macos")]
        { macos_quit::reply(false); }
    }).map_err(|e| e.to_string())
}

fn start_detach(app: &AppHandle) {
    let requested = Instant::now();
    let deadline = requested + DETACH_TIMEOUT;
    quit_log(app, "quit requested; detaching the proxy");
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match detach_proxy(&app, deadline) {
            Ok(()) => quit_log(&app, &format!("proxy detached after {}ms", requested.elapsed().as_millis())),
            Err(reason) => quit_log(&app, &format!("quit continued before the proxy confirmed detach: {reason}")),
        }
        if let Err(error) = commit_exit_on_main_thread(&app, requested) {
            quit_log(&app, &format!("quit could not reach the main thread: {error}"));
        }
    });
}

#[tauri::command]
fn desktop_stop_request(app: AppHandle) -> Result<(), String> {
    let generation = app.state::<Mutex<DesktopQuitState>>().lock().map_err(|_| "Desktop quit state unavailable.")?
        .begin_stop().ok_or("停止或退出已在进行中。")?;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("agentmesh:stop-requested", ());
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Release an unanswered request so the user can retry after the UI loads.
        std::thread::sleep(Duration::from_secs(3));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let expired = handle.state::<Mutex<DesktopQuitState>>().lock()
                .map(|mut quit| quit.expire_unpresented(generation)).unwrap_or(false);
            if expired {
                handle.dialog().message("停止窗口未响应。请在界面就绪后重试。").title("停止后台服务").show(|_| {});
            }
        });
    });
    Ok(())
}

/// Must succeed right before the UI sends the runtime stop request: a plain quit
/// that already started detaching wins, and the shared runtime is left running.
/// A claim the UI never finishes (lost page, hung request) ends after `STOP_CLAIM_TIMEOUT`.
#[tauri::command]
fn desktop_stop_authorize(app: AppHandle) -> Result<u64, String> {
    let claim = app.state::<Mutex<DesktopQuitState>>().lock().map_err(|_| "Desktop quit state unavailable.")?
        .authorize_stop().ok_or("应用正在退出，后台服务保持运行。")?;
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(STOP_CLAIM_TIMEOUT);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let expired = handle.state::<Mutex<DesktopQuitState>>().lock().ok().and_then(|mut quit| quit.expire_claim(claim));
            if let Some(run_deferred_quit) = expired {
                quit_log(&handle, "runtime stop was not confirmed in time; plain quits work again");
                if run_deferred_quit { request_desktop_quit(&handle); }
            }
        });
    });
    Ok(claim)
}

/// A quit that arrived during the claimed stop was only deferred; once the stop is
/// given up it runs as a plain quit, so a waiting system quit is answered exactly once.
fn finish_stop_attempt(app: AppHandle, release: Option<u64>) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let run_deferred_quit = handle.state::<Mutex<DesktopQuitState>>().lock()
            .map(|mut quit| match release { Some(claim) => quit.release_stop(Some(claim)), None => quit.cancel_stop() })
            .unwrap_or(false);
        if run_deferred_quit { request_desktop_quit(&handle); }
    }).map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_quit_cancel(app: AppHandle) -> Result<(), String> { finish_stop_attempt(app, None) }

/// Called when the runtime stop failed or its outcome is unknown: the dialog stays
/// open and plain quits work again. A release for an older claim does nothing.
#[tauri::command]
fn desktop_stop_release(app: AppHandle, claim: u64) -> Result<(), String> { finish_stop_attempt(app, Some(claim)) }

#[derive(Serialize)]
struct DesktopStopState { pending: bool, stopping: bool, claim: u64 }

/// Lets a reloaded page reopen the stop dialog instead of losing it.
#[tauri::command]
fn desktop_stop_state(state: State<'_, Mutex<DesktopQuitState>>) -> Result<DesktopStopState, String> {
    let quit = state.lock().map_err(|_| "Desktop quit state unavailable.")?;
    Ok(DesktopStopState { pending: quit.pending, stopping: quit.stopping, claim: quit.claim })
}

#[tauri::command]
fn desktop_quit_presented(state: State<'_, Mutex<DesktopQuitState>>) {
    if let Ok(mut quit) = state.lock() {
        if quit.pending { quit.presented = true; }
    }
}

struct DesktopSidecar {
    input: Option<CommandChild>,
    terminated: mpsc::Receiver<()>,
    /// A proxy was started at least once; its lost exit notice is then not proof that it exited.
    launched: bool,
    /// The current proxy's pid. Until its exit notice arrives the shell plugin has not reaped it,
    /// so the pid still names this proxy and may be ended after a timed-out exit.
    pid: Option<u32>,
    stopped: bool,
    /// Set before the quit path closes stdin, so the supervisor never relaunches a proxy the user is stopping.
    quitting: bool,
}

impl DesktopSidecar {
    fn idle() -> Self {
        let (_, terminated) = mpsc::channel();
        Self { input: None, terminated, launched: false, pid: None, stopped: false, quitting: false }
    }

    fn stop(&mut self, timeout: Duration) -> Result<(), String> {
        self.quitting = true;
        if !self.stopped {
            // EOF asks the proxy to detach, close its listeners and finish normally.
            drop(self.input.take());
            match self.terminated.recv_timeout(timeout) {
                Ok(()) => {}
                // No proxy was ever started, so none can still be running.
                Err(mpsc::RecvTimeoutError::Disconnected) if !self.launched => {}
                // The supervisor lost the process events without seeing it terminate.
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err("未收到桌面代理的退出通知，无法确认它已退出。".into()),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Only quit paths stop the proxy, and the app exits next; do not leave it behind.
                    self.end_unresponsive_proxy();
                    return Err("尚未确认桌面代理退出，已结束该进程。".into());
                }
            }
            self.stopped = true;
        }
        Ok(())
    }

    fn end_unresponsive_proxy(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid.take() {
            let _ = Command::new("kill").args(["-KILL", &pid.to_string()]).status();
        }
    }
}

/// A proxy that stayed up this long is treated as healthy again.
const SIDECAR_STABLE_RUN: Duration = Duration::from_secs(60);

/// 1s, 2s, 4s ... capped at 30s between consecutive unexpected proxy exits.
fn sidecar_restart_delay(consecutive_failures: u32) -> Duration {
    let exponent = consecutive_failures.saturating_sub(1).min(5);
    Duration::from_secs(1u64 << exponent).min(Duration::from_secs(30))
}

/// Appends proxy lifecycle and stderr lines; a GUI launch otherwise discards them.
struct SidecarLog(Option<PathBuf>);

impl SidecarLog {
    fn write(&self, message: &str) {
        use std::io::Write;
        let Some(path) = &self.0 else { return };
        if let Some(parent) = path.parent() { let _ = fs::create_dir_all(parent); }
        if fs::metadata(path).map(|meta| meta.len() > 1 << 20).unwrap_or(false) {
            let _ = fs::rename(path, path.with_extension("log.1"));
        }
        let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let mut end = message.len().min(4096);
        while !message.is_char_boundary(end) { end -= 1; }
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{seconds} {}", &message[..end]);
        }
    }
}

/// Exits after the runtime confirmed its stop, or when the user chooses to exit while
/// the outcome is unknown. Exiting needs no dialog gate: a plain quit may exit at any time.
#[tauri::command]
async fn desktop_quit_confirm(app: AppHandle) -> Result<(), String> {
    let started = Instant::now();
    app.state::<Mutex<DesktopQuitState>>().lock().map_err(|_| "Desktop quit state unavailable.")?.begin_final_exit();
    quit_log(&app, "runtime stop confirmed; closing the proxy before exit");
    let handle = app.clone();
    let deadline = started + STOPPED_PROXY_TIMEOUT;
    // The runtime already stopped, so the proxy has nothing left to keep; a proxy that
    // does not confirm its exit in time must not hold the app, or a waiting system quit, open.
    let detached = tauri::async_runtime::spawn_blocking(move || detach_proxy(&handle, deadline))
        .await.map_err(|e| e.to_string())?;
    if let Err(reason) = detached { quit_log(&app, &format!("stop continued before the proxy confirmed exit: {reason}")); }
    commit_exit_on_main_thread(&app, started).map_err(|e| e.to_string())
}

fn desktop_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let menu = tauri::menu::Menu::default(app)?;
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::{MenuItem, PredefinedMenuItem, Submenu};
        // AppKit's predefined Quit invokes terminate: directly, bypassing
        // ExitRequested. A normal menu item routes Cmd+Q through our choice.
        let quit = MenuItem::with_id(app, "desktop-quit", "退出 AgentMesh", true, Some("CmdOrCtrl+Q"))?;
        let app_menu = Submenu::with_items(app, app.package_info().name.clone(), true, &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ])?;
        menu.remove_at(0)?;
        menu.prepend(&app_menu)?;
    }
    Ok(menu)
}

/// Proxy variables that decide whether the launching environment already configured a proxy.
const PROXY_URL_ENV_KEYS: &[&str] = &["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
/// Every proxy variable forwarded to the sidecar, including the bypass list.
const PROXY_ENV_KEYS: &[&str] = &[
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
];

#[derive(Deserialize)]
struct StudioReadyEvent {
    event: String,
    webview_url: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct DesktopPreferences {
    #[serde(default = "default_auto_check_updates")]
    auto_check_updates: bool,
    #[serde(default = "default_auto_check_cli")]
    auto_check_cli: bool,
    /// Newest Call/Run timestamp the person has opened in this Desktop installation.
    #[serde(default)]
    activity_seen_ms: Option<u64>,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            auto_check_updates: true,
            auto_check_cli: true,
            activity_seen_ms: None,
        }
    }
}

fn default_auto_check_updates() -> bool {
    true
}

fn default_auto_check_cli() -> bool {
    true
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The updater's HTTP client only honours proxies from this process' own environment, and a
    // GUI launch inherits none, so publish the macOS system proxy before any request runs.
    apply_proxy_env_to_current_process();
    tauri::Builder::default()
        .manage(Mutex::new(DesktopQuitState::default()))
        .manage(dropped_files::DroppedFiles::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .menu(desktop_menu)
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "desktop-quit" { request_desktop_quit(app); }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_choose_workspace_directory,
            get_desktop_preferences,
            set_desktop_preferences,
            desktop_stop_request,
            desktop_stop_authorize,
            desktop_stop_release,
            desktop_stop_state,
            desktop_quit_cancel,
            desktop_quit_presented,
            desktop_quit_confirm,
            desktop_quit_hold,
            desktop_quit_answer,
            desktop_drop_file_chunk,
            desktop_drop_file_release,
            desktop_reveal_workspace_file,
            desktop_open_web_url,
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            macos_quit::install(app.handle())?;
            #[cfg(target_os = "macos")]
            if let Err(reason) = macos_dock_icon::install(app.handle()) {
                eprintln!("AgentMesh dock icon: {reason}");
            }
            start_app_server_sidecar(app)?;
            Ok(())
        })
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let captured = webview.state::<dropped_files::DroppedFiles>().capture(paths);
                #[cfg(debug_assertions)]
                eprintln!("AgentMesh drop: {} files, {} directories, {} errors", captured.files.len(), captured.directories.len(), captured.errors.len());
                let _ = webview.emit("agentmesh://items-dropped", captured);
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                request_desktop_quit(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build AgentMesh desktop shell")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code, .. } => {
                // An unauthorized exit first detaches the proxy so its lease is
                // released; the shared runtime and CLI work keep running.
                // Updater relaunch also detaches and preserves work.
                let authorized = app.state::<Mutex<DesktopQuitState>>().lock().map(|quit| quit.exiting).unwrap_or(false);
                quit_log(app, &format!("exit requested authorized={authorized} code={code:?}"));
                if !authorized && code != Some(tauri::RESTART_EXIT_CODE) {
                    api.prevent_exit();
                    request_desktop_quit(app);
                }
            }
            // 点 Dock 图标重新唤出窗口；Tauri 只在 macOS 定义这个事件。
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        });
}

#[tauri::command]
fn get_desktop_preferences(app: AppHandle) -> Result<DesktopPreferences, String> {
    read_desktop_preferences(&desktop_preferences_path(&app)?)
}

#[tauri::command]
fn set_desktop_preferences(
    app: AppHandle,
    auto_check_updates: Option<bool>,
    auto_check_cli: Option<bool>,
    activity_seen_ms: Option<u64>,
) -> Result<DesktopPreferences, String> {
    let mut preferences = read_desktop_preferences(&desktop_preferences_path(&app)?)?;
    if let Some(value) = auto_check_updates {
        preferences.auto_check_updates = value;
    }
    if let Some(value) = auto_check_cli {
        preferences.auto_check_cli = value;
    }
    if let Some(value) = activity_seen_ms {
        preferences.activity_seen_ms = Some(value);
    }
    write_desktop_preferences(&desktop_preferences_path(&app)?, &preferences)?;
    Ok(preferences)
}

fn desktop_preferences_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("preferences.json"))
        .map_err(|error| format!("desktop preferences directory is unavailable: {error}"))
}

fn read_desktop_preferences(path: &Path) -> Result<DesktopPreferences, String> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(DesktopPreferences::default())
        }
        Err(error) => return Err(format!("desktop preferences could not be read: {error}")),
    };
    serde_json::from_str(&content)
        .map_err(|error| format!("desktop preferences are invalid: {error}"))
}

fn write_desktop_preferences(
    path: &Path,
    preferences: &DesktopPreferences,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "desktop preferences path has no parent directory".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("desktop preferences directory could not be created: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    let mut content = serde_json::to_string_pretty(preferences)
        .map_err(|error| format!("desktop preferences could not be serialized: {error}"))?;
    content.push('\n');
    fs::write(&temporary, content)
        .map_err(|error| format!("desktop preferences could not be written: {error}"))?;
    fs::rename(&temporary, path)
        .map_err(|error| format!("desktop preferences could not be saved: {error}"))
}

fn start_app_server_sidecar(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let window = app
        .get_webview_window("main")
        .ok_or("missing main AgentMesh window")?;
    let app_handle = app.handle().clone();
    let launch_token = generate_launch_token().map_err(|error| {
        std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("failed to generate AgentMesh launch token: {error}"),
        )
    })?;
    #[cfg(target_os = "macos")]
    let dock_cursor = Some(app.path().app_config_dir()?.join("dock-read-cursors.json"));
    #[cfg(not(target_os = "macos"))]
    let dock_cursor: Option<PathBuf> = None;
    let log = SidecarLog(app.path().app_log_dir().ok().map(|dir| dir.join("sidecar.log")));
    let sidecar_config = sidecar_launch_config_from_args(std::env::args());
    app.manage(Mutex::new(DesktopSidecar::idle()));

    tauri::async_runtime::spawn(async move {
        // The page keeps its origin and cookie when a restarted proxy binds the same port with the
        // same token, so it reconnects in place instead of reloading and dropping drafts.
        let mut current_url: Option<String> = None;
        let mut preferred_port: Option<u16> = None;
        let mut failures = 0u32;
        loop {
            let mut args = sidecar_config.args.clone();
            if let Some(port) = preferred_port {
                args.push("--port".to_string());
                args.push(port.to_string());
            }
            let (exited, terminated) = mpsc::channel();
            let spawned = {
                let state = app_handle.state::<Mutex<DesktopSidecar>>();
                let Ok(mut sidecar) = state.lock() else { return };
                if sidecar.quitting { return; }
                match spawn_sidecar(&app_handle, args, dock_cursor.as_deref(), &launch_token) {
                    Ok((events, child)) => {
                        sidecar.pid = Some(child.pid());
                        log.write(&format!("proxy launched (port {})", preferred_port.map(|p| p.to_string()).unwrap_or_else(|| "auto".into())));
                        sidecar.input = Some(child);
                        sidecar.terminated = terminated;
                        sidecar.launched = true;
                        sidecar.stopped = false;
                        Some(events)
                    }
                    Err(error) => {
                        eprintln!("{error}");
                        log.write(&error);
                        None
                    }
                }
            };
            let started = std::time::Instant::now();
            let mut ready = false;
            if let Some(mut events) = spawned {
                let mut stdout_buffer = String::new();
                while let Some(event) = events.recv().await {
                    match event {
                        CommandEvent::Stdout(bytes) => {
                            let was_ready = ready;
                            handle_stdout_chunk(&mut stdout_buffer, &bytes, &window, &launch_token, &mut current_url, &mut ready);
                            if ready && !was_ready { log.write(&format!("proxy ready at {}", current_url.as_deref().unwrap_or("?"))); }
                        }
                        CommandEvent::Stderr(bytes) => {
                            let text = String::from_utf8_lossy(&bytes);
                            eprintln!("{}", text.trim_end());
                            for line in text.lines().filter(|line| !line.trim().is_empty()) { log.write(&format!("stderr: {line}")); }
                        }
                        CommandEvent::Terminated(status) => {
                            let _ = exited.send(());
                            if !ready { eprintln!("AgentMesh sidecar exited before readiness: {status:?}"); }
                            log.write(&format!("proxy exited code={:?} signal={:?} ready={ready} after {}s", status.code, status.signal, started.elapsed().as_secs()));
                            break;
                        }
                        _ => {}
                    }
                }
            }
            drop(exited);
            {
                let state = app_handle.state::<Mutex<DesktopSidecar>>();
                let Ok(sidecar) = state.lock() else { return };
                if sidecar.quitting { return; }
            }
            if ready && started.elapsed() >= SIDECAR_STABLE_RUN { failures = 0; }
            failures = failures.saturating_add(1);
            // A proxy that never became ready may have lost its port; let the next one pick a new one.
            preferred_port = if ready { current_url.as_deref().and_then(|url| url::Url::parse(url).ok()).and_then(|url| url.port()) } else { None };
            let delay = sidecar_restart_delay(failures);
            log.write(&format!("restarting proxy in {}s (attempt {failures})", delay.as_secs()));
            let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(delay)).await;
        }
    });

    Ok(())
}

fn spawn_sidecar(
    app_handle: &AppHandle,
    args: Vec<String>,
    dock_cursor: Option<&Path>,
    launch_token: &str,
) -> Result<(tauri::async_runtime::Receiver<CommandEvent>, CommandChild), String> {
    let command = app_handle
        .shell()
        .sidecar("agentmesh-studio-sidecar")
        .map_err(|error| format!("failed to create AgentMesh sidecar command: {error}"))?
        .args(args);
    let command = match dock_cursor {
        Some(path) => command.env("AGENTMESH_DOCK_CURSOR_FILE", path),
        None => command,
    };
    // Node's global fetch ignores system/env proxies unless NODE_USE_ENV_PROXY is set
    // before the process starts, so pass the macOS system proxy through here.
    let command = match sidecar_proxy_envs() {
        Some(envs) => command.envs(envs),
        None => command,
    };
    let (events, mut child) = command.spawn().map_err(|error| format!("failed to start AgentMesh sidecar: {error}"))?;
    let handshake = serde_json::json!({
        "schema_version": 1,
        "studio_token": launch_token,
    })
    .to_string();
    if let Err(error) = child.write(format!("{handshake}\n").as_bytes()) {
        let _ = child.kill();
        return Err(format!("failed to send AgentMesh launch handshake: {error}"));
    }
    Ok((events, child))
}

struct SidecarLaunchConfig {
    args: Vec<String>,
}

/// Publishes the macOS system proxy into this process so the updater's HTTP client can use it.
/// A proxy already present in the launching environment wins.
fn apply_proxy_env_to_current_process() {
    let Some(envs) = mac_system_proxy_env() else {
        return;
    };
    for (key, value) in envs {
        std::env::set_var(key, value);
    }
}

/// Reads the macOS system proxy as environment variables. Returns None when no proxy is
/// configured, or when the launching environment already set one.
fn mac_system_proxy_env() -> Option<HashMap<String, String>> {
    if PROXY_URL_ENV_KEYS
        .iter()
        .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty()))
    {
        return None;
    }
    let settings = mac_system_proxy_settings()?;
    let mut envs = HashMap::new();
    if let Some(http_proxy) = mac_proxy_url(&settings, "HTTP") {
        envs.insert("HTTP_PROXY".to_string(), http_proxy.clone());
        envs.insert("http_proxy".to_string(), http_proxy);
    }
    if let Some(https_proxy) = mac_proxy_url(&settings, "HTTPS") {
        envs.insert("HTTPS_PROXY".to_string(), https_proxy.clone());
        envs.insert("https_proxy".to_string(), https_proxy);
    }
    if envs.is_empty() {
        return None;
    }
    if let Some(exceptions) = settings.get("__exceptions__") {
        envs.insert("NO_PROXY".to_string(), exceptions.clone());
        envs.insert("no_proxy".to_string(), exceptions.clone());
    }
    Some(envs)
}

/// Forwards this process' proxy settings to the sidecar. Node's global fetch ignores them
/// unless NODE_USE_ENV_PROXY is set before the process starts, so it is added here.
fn sidecar_proxy_envs() -> Option<HashMap<String, String>> {
    let mut envs: HashMap<String, String> = PROXY_ENV_KEYS
        .iter()
        .filter_map(|key| {
            let value = std::env::var(key).ok()?;
            (!value.is_empty()).then(|| ((*key).to_string(), value))
        })
        .collect();
    if envs.is_empty() {
        return None;
    }
    envs.insert("NODE_USE_ENV_PROXY".to_string(), "1".to_string());
    Some(envs)
}

#[cfg(target_os = "macos")]
fn mac_system_proxy_settings() -> Option<HashMap<String, String>> {
    let output = std::process::Command::new("scutil").arg("--proxy").output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(parse_mac_system_proxy(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(not(target_os = "macos"))]
fn mac_system_proxy_settings() -> Option<HashMap<String, String>> {
    None
}

/// Parses `scutil --proxy` output; exception hosts are collected under `__exceptions__`.
fn parse_mac_system_proxy(output: &str) -> HashMap<String, String> {
    let mut settings = HashMap::new();
    let mut exceptions: Vec<String> = Vec::new();
    let mut in_exceptions = false;
    for line in output.lines() {
        let trimmed = line.trim();
        if in_exceptions {
            if trimmed.starts_with('}') {
                in_exceptions = false;
            } else if let Some((_, host)) = trimmed.split_once(" : ") {
                if let Some(normalized) = normalize_proxy_exception(host) {
                    if !exceptions.contains(&normalized) {
                        exceptions.push(normalized);
                    }
                }
            }
            continue;
        }
        if trimmed.starts_with("ExceptionsList") {
            in_exceptions = true;
            continue;
        }
        if let Some((key, value)) = trimmed.split_once(" : ") {
            settings.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    if !exceptions.is_empty() {
        settings.insert("__exceptions__".to_string(), exceptions.join(","));
    }
    settings
}

/// Rewrites one macOS exception entry into the spelling NO_PROXY parsers agree on.
///
/// macOS writes host patterns as `*.example.com` and adds the `<local>` token, neither of
/// which every HTTP client understands. The bare `example.com` form is the one accepted
/// across the clients the sidecar and agents run on, and it already covers subdomains.
/// Returns None for entries that carry no NO_PROXY meaning.
fn normalize_proxy_exception(entry: &str) -> Option<String> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Tokens such as `<local>` describe a macOS-only rule with no NO_PROXY equivalent.
    if trimmed.starts_with('<') && trimmed.ends_with('>') {
        return None;
    }
    // A lone `*` already means "bypass everything" to NO_PROXY parsers.
    if trimmed == "*" {
        return Some(trimmed.to_string());
    }
    let host = trimmed
        .strip_prefix("*.")
        .or_else(|| trimmed.strip_prefix('.'))
        .unwrap_or(trimmed);
    (!host.is_empty()).then(|| host.to_string())
}

/// SOCKS is skipped on purpose: Node's env proxy support only understands HTTP proxies.
fn mac_proxy_url(settings: &HashMap<String, String>, scheme: &str) -> Option<String> {
    if settings.get(&format!("{scheme}Enable")).map(String::as_str) != Some("1") {
        return None;
    }
    let host = settings.get(&format!("{scheme}Proxy"))?.trim();
    let port = settings.get(&format!("{scheme}Port"))?.trim();
    if host.is_empty() || port.is_empty() {
        return None;
    }
    Some(format!("http://{host}:{port}"))
}

fn sidecar_launch_config_from_args(
    args: impl IntoIterator<Item = String>,
) -> SidecarLaunchConfig {
    let mut sidecar_args = vec!["--launch-json".to_string()];
    let mut process_args = args.into_iter().skip(1);
    while let Some(arg) = process_args.next() {
        if arg == "--workspace" {
            if let Some(value) = process_args.next() {
                sidecar_args.push("--workspace".to_string());
                sidecar_args.push(value.clone());
            }
        } else if let Some(value) = arg.strip_prefix("--workspace=") {
            if !value.is_empty() {
                sidecar_args.push("--workspace".to_string());
                sidecar_args.push(value.to_string());
            }
        }
    }
    SidecarLaunchConfig {
        args: sidecar_args,
    }
}

/// Sets the Dock badge through the notification helper that already reaches this app.
#[cfg(target_os = "macos")]
fn set_dock_badge(label: Option<String>) {
    let count = label.and_then(|value| value.parse::<i64>().ok()).unwrap_or(0);
    macos_notify::set_badge_count(count);
}

fn handle_stdout_chunk(
    buffer: &mut String,
    bytes: &[u8],
    window: &WebviewWindow,
    launch_token: &str,
    current_url: &mut Option<String>,
    ready: &mut bool,
) {
    buffer.push_str(&String::from_utf8_lossy(bytes));
    while let Some(newline) = buffer.find('\n') {
        let line = buffer[..newline].trim().to_string();
        buffer.drain(..=newline);
        #[cfg(target_os = "macos")]
        {
            #[derive(Deserialize)]
            struct BadgeEvent { event: String, unread: u64 }
            if let Ok(message) = serde_json::from_str::<BadgeEvent>(&line) {
                if message.event == "agentmesh_dock_badge" {
                    let label = (message.unread > 0).then(|| message.unread.to_string());
                    let _ = window.run_on_main_thread(move || set_dock_badge(label));
                }
            }
            // A member is waiting for the person's confirmation: tell them unless the window is in front.
            #[derive(Deserialize)]
            struct AttentionEvent { event: String, id: String, title: String, body: String }
            if let Ok(message) = serde_json::from_str::<AttentionEvent>(&line) {
                if message.event == "agentmesh_attention" && !window.is_focused().unwrap_or(false) {
                    let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
                    let (id, title, body) = (message.id, message.title, message.body);
                    let _ = window.run_on_main_thread(move || { macos_notify::post(&id, &title, &body); });
                }
            }
        }
        if !*ready { *ready = try_navigate_ready_line(&line, window, launch_token, current_url); }
    }
}

/// Returns true for this launch's ready event. The window only navigates when the proxy URL changed.
fn try_navigate_ready_line(
    line: &str,
    window: &WebviewWindow,
    launch_token: &str,
    current_url: &mut Option<String>,
) -> bool {
    if line.is_empty() {
        return false;
    }
    let Ok(event) = serde_json::from_str::<StudioReadyEvent>(line) else {
        return false;
    };
    if event.event != "agentmesh_studio_ready" {
        return false;
    }
    let Ok(url) = url::Url::parse(&event.webview_url) else {
        eprintln!("AgentMesh sidecar reported an invalid launch URL");
        return false;
    };
    if current_url.as_deref() == Some(url.as_str()) {
        return true;
    }
    if let Err(error) = set_studio_auth_cookie(window, &url, launch_token) {
            eprintln!("failed to prepare AgentMesh auth cookie, using launch URL token fallback: {error}");
    }
    let mut navigate_url = url.clone();
    navigate_url
        .query_pairs_mut()
        .append_pair("token", launch_token);
    if let Err(error) = window.navigate(navigate_url) {
        eprintln!("failed to navigate AgentMesh window: {error}");
        return false;
    }
    *current_url = Some(url.to_string());
    true
}

fn set_studio_auth_cookie(
    window: &WebviewWindow,
    url: &url::Url,
    launch_token: &str,
) -> Result<(), String> {
    if !is_expected_studio_url(url) {
        return Err("sidecar launch URL must be http://127.0.0.1:<port>/ without a query".into());
    }
    let cookie = Cookie::build(("agentmesh_studio_token", launch_token.to_string()))
        .domain("127.0.0.1")
        .path("/")
        .http_only(true)
        .same_site(SameSite::Strict)
        .build();
    window.set_cookie(cookie).map_err(|error| error.to_string())
}

fn is_expected_studio_url(url: &url::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
}

fn generate_launch_token() -> Result<String, getrandom::Error> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod tests {
    #[test]
    fn desktop_web_links_reject_non_web_destinations_and_embedded_credentials() {
        for url in ["file:///tmp/example", "javascript:void(0)", "mailto:user@example.org", "/relative", "https://user:password@example.org"] {
            assert!(tauri::async_runtime::block_on(super::desktop_open_web_url(url.into())).is_err());
        }
    }

    use super::{
        parse_mac_system_proxy,
        read_desktop_preferences,
        sidecar_launch_config_from_args,
        write_desktop_preferences,
        DesktopPreferences,
        DesktopQuitState,
        QuitStep,
    };

    #[test]
    fn a_quit_asks_the_page_once_and_only_its_latest_answer_counts() {
        let mut quit = DesktopQuitState::default();
        assert_eq!(quit.request_quit(), QuitStep::Ask(1));
        assert_eq!(quit.request_quit(), QuitStep::Wait, "a second Cmd+Q while the page checks does not ask again");
        assert_eq!(quit.begin_stop(), None, "no stop dialog while the quit check is open");
        assert!(!quit.answer_quit(0, true), "an answer to an older request is ignored");
        assert!(quit.answer_quit(1, true));
        assert_eq!(quit.request_quit(), QuitStep::Detach);
        assert_eq!(quit.request_quit(), QuitStep::Wait);
    }

    #[test]
    fn a_cancelled_quit_asks_again_next_time() {
        let mut quit = DesktopQuitState::default();
        assert_eq!(quit.request_quit(), QuitStep::Ask(1));
        assert!(quit.hold_quit(1));
        assert!(quit.answer_quit(1, false));
        assert!(!quit.detaching);
        assert_eq!(quit.request_quit(), QuitStep::Ask(2));
    }

    #[test]
    fn only_an_unshown_quit_check_expires() {
        let mut quit = DesktopQuitState::default();
        assert_eq!(quit.request_quit(), QuitStep::Ask(1));
        assert!(quit.hold_quit(1));
        assert!(!quit.expire_quit(1), "the user is deciding; time does not decide for them");
        assert!(quit.answer_quit(1, false));
        assert_eq!(quit.request_quit(), QuitStep::Ask(2));
        assert!(!quit.hold_quit(1), "a stale page cannot hold the newer request");
        assert!(quit.expire_quit(2), "a page that never answered does not keep the app open");
        assert_eq!(quit.request_quit(), QuitStep::Detach);
    }

    #[test]
    fn a_quit_during_a_claimed_stop_skips_the_check_and_waits_for_the_stop() {
        let mut quit = DesktopQuitState { pending: true, presented: true, ..Default::default() };
        assert!(quit.authorize_stop().is_some());
        assert_eq!(quit.request_quit(), QuitStep::Wait);
        assert!(quit.quit_deferred);
    }

    #[test]
    fn nothing_new_starts_after_exit_was_authorized() {
        let mut quit = DesktopQuitState { exiting: true, ..Default::default() };
        assert_eq!(quit.begin_stop(), None);
        assert!(!quit.begin_detach());
        assert!(!quit.pending);
    }

    #[test]
    fn plain_quit_detaches_once_without_a_presented_dialog() {
        let mut quit = DesktopQuitState::default();
        assert!(quit.begin_detach());
        assert!(!quit.begin_detach(), "a second close or Cmd+Q must not start another detach");
        assert!(!quit.exiting, "exit is committed after the proxy detach, not on the request");
    }

    #[test]
    fn plain_quit_before_the_stop_is_authorized_keeps_the_runtime_running() {
        let mut quit = DesktopQuitState::default();
        let stop = quit.begin_stop().unwrap();
        quit.presented = true;
        assert!(quit.begin_detach());
        assert_eq!(quit.authorize_stop(), None, "the UI must not send the runtime stop once a plain quit started");
        assert!(!quit.pending, "desktop_quit_confirm requires pending, so the stop can no longer run");
        assert!(!quit.expire_unpresented(stop));
        assert_eq!(quit.begin_stop(), None, "no stop dialog can open while detaching");
    }

    #[test]
    fn an_authorized_stop_is_not_raced_by_a_later_plain_quit() {
        let mut quit = DesktopQuitState::default();
        assert_eq!(quit.authorize_stop(), None, "a stop needs an open and presented dialog");
        quit.begin_stop().unwrap();
        assert_eq!(quit.authorize_stop(), None, "a stop needs a presented dialog");
        quit.presented = true;
        assert!(quit.authorize_stop().is_some());
        assert_eq!(quit.authorize_stop(), None, "a stop is claimed once");
        assert!(!quit.begin_detach(), "a plain quit waits for the confirmed stop");
        assert!(quit.quit_deferred);
        quit.begin_final_exit();
        assert!(!quit.quit_deferred && !quit.stopping && !quit.pending, "the stop's own exit answers the deferred quit");
        assert!(!quit.begin_detach(), "nothing starts a second detach while the stop exits");
        assert!(quit.commit_exit(), "the first exit commit replies or exits");
        assert!(!quit.commit_exit(), "a second commit must neither reply nor exit");
    }

    #[test]
    fn unanswered_stop_request_can_be_retried_but_never_authorizes_exit() {
        let mut quit = DesktopQuitState::default();
        let first = quit.begin_stop().unwrap();
        assert_eq!(quit.begin_stop(), None);
        quit.pending = false;
        let second = quit.begin_stop().unwrap();
        assert!(!quit.expire_unpresented(first));
        assert!(quit.pending);
        assert!(quit.expire_unpresented(second));
        assert!(!quit.exiting);
        assert!(!quit.pending);
        assert!(quit.begin_stop().is_some());
    }

    #[test]
    fn proxy_stop_requires_process_exit_and_can_retry_after_timeout() {
        let (exited, terminated) = std::sync::mpsc::channel();
        let mut proxy = super::DesktopSidecar { input: None, terminated, launched: false, pid: None, stopped: false, quitting: false };
        assert!(proxy.stop(super::Duration::ZERO).is_err());
        assert!(!proxy.stopped);
        exited.send(()).unwrap();
        proxy.stop(super::Duration::ZERO).unwrap();
        proxy.stop(super::Duration::ZERO).unwrap();
    }

    #[test]
    fn a_proxy_that_is_already_gone_counts_as_stopped() {
        let (exited, terminated) = std::sync::mpsc::channel::<()>();
        drop(exited);
        let mut proxy = super::DesktopSidecar { input: None, terminated, launched: false, pid: None, stopped: false, quitting: false };
        proxy.stop(super::Duration::ZERO).unwrap();
        assert!(proxy.stopped);
        super::DesktopSidecar::idle().stop(super::Duration::ZERO).unwrap();
    }

    #[test]
    fn a_launched_proxy_that_lost_its_exit_notice_is_not_counted_as_stopped() {
        let (exited, terminated) = std::sync::mpsc::channel::<()>();
        drop(exited);
        let mut proxy = super::DesktopSidecar { input: None, terminated, launched: true, pid: None, stopped: false, quitting: false };
        assert!(proxy.stop(super::Duration::ZERO).is_err());
        assert!(!proxy.stopped);
    }

    #[test]
    fn a_quit_during_a_failed_or_cancelled_stop_runs_as_a_plain_quit() {
        for cancel in [false, true] {
            let mut quit = super::DesktopQuitState::default();
            quit.begin_stop().unwrap();
            quit.presented = true;
            quit.authorize_stop().unwrap();
            assert!(!quit.begin_detach(), "the quit is deferred, not refused");
            let claim = quit.claim;
            let run_deferred = if cancel { quit.cancel_stop() } else { quit.release_stop(Some(claim)) };
            assert!(run_deferred, "the deferred quit must still be answered");
            assert!(quit.begin_detach(), "it then detaches like any plain quit");
            assert!(!quit.release_stop(None) && !quit.cancel_stop(), "nothing is answered twice");
        }
        let mut quit = super::DesktopQuitState::default();
        quit.begin_stop().unwrap();
        quit.presented = true;
        assert!(quit.begin_detach(), "a quit before the stop is claimed detaches at once");
        assert!(!quit.cancel_stop(), "cancelling the dialog then has no quit of its own to answer");
    }

    #[test]
    fn a_confirmed_stop_exits_even_after_its_claim_was_released() {
        let mut quit = super::DesktopQuitState::default();
        quit.begin_stop().unwrap();
        quit.presented = true;
        let claim = quit.authorize_stop().unwrap();
        assert!(!quit.release_stop(Some(claim)), "a reload or timeout gave the claim up");
        quit.begin_final_exit();
        assert!(quit.detaching && !quit.pending);
        assert!(quit.commit_exit(), "the runtime already stopped, so the app still exits");
    }

    #[test]
    fn a_stop_claim_timeout_only_ends_its_own_claim() {
        let mut quit = super::DesktopQuitState::default();
        quit.begin_stop().unwrap();
        quit.presented = true;
        let first = quit.authorize_stop().unwrap();
        assert!(!quit.release_stop(Some(first)));
        let second = quit.authorize_stop().unwrap();
        assert_eq!(quit.expire_claim(first), None, "a stale timeout leaves the retried stop alone");
        assert!(!quit.release_stop(Some(first)), "a stale release from the reloaded page leaves it alone too");
        assert!(quit.stopping);
        assert!(!quit.begin_detach());
        assert_eq!(quit.expire_claim(second), Some(true), "a hung stop frees plain quits and runs the deferred one");
        assert_eq!(quit.expire_claim(second), None);
        assert!(quit.pending && quit.presented, "the dialog can retry the stop");
    }

    #[test]
    fn stopping_the_proxy_marks_quitting_even_before_its_exit_is_confirmed() {
        let (_exited, terminated) = std::sync::mpsc::channel();
        let mut proxy = super::DesktopSidecar { input: None, terminated, launched: false, pid: None, stopped: false, quitting: false };
        assert!(proxy.stop(super::Duration::ZERO).is_err());
        assert!(proxy.quitting, "a timed-out stop must still block the supervisor from relaunching");
        assert!(!super::DesktopSidecar::idle().quitting);
    }

    #[test]
    fn unexpected_proxy_exits_back_off_up_to_thirty_seconds() {
        let secs: Vec<u64> = (1..=8).map(|n| super::sidecar_restart_delay(n).as_secs()).collect();
        assert_eq!(secs, vec![1, 2, 4, 8, 16, 30, 30, 30]);
        assert_eq!(super::sidecar_restart_delay(0).as_secs(), 1);
        assert_eq!(super::sidecar_restart_delay(u32::MAX).as_secs(), 30);
    }

    #[test]
    fn sidecar_log_rotates_and_truncates_on_a_character_boundary() {
        let dir = std::env::temp_dir().join(format!("agentmesh-sidecar-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let log = super::SidecarLog(Some(dir.join("logs").join("sidecar.log")));
        log.write(&"界".repeat(2000));
        let written = std::fs::read_to_string(dir.join("logs/sidecar.log")).unwrap();
        assert!(written.trim_end().len() <= 4096 + 21);
        std::fs::write(dir.join("logs/sidecar.log"), vec![b'x'; (1 << 20) + 1]).unwrap();
        log.write("after rotation");
        assert!(dir.join("logs/sidecar.log.1").exists());
        assert!(std::fs::read_to_string(dir.join("logs/sidecar.log")).unwrap().ends_with("after rotation\n"));
        super::SidecarLog(None).write("ignored without a log directory");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn presented_or_cancelled_stop_request_is_not_expired() {
        let mut quit = DesktopQuitState::default();
        let first = quit.begin_stop().unwrap();
        quit.presented = true;
        assert!(!quit.expire_unpresented(first));
        assert!(!quit.exiting);
        quit.pending = false;
        assert!(!quit.expire_unpresented(first));
    }
    use std::{
        fs::{create_dir_all, remove_dir_all, write},
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn sidecar_keeps_explicit_workspace_as_an_argument_without_changing_cwd() {
        let workspace = "/tmp/agentmesh-workspace";
        let config = sidecar_launch_config_from_args([
            "agentmesh-studio-desktop".to_string(),
            "--workspace".to_string(),
            workspace.to_string(),
        ]);

        assert_eq!(
            config.args,
            vec![
                "--launch-json".to_string(),
                "--workspace".to_string(),
                workspace.to_string(),
            ],
        );
    }

    #[test]
    fn desktop_preferences_default_to_auto_update_enabled() {
        let dir = test_dir("default");
        let path = dir.join("preferences.json");

        assert_eq!(
            read_desktop_preferences(&path).expect("missing preferences should use defaults"),
            DesktopPreferences {
                auto_check_updates: true,
                auto_check_cli: true,
                activity_seen_ms: None,
            },
        );
        let _ = remove_dir_all(dir);
    }

    #[test]
    fn desktop_preferences_read_and_write_native_json() {
        let dir = test_dir("roundtrip");
        create_dir_all(&dir).expect("create preference test directory");
        let path = dir.join("preferences.json");
        write(&path, r#"{"auto_check_updates":false}"#)
            .expect("seed desktop preferences");
        // A file written before auto_check_cli existed still reads, defaulting that field on.
        assert_eq!(
            read_desktop_preferences(&path).expect("read disabled preference"),
            DesktopPreferences {
                auto_check_updates: false,
                auto_check_cli: true,
                activity_seen_ms: None,
            },
        );

        write_desktop_preferences(
            &path,
            &DesktopPreferences {
                auto_check_updates: true,
                auto_check_cli: false,
                activity_seen_ms: Some(1_797_990_000_000),
            },
        )
        .expect("persist enabled preference");
        assert_eq!(
            read_desktop_preferences(&path).expect("read persisted preference"),
            DesktopPreferences {
                auto_check_updates: true,
                auto_check_cli: false,
                activity_seen_ms: Some(1_797_990_000_000),
            },
        );
        let _ = remove_dir_all(dir);
    }

    #[test]
    fn corrupt_desktop_preferences_return_an_actionable_error() {
        let dir = test_dir("corrupt");
        create_dir_all(&dir).expect("create preference test directory");
        let path = dir.join("preferences.json");
        write(&path, "not-json").expect("seed corrupt desktop preferences");

        let error = read_desktop_preferences(&path)
            .expect_err("corrupt preferences must not be accepted");
        assert!(error.contains("desktop preferences are invalid"), "{error}");
        let _ = remove_dir_all(dir);
    }

    #[test]
    fn proxy_exceptions_are_rewritten_to_the_portable_no_proxy_spelling() {
        let settings = parse_mac_system_proxy(
            "<dictionary> {\n  \
               ExceptionsList : <array> {\n    \
                 0 : 127.0.0.1\n    \
                 1 : 192.168.0.0/16\n    \
                 2 : localhost\n    \
                 3 : *.local\n    \
                 4 : *.internal.example.com\n    \
                 5 : <local>\n    \
                 6 : .legacy.example.com\n    \
                 7 : internal.example.com\n  \
               }\n  \
               HTTPEnable : 1\n  \
               HTTPProxy : 127.0.0.1\n  \
               HTTPPort : 7897\n\
             }\n",
        );

        // `*.host` and `.host` collapse to the bare host, `<local>` is dropped, and the
        // duplicate that entry 4 collapses into is not repeated.
        assert_eq!(
            settings.get("__exceptions__").map(String::as_str),
            Some("127.0.0.1,192.168.0.0/16,localhost,local,internal.example.com,legacy.example.com"),
        );
        assert_eq!(settings.get("HTTPEnable").map(String::as_str), Some("1"));
    }

    #[test]
    fn proxy_exception_wildcard_entry_keeps_bypassing_every_host() {
        let settings = parse_mac_system_proxy(
            "ExceptionsList : <array> {\n  0 : *\n}\nHTTPEnable : 1\n",
        );

        assert_eq!(settings.get("__exceptions__").map(String::as_str), Some("*"));
    }

    #[test]
    fn proxy_exceptions_without_portable_meaning_are_omitted() {
        let settings = parse_mac_system_proxy(
            "ExceptionsList : <array> {\n  0 : <local>\n}\nHTTPEnable : 1\n",
        );

        assert_eq!(settings.get("__exceptions__"), None);
        assert_eq!(settings.get("HTTPEnable").map(String::as_str), Some("1"));
    }

    fn test_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "agentmesh-desktop-preferences-{label}-{}-{nonce}",
            std::process::id(),
        ))
    }
}
