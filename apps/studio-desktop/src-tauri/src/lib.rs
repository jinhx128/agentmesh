use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    process::Command,
};
use tauri::{
    webview::{cookie::SameSite, Cookie},
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};
use tauri_plugin_dialog::DialogExt;
mod dropped_files;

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
fn desktop_open_workspace_file(path: String) -> Result<(), String> {
    let candidate = std::fs::canonicalize(&path).map_err(|_| "FILE_NOT_FOUND")?;
    let metadata = std::fs::symlink_metadata(&candidate).map_err(|_| "FILE_NOT_FOUND")?;
    if !metadata.is_file() || metadata.is_symlink() || !candidate.is_absolute() { return Err("FILE_NOT_REGULAR".into()); }
    #[cfg(target_os = "macos")]
    { Command::new("open").arg(&candidate).status().map_err(|_| "EXTERNAL_OPEN_FAILED")?.success().then_some(()).ok_or_else(|| "EXTERNAL_OPEN_FAILED".into()) }
    #[cfg(target_os = "linux")]
    { Command::new("xdg-open").arg(&candidate).status().map_err(|_| "EXTERNAL_OPEN_FAILED")?.success().then_some(()).ok_or_else(|| "EXTERNAL_OPEN_FAILED".into()) }
    #[cfg(target_os = "windows")]
    { Command::new("cmd").args(["/C", "start", "", candidate.to_string_lossy().as_ref()]).status().map_err(|_| "EXTERNAL_OPEN_FAILED")?.success().then_some(()).ok_or_else(|| "EXTERNAL_OPEN_FAILED".into()) }
}

#[derive(Default)]
struct DesktopRuntimeControl {
    sidecar: Mutex<Option<CommandChild>>,
    hidden: AtomicBool,
    quit: Mutex<DesktopQuitState>,
}

#[derive(Default)]
struct DesktopQuitState {
    generation: u64,
    pending: bool,
    presented: bool,
    authorized: bool,
}

impl DesktopQuitState {
    fn begin(&mut self) -> Option<u64> {
        if self.pending { return None; }
        self.generation += 1;
        self.pending = true;
        self.presented = false;
        Some(self.generation)
    }

    fn fallback(&mut self, generation: u64) -> bool {
        if !self.pending || self.presented || self.generation != generation { return false; }
        self.pending = false;
        self.authorized = true;
        true
    }
}

fn visibility_command(visible: bool) -> Vec<u8> {
    format!("{}\n", serde_json::json!({"schema_version": 1, "type": "visibility", "visible": visible})).into_bytes()
}

fn set_runtime_visibility(app: &AppHandle, visible: bool) {
    let state = app.state::<DesktopRuntimeControl>();
    state.hidden.store(!visible, Ordering::SeqCst);
    if let Ok(mut sidecar) = state.sidecar.lock() {
        if let Some(child) = sidecar.as_mut() {
            if let Err(error) = child.write(&visibility_command(visible)) {
                eprintln!("failed to update Desktop runtime visibility: {error}");
            }
        }
    };
}

fn request_desktop_quit(app: &AppHandle) {
    let state = app.state::<DesktopRuntimeControl>();
    let generation = match state.quit.lock().ok().and_then(|mut quit| quit.begin()) {
        Some(generation) => generation,
        None => return,
    };
    set_runtime_visibility(app, true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("agentmesh:quit-requested", ());
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // The startup/error shell has no JS listener. A crashed webview must
        // still allow a background-only exit without stopping runtime work.
        std::thread::sleep(std::time::Duration::from_secs(3));
        let should_exit = app.state::<DesktopRuntimeControl>().quit.lock()
            .map(|mut quit| quit.fallback(generation)).unwrap_or(false);
        if should_exit { app.exit(0); }
    });
}

#[tauri::command]
fn desktop_quit_cancel(state: State<'_, DesktopRuntimeControl>) {
    if let Ok(mut quit) = state.quit.lock() { quit.pending = false; }
}

#[tauri::command]
fn desktop_quit_presented(state: State<'_, DesktopRuntimeControl>) {
    if let Ok(mut quit) = state.quit.lock() {
        if quit.pending { quit.presented = true; }
    }
}

#[tauri::command]
fn desktop_quit_confirm(app: AppHandle, state: State<'_, DesktopRuntimeControl>) -> Result<(), String> {
    {
        let mut quit = state.quit.lock().map_err(|_| "Desktop quit state unavailable.")?;
        if !quit.pending { return Err("No Desktop quit request is pending.".into()); }
        quit.pending = false;
        quit.authorized = true;
    }
    // Runtime shutdown, if chosen, is authenticated and confirmed by the UI first.
    // Exiting only drops the UI sidecar connection; the detached runtime owns work.
    app.exit(0);
    Ok(())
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

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct DesktopPreferences {
    #[serde(default = "default_auto_check_updates")]
    auto_check_updates: bool,
    #[serde(default = "default_auto_check_cli")]
    auto_check_cli: bool,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            auto_check_updates: true,
            auto_check_cli: true,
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
        .manage(DesktopRuntimeControl::default())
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
            desktop_quit_cancel,
            desktop_quit_presented,
            desktop_quit_confirm,
            desktop_drop_file_chunk,
            desktop_drop_file_release,
            desktop_open_workspace_file,
            desktop_open_web_url,
        ])
        .setup(|app| {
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
            // macOS 约定：Cmd+W 只隐藏窗口，App 留在 Dock 里；退出走 Cmd+Q。
            if let WindowEvent::CloseRequested { api, .. } = event {
                if cfg!(target_os = "macos") {
                    api.prevent_close();
                    set_runtime_visibility(window.app_handle(), false);
                    let _ = window.hide();
                } else {
                    api.prevent_close();
                    request_desktop_quit(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build AgentMesh desktop shell")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code, .. } => {
                // Both a native Quit and a programmatic exit need the explicit
                // UI decision. Updater relaunch detaches and preserves work.
                let authorized = app.state::<DesktopRuntimeControl>().quit.lock().map(|mut quit| {
                    let authorized = quit.authorized;
                    quit.authorized = false;
                    authorized
                }).unwrap_or(false);
                if !authorized && code != Some(tauri::RESTART_EXIT_CODE) {
                    api.prevent_exit();
                    request_desktop_quit(app);
                }
            }
            // 点 Dock 图标重新唤出窗口。
            RunEvent::Reopen { .. } => {
                set_runtime_visibility(app, true);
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
) -> Result<DesktopPreferences, String> {
    let mut preferences = read_desktop_preferences(&desktop_preferences_path(&app)?)?;
    if let Some(value) = auto_check_updates {
        preferences.auto_check_updates = value;
    }
    if let Some(value) = auto_check_cli {
        preferences.auto_check_cli = value;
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
    let read_cursor_path = app.path().app_config_dir()?.join("dock-read-cursors.json");
    let sidecar_config = sidecar_launch_config_from_args(std::env::args());

    tauri::async_runtime::spawn(async move {
        let command = match app_handle.shell().sidecar("agentmesh-studio-sidecar") {
            Ok(command) => {
                let command = command.args(sidecar_config.args);
                #[cfg(target_os = "macos")]
                let command = command.env("AGENTMESH_DOCK_CURSOR_FILE", read_cursor_path);
                // Node's global fetch ignores system/env proxies unless NODE_USE_ENV_PROXY is set
                // before the process starts, so pass the macOS system proxy through here.
                match sidecar_proxy_envs() {
                    Some(envs) => command.envs(envs),
                    None => command,
                }
            }
            Err(error) => {
                eprintln!("failed to create AgentMesh sidecar command: {error}");
                return;
            }
        };
        let (mut events, mut child) = match command.spawn() {
            Ok(spawned) => spawned,
            Err(error) => {
                eprintln!("failed to start AgentMesh sidecar: {error}");
                return;
            }
        };
        let handshake = serde_json::json!({
            "schema_version": 1,
            "studio_token": launch_token.as_str(),
        })
        .to_string();
        if let Err(error) = child.write(format!("{handshake}\n").as_bytes()) {
            eprintln!("failed to send AgentMesh launch handshake: {error}");
            return;
        }
        if let Ok(mut sidecar) = app_handle.state::<DesktopRuntimeControl>().sidecar.lock() {
            let visible = !app_handle.state::<DesktopRuntimeControl>().hidden.load(Ordering::SeqCst);
            if let Err(error) = child.write(&visibility_command(visible)) {
                eprintln!("failed to send initial Desktop visibility: {error}");
            }
            *sidecar = Some(child);
        }

        let mut stdout_buffer = String::new();
        let mut navigated = false;
        while let Some(event) = events.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    handle_stdout_chunk(
                        &mut stdout_buffer,
                        &bytes,
                        &window,
                        &launch_token,
                        &mut navigated,
                    );
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!("{}", String::from_utf8_lossy(&bytes).trim_end());
                }
                CommandEvent::Terminated(status) => {
                    if let Ok(mut sidecar) = app_handle.state::<DesktopRuntimeControl>().sidecar.lock() { *sidecar = None; }
                    if !navigated {
                        eprintln!("AgentMesh sidecar exited before readiness: {status:?}");
                    }
                    break;
                }
                _ => {}
            }
        }
    });

    Ok(())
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

fn handle_stdout_chunk(
    buffer: &mut String,
    bytes: &[u8],
    window: &WebviewWindow,
    launch_token: &str,
    navigated: &mut bool,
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
                    if let Err(error) = window.set_badge_label((message.unread > 0).then(|| message.unread.to_string())) {
                        eprintln!("failed to update Dock badge: {error}");
                    }
                }
            }
        }
        try_navigate_ready_line(&line, window, launch_token, navigated);
    }
}

fn try_navigate_ready_line(
    line: &str,
    window: &WebviewWindow,
    launch_token: &str,
    navigated: &mut bool,
) {
    if *navigated || line.is_empty() {
        return;
    }
    let Ok(event) = serde_json::from_str::<StudioReadyEvent>(line) else {
        return;
    };
    if event.event != "agentmesh_studio_ready" {
        return;
    }
    let Ok(url) = url::Url::parse(&event.webview_url) else {
        eprintln!("AgentMesh sidecar reported an invalid launch URL");
        return;
    };
    if let Err(error) = set_studio_auth_cookie(window, &url, launch_token) {
            eprintln!("failed to prepare AgentMesh auth cookie, using launch URL token fallback: {error}");
    }
    let mut navigate_url = url;
    navigate_url
        .query_pairs_mut()
        .append_pair("token", launch_token);
    if let Err(error) = window.navigate(navigate_url) {
        eprintln!("failed to navigate AgentMesh window: {error}");
        return;
    }
    *navigated = true;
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
        visibility_command,
    };

    #[test]
    fn visibility_control_contains_only_bounded_window_state() {
        for visible in [true, false] {
            let encoded = visibility_command(visible);
            assert!(encoded.ends_with(b"\n"));
            let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(value["schema_version"], 1);
            assert_eq!(value["type"], "visibility");
            assert_eq!(value["visible"], visible);
            assert_eq!(value.as_object().unwrap().len(), 3);
        }
    }

    #[test]
    fn unavailable_quit_ui_falls_back_without_affecting_a_later_request() {
        let mut quit = DesktopQuitState::default();
        let first = quit.begin().unwrap();
        assert_eq!(quit.begin(), None);
        quit.pending = false;
        let second = quit.begin().unwrap();
        assert!(!quit.fallback(first));
        assert!(quit.pending);
        assert!(quit.fallback(second));
        assert!(quit.authorized);
        assert!(!quit.pending);
    }

    #[test]
    fn presented_or_cancelled_quit_never_uses_the_timeout_fallback() {
        let mut quit = DesktopQuitState::default();
        let first = quit.begin().unwrap();
        quit.presented = true;
        assert!(!quit.fallback(first));
        assert!(!quit.authorized);
        quit.pending = false;
        assert!(!quit.fallback(first));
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
            },
        );

        write_desktop_preferences(
            &path,
            &DesktopPreferences {
                auto_check_updates: true,
                auto_check_cli: false,
            },
        )
        .expect("persist enabled preference");
        assert_eq!(
            read_desktop_preferences(&path).expect("read persisted preference"),
            DesktopPreferences {
                auto_check_updates: true,
                auto_check_cli: false,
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
