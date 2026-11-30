fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/mac_screen/capture.m");
        cc::Build::new()
            .file("src/mac_screen/capture.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("owncord_screen");
        for framework in [
            "Foundation",
            "CoreMedia",
            "CoreGraphics",
            "CoreImage",
            "CoreVideo",
            "ImageIO",
            "AudioToolbox",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        // Keep the system picker available on systems older than macOS 12.3.
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    }
    // The plugins whose Kotlin side sends events: the webview subscribes
    // through these two commands.
    let listener =
        || tauri_build::InlinedPlugin::new().commands(&["register_listener", "remove_listener"]);
    let attributes = tauri_build::Attributes::new()
        .plugin("owncord-metered-network", listener())
        .plugin("owncord-mobile-audio", listener())
        .plugin("owncord-idle", listener())
        .plugin("owncord-push", listener())
        .plugin("owncord-call-service", listener());
    if let Err(error) = tauri_build::try_build(attributes) {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}
