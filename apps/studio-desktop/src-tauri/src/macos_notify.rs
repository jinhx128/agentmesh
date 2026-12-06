use std::ffi::CString;

extern "C" {
    fn agentmesh_post_notification(identifier: *const std::os::raw::c_char, title: *const std::os::raw::c_char, body: *const std::os::raw::c_char) -> bool;
    fn agentmesh_set_badge_count(count: std::os::raw::c_long);
}

/// Shows a system notification; false when macOS cannot show one (no permission, not an app bundle).
pub fn post(identifier: &str, title: &str, body: &str) -> bool {
    let clean = |value: &str| CString::new(value.replace('\0', "")).ok();
    let (Some(identifier), Some(title), Some(body)) = (clean(identifier), clean(title), clean(body)) else { return false };
    unsafe { agentmesh_post_notification(identifier.as_ptr(), title.as_ptr(), body.as_ptr()) }
}

/// Sets the Dock badge through the same notification center that already shows notices.
pub fn set_badge_count(count: i64) {
    unsafe { agentmesh_set_badge_count(count as std::os::raw::c_long) }
}
