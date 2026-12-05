fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    #[cfg(target_os = "macos")]
    if target == "ios" {
        println!("cargo:rerun-if-changed=ios");
        tauri_utils::build::link_apple_library("MediaManagerPlayback", "ios");
        let triple = std::env::var("TARGET").unwrap();
        let path = format!("gen/apple/playback-link/{triple}.args");
        println!("cargo:rerun-if-changed={path}");
        let arguments = std::fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!("Cannot read {path}: {e}. Run tools/build-ios-app.sh for this SDK.")
        });
        for argument in arguments.lines() {
            if let Some(directory) = argument.strip_prefix("-L") {
                println!("cargo:rustc-link-search=native={directory}");
            } else {
                println!("cargo:rustc-link-arg-cdylib={argument}");
            }
        }
    }
    if matches!(target.as_str(), "android" | "ios") {
        tauri_build::build();
    }
}
