fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/macos_quit.m");
        cc::Build::new().file("src/macos_quit.m").compile("agentmesh_macos_quit");
        println!("cargo:rerun-if-changed=src/macos_notify.m");
        cc::Build::new().file("src/macos_notify.m").compile("agentmesh_macos_notify");
        println!("cargo:rerun-if-changed=src/macos_dock_icon.m");
        cc::Build::new().file("src/macos_dock_icon.m").compile("agentmesh_macos_dock_icon");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
    }
    tauri_build::build();
}
