use std::sync::OnceLock;
use tauri::AppHandle;

static APP: OnceLock<AppHandle> = OnceLock::new();

extern "C" {
    fn agentmesh_install_system_quit(callback: extern "C" fn()) -> bool;
    fn agentmesh_reply_to_system_quit(allow: bool) -> bool;
}

extern "C" fn system_quit_requested() {
    if let Some(app) = APP.get() { super::request_desktop_quit(app); }
}

pub fn install(app: &AppHandle) -> Result<(), &'static str> {
    APP.set(app.clone()).map_err(|_| "Desktop quit handler already installed")?;
    // Tauri setup runs on the main thread, after AppKit installs its delegate.
    unsafe { agentmesh_install_system_quit(system_quit_requested) }
        .then_some(()).ok_or("Failed to register the macOS quit handler")
}

pub fn reply(allow: bool) -> bool {
    // The caller dispatches to the AppKit main thread.
    unsafe { agentmesh_reply_to_system_quit(allow) }
}
