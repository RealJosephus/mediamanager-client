fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    #[cfg(target_os = "macos")]
    if target == "ios" {
        println!("cargo:rerun-if-changed=ios");
        tauri_utils::build::link_apple_library("MediaManagerPlayback", "ios");
        println!("cargo:rerun-if-env-changed=MM_IOS_PLAYER_LINK_ARGS");
        if let Ok(arguments) = std::env::var("MM_IOS_PLAYER_LINK_ARGS") {
            for argument in arguments.lines() {
                if let Some(directory) = argument.strip_prefix("-L") {
                    println!("cargo:rustc-link-search=native={directory}");
                } else {
                    println!("cargo:rustc-link-arg-cdylib={argument}");
                }
            }
        }
    }
    if matches!(target.as_str(), "android" | "ios") {
        tauri_build::build();
    }
}
