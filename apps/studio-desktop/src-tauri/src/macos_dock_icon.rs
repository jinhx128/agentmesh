use std::ffi::CString;
use tauri::{AppHandle, Manager};

extern "C" {
    fn agentmesh_apply_dock_icon(path: *const std::ffi::c_char) -> bool;
}

// Must run on the AppKit main thread, which Tauri's setup callback already is.
pub fn install(app: &AppHandle) -> Result<(), &'static str> {
    let path = app.path().resource_dir()
        .map_err(|_| "Cannot resolve the app resource directory")?
        .join("icons/icon.png");
    let path = CString::new(path.to_string_lossy().as_bytes())
        .map_err(|_| "App icon path contains a NUL byte")?;
    unsafe { agentmesh_apply_dock_icon(path.as_ptr()) }
        .then_some(())
        .ok_or("Failed to apply the bundled app icon to the Dock tile")
}
