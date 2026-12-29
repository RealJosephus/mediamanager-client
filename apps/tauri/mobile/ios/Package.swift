// swift-tools-version:5.9
import PackageDescription
import Foundation

let tauri = ProcessInfo.processInfo.environment["DEP_TAURI_IOS_LIBRARY_PATH"] ?? "../.tauri/tauri-api"
let package = Package(
    name: "MediaManagerPlayback",
    platforms: [.iOS(.v15)],
    products: [.library(name: "MediaManagerPlayback", type: .static, targets: ["MediaManagerPlayback"])],
    dependencies: [.package(name: "Tauri", path: tauri)],
    targets: [
        .systemLibrary(name: "PlaybackBridge", path: "Bridge"),
        .target(name: "WebExtensions", path: "WebExtensions", publicHeadersPath: "include"),
        .target(name: "MediaManagerPlayback", dependencies: ["Tauri", "PlaybackBridge", "WebExtensions"], path: ".",
                exclude: ["AppIcon.appiconset", "Bridge", "WebExtensions", "VideoToolboxSample.c", "VideoToolboxSample.h"],
                sources: ["PlaybackPlugin.swift", "NativePlaybackSession.swift", "PlaybackClock.swift", "PlaybackVideoSurface.swift", "WebStage.swift", "WebTransfer.swift"]),
    ]
)
