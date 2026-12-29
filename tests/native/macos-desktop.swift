import AppKit
import AVKit
import CoreGraphics

struct TestFailure: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}

let player = Process()
let movie = URL(fileURLWithPath: CommandLine.arguments[2]).standardizedFileURL
player.executableURL = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
player.arguments = [movie.path]
player.standardOutput = FileHandle.standardOutput
player.standardError = FileHandle.standardError
try player.run()
defer { if player.isRunning { player.terminate(); player.waitUntilExit() } }

struct Window {
    let id: CGWindowID
    let frame: CGRect
    let title: String
}

func current() -> Window? {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for window in windows where window[kCGWindowOwnerPID as String] as? Int32 == player.processIdentifier {
        guard window[kCGWindowLayer as String] as? Int == 0,
              let id = window[kCGWindowNumber as String] as? CGWindowID,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              let title = window[kCGWindowName as String] as? String, title.contains("MediaManager") else { continue }
        return Window(id: id, frame: rect, title: title)
    }
    return nil
}

func wait<T>(_ description: String, _ read: () throws -> T?) throws -> T {
    let deadline = Date().addingTimeInterval(30)
    repeat {
        if !player.isRunning {
            throw TestFailure("Desktop exited during \(description) with \(player.terminationReason), status \(player.terminationStatus)")
        }
        if let result = try read() { return result }
        // NSRunningApplication refreshes foreground state between main run loop turns.
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
    } while Date() < deadline
    throw TestFailure("Timed out during " + description + ". Window: " + String(describing: current()))
}

let screenshot = URL(fileURLWithPath: ".test-output/macos-desktop.png").standardizedFileURL
try FileManager.default.createDirectory(at: screenshot.deletingLastPathComponent(), withIntermediateDirectories: true)
func sample(_ id: CGWindowID) throws -> [Int] {
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-o", "-l", String(id), screenshot.path]
    try capture.run()
    capture.waitUntilExit()
    guard capture.terminationStatus == 0,
          let bitmap = NSBitmapImageRep(data: try Data(contentsOf: screenshot)),
          let rgb = bitmap.colorAt(x: bitmap.pixelsWide / 4, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB)
    else { throw TestFailure("Cannot read the native window pixels") }
    return [rgb.redComponent, rgb.greenComponent, rgb.blueComponent].map { Int(($0 * 255).rounded()) }
}

func send(_ type: CGEventType, _ point: CGPoint) {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
}
func click(_ frame: CGRect, x: CGFloat, offset: CGFloat = 36) {
    let at = CGPoint(x: frame.minX + x, y: frame.maxY - offset)
    send(.mouseMoved, at)
    send(.leftMouseDown, at)
    send(.leftMouseUp, at)
}
func waitColor(_ id: CGWindowID, magenta: Bool = false, after action: String? = nil) throws -> [Int] {
    let color = magenta ? "magenta frame" : "green frame"
    return try wait(action.map { color + " after " + $0 } ?? color) {
        let rgb = try sample(id)
        let matches = magenta ? min(rgb[0], rgb[2]) > 160 && rgb[1] < 65 : rgb[1] > 170 && max(rgb[0], rgb[2]) < 65
        return matches ? rgb : nil
    }
}

func pictureWindows() -> Set<CGWindowID> {
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return Set(rows.compactMap { row -> CGWindowID? in
        guard let id = row[kCGWindowNumber as String] as? CGWindowID,
              let pid = row[kCGWindowOwnerPID as String] as? Int32,
              let bounds = row[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              rect.width >= 120, rect.height >= 65 else { return nil }
        let owner = row[kCGWindowOwnerName as String] as? String ?? ""
        let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
        let name = (owner + bundle).lowercased().filter { $0.isLetter }
        guard pid == player.processIdentifier || name.contains("pipagent") || name.contains("pictureinpicture")
            || name.contains("avkit") else { return nil }
        return id
    })
}

func press(_ key: CGKeyCode) {
    for down in [true, false] {
        CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down)?.post(tap: .cghidEventTap)
    }
}

let opened: Window = try wait("React title") {
    guard let w = current(), w.title == movie.lastPathComponent + " | MediaManager" else { return nil }
    return w
}
let green = try waitColor(opened.id)
print("Opened the WKWebView window over a decoded frame \(green)")
guard let application = NSRunningApplication(processIdentifier: player.processIdentifier) else {
    throw TestFailure("The playback process could not be located")
}
_ = application.activate(options: [])
if !application.isActive {
    let titleBar = CGPoint(x: opened.frame.midX, y: opened.frame.minY + 12)
    send(.leftMouseDown, titleBar)
    send(.leftMouseUp, titleBar)
}
let _: Bool = try wait("frontmost playback window") { application.isActive ? true : nil }
click(opened.frame, x: 80)
let _: Window = try wait("pause") {
    guard let w = current(), w.title.contains("(Paused)") else { return nil }
    return w
}
let start = CGPoint(x: opened.frame.maxX - 2, y: opened.frame.maxY - 2)
let end = CGPoint(x: start.x - 150, y: start.y - 80)
send(.mouseMoved, start)
send(.leftMouseDown, start)
send(.leftMouseDragged, end)
send(.leftMouseUp, end)
let resized: Window = try wait("resize") {
    guard let w = current(), w.frame.width < opened.frame.width - 80 else { return nil }
    return w
}
_ = try waitColor(resized.id)
click(resized.frame, x: resized.frame.width * 0.68, offset: 80)
let magenta = try waitColor(resized.id, magenta: true)
click(resized.frame, x: resized.frame.width - 36)
// AppKit can expose both final frame sizes while it is still animating the same Space.
var enteredAt: Date?
let full: Window = try wait("fullscreen") {
    guard let w = current(), w.frame.size == CGDisplayBounds(CGMainDisplayID()).size else {
        enteredAt = nil
        return nil
    }
    guard let start = enteredAt else { enteredAt = Date(); return nil }
    return Date().timeIntervalSince(start) >= 0.8 ? w : nil
}
_ = try waitColor(full.id, magenta: true)
press(18)
_ = try waitColor(full.id, after: "the first keyboard seek in fullscreen")
press(26)
_ = try waitColor(full.id, magenta: true, after: "the second keyboard seek in fullscreen")
var lastEscape: Date?
var restoredAt: Date?
let restored: Window = try wait("exit fullscreen to \(resized.frame)") {
    guard let w = current() else { restoredAt = nil; return nil }
    if lastEscape != nil && w.frame.size == resized.frame.size {
        guard let start = restoredAt else { restoredAt = Date(); return nil }
        return Date().timeIntervalSince(start) >= 0.8 ? w : nil
    }
    restoredAt = nil
    if w.frame.size == full.frame.size && Date().timeIntervalSince(lastEscape ?? .distantPast) > 1.5 {
        guard application.isActive else { _ = application.activate(options: []); return nil }
        CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true)?.post(tap: .cghidEventTap)
        CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: false)?.post(tap: .cghidEventTap)
        lastEscape = Date()
    }
    return nil
}
print("Restored WKWebView after Escape at \(restored.frame)")
_ = try waitColor(restored.id, magenta: true)
let _: Bool = try wait("keyboard focus after the fullscreen Space transition") {
    guard application.isActive else { _ = application.activate(options: []); return nil }
    return current()?.id == restored.id ? true : nil
}
// No mouse click may be needed to restore keyboard control, even without AVKit.
press(18) // 1 seeks to green.
_ = try waitColor(restored.id, after: "the first keyboard seek out of fullscreen")
press(26) // 7 seeks to magenta.
_ = try waitColor(restored.id, magenta: true, after: "the second keyboard seek out of fullscreen")
guard let paused = current(), paused.title.contains("(Paused)") else {
    throw TestFailure("The fullscreen transition or keyboard seek resumed the movie")
}
func checkPictureCycle(playToEnd: Bool = false) throws {
    let before = pictureWindows()
    press(35) // P opens the system controller using the current paused frame.
    var firstSamples: [CGWindowID: [Int]] = [:]
    let picture: CGWindowID = try wait("magenta frame in a separate Picture in Picture window") {
        for id in pictureWindows().subtracting(before) {
            guard let rgb = try? sample(id) else { continue }
            if firstSamples[id] == nil {
                firstSamples[id] = rgb
                print("New picture window \(id), first pixel \(rgb)")
            }
            if min(rgb[0], rgb[2]) > 160, rgb[1] < 65 { return id }
        }
        return nil
    }
    _ = application.activate(options: [])
    let _: Bool = try wait("return keyboard control to WKWebView") { application.isActive ? true : nil }
    press(18) // 1 seeks the same player to 10% of the movie.
    _ = try waitColor(picture, after: "seeking in Picture in Picture")
    guard let w = current(), w.title.contains("(Paused)") else { throw TestFailure("Picture in Picture resumed a paused movie") }
    if playToEnd {
        press(25) // 9 seeks to the last six seconds.
        _ = try waitColor(picture, magenta: true, after: "seeking near the end of the picture")
        press(40) // K toggles playback without moving keyboard focus.
        let _: Bool = try wait("play the final segment in Picture in Picture") {
            guard let w = current(), !w.title.contains("(Paused)"), pictureWindows().contains(picture) else { return nil }
            return true
        }
        let _: Bool = try wait("retire the system window at movie end") {
            guard let w = current(), w.title.contains("(Paused)"), !pictureWindows().contains(picture) else { return nil }
            return true
        }
        _ = application.activate(options: [])
        let _: Bool = try wait("return keyboard control after movie end") { application.isActive ? true : nil }
        press(40)
        _ = try waitColor(restored.id, after: "replaying the completed movie on Metal")
        press(40)
        let _: Bool = try wait("pause after replay") { current()?.title.contains("(Paused)") == true ? true : nil }
        print("Picture in Picture ended and the same movie replayed on Metal")
    } else {
        press(35)
        let _: Bool = try wait("dismiss the system picture") { pictureWindows().contains(picture) ? nil : true }
        _ = try waitColor(restored.id)
    }
    press(26)
    _ = try waitColor(restored.id, magenta: true, after: "seeking on the restored Metal surface")
    guard let resumed = current(), resumed.title.contains("(Paused)") else {
        throw TestFailure("Leaving Picture in Picture resumed the movie")
    }
    print("System Picture in Picture showed both frames and restored the paused Metal surface")
}
if #available(macOS 12.0, *), AVPictureInPictureController.isPictureInPictureSupported() {
    try checkPictureCycle()
    // Re-enter from the same paused movie. A late close callback must not
    // take over the replacement renderer or clear the second controller.
    press(18)
    _ = try waitColor(restored.id, after: "returning to green before a seek into Picture in Picture")
    // Request the new frame without waiting for a WebView status poll.
    press(26)
    try checkPictureCycle(playToEnd: true)
} else {
    print("AVKit reports no Picture in Picture capability on this Mac")
}
var lastStopClick = Date.distantPast
// 84pt caption group, one 6pt toolbar gap and half the 44pt Back button.
let backCenter: CGFloat = 112
let stopped: Window = try wait("stop") {
    guard let w = current() else { return nil }
    if w.title == "MediaManager" { return w }
    // AppKit can restore the frame before the Space transition starts accepting clicks.
    if w.frame.size == restored.frame.size && w.title.contains("(Paused)") && Date().timeIntervalSince(lastStopClick) > 1 {
        if application.isActive { click(w.frame, x: backCenter, offset: w.frame.height - 24) }
        else { _ = application.activate(options: []) }
        lastStopClick = Date()
    }
    return nil
}
let closeButton = CGPoint(x: stopped.frame.minX + 22, y: stopped.frame.minY + 24)
send(.leftMouseDown, closeButton)
send(.leftMouseUp, closeButton)
let closeDeadline = Date().addingTimeInterval(5)
while player.isRunning && Date() < closeDeadline { Thread.sleep(forTimeInterval: 0.1) }
guard !player.isRunning, player.terminationStatus == 0 else { throw TestFailure("Closing the window did not dispose the player") }
print("Metal desktop green \(green), paused seek \(magenta), resized \(resized.frame.size), fullscreen, stop and close passed")
