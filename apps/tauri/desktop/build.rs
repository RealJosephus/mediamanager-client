fn main() {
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
