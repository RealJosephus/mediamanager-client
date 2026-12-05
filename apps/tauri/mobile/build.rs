fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    #[cfg(target_os = "macos")]
    if target == "ios" {
        println!("cargo:rerun-if-changed=ios");
        tauri_utils::build::link_apple_library("MediaManagerPlayback", "ios");
    }
    if matches!(target.as_str(), "android" | "ios") {
        tauri_build::build();
    }
}
