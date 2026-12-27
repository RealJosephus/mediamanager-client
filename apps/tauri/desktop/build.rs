fn main() {
    #[cfg(target_os = "linux")]
    {
        println!("cargo:rerun-if-changed=src/wayland_surface.c");
        println!("cargo:rerun-if-changed=../playback/wayland/surface.h");
        let gtk = pkg_config::probe_library("gtk+-3.0").expect("GTK 3 is required");
        let wayland =
            pkg_config::probe_library("wayland-client").expect("Wayland client is required");
        cc::Build::new()
            .file("src/wayland_surface.c")
            .includes(gtk.include_paths)
            .includes(wayland.include_paths)
            .compile("mm_wayland_surface");
    }
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/metal_surface.m");
        println!("cargo:rerun-if-changed=src/picture_in_picture.m");
        println!("cargo:rerun-if-changed=src/network_cost.m");
        println!("cargo:rerun-if-changed=src/web_engine/data.m");
        println!("cargo:rerun-if-changed=src/web_engine/menu.m");
        println!("cargo:rerun-if-changed=src/web_engine/shortcuts.m");
        println!("cargo:rerun-if-changed=src/web_engine/filters.m");
        println!("cargo:rerun-if-changed=src/web_engine/certificates.m");
        println!("cargo:rerun-if-changed=src/web_engine/tools.m");
        println!("cargo:rerun-if-changed=../mobile/ios/WebExtensions");
        cc::Build::new()
            .file("src/metal_surface.m")
            .file("src/picture_in_picture.m")
            .file("src/network_cost.m")
            .file("src/web_engine/data.m")
            .file("src/web_engine/menu.m")
            .file("src/web_engine/shortcuts.m")
            .file("src/web_engine/filters.m")
            .file("src/web_engine/certificates.m")
            .file("src/web_engine/tools.m")
            .file("../mobile/ios/WebExtensions/MMWebExtensions.m")
            .file("../mobile/ios/WebExtensions/MMWebProxy.m")
            .flag("-fblocks")
            .flag("-fobjc-arc")
            .compile("mm_metal_surface");
        for framework in [
            "AppKit",
            "AVKit",
            "AVFoundation",
            "CoreMedia",
            "QuartzCore",
            "Metal",
            "Network",
            "WebKit",
            "Security",
            "UniformTypeIdentifiers",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    println!("cargo:rerun-if-changed=../../../packages/plugins");
    println!("cargo:rerun-if-changed=../playback/mask");
    let python = if cfg!(windows) { "python" } else { "python3" };
    let status = std::process::Command::new(python)
        .args([
            "-B",
            "../playback/mask/catalog.py",
            "../../../packages/plugins",
            "gen/VideoMasks",
        ])
        .status()
        .expect("Python 3 is required to package installed video masks");
    assert!(status.success(), "Cannot package native foreground models");
    tauri_build::build()
}
