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
        cc::Build::new()
            .file("src/metal_surface.m")
            .flag("-fobjc-arc")
            .compile("mm_metal_surface");
        for framework in ["AppKit", "QuartzCore", "Metal"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build()
}
