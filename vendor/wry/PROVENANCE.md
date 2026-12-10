# Wry runtime source

The base is the published `wry 0.58.2` crate, SHA-256 `a9fadb3ce0a4ec6f7acddf364af8bbf14f5a1e532e5d5eed3b8141cdd3b3a774`. The workspace uses the library source, build script, normalized Cargo manifest and upstream licenses. Example targets are omitted. [Crate](https://crates.io/crates/wry/0.58.2)

MediaManager scopes native IPC and Tauri initialization to the application document. WebView2 guards main-frame initialization and its IPC wrapper. Android restricts its web-message listener to the initial application origin and main frame. On older Android WebViews, native code transfers a message port to that origin's top-level document and revokes it on navigation. This allows plugin forms to run inside opaque sandboxed frames.
