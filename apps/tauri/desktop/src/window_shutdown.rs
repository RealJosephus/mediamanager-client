use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow, Window, WindowEvent, ipc::Channel};

#[derive(Default)]
enum Phase {
    #[default]
    Detached,
    Listening(Channel<()>),
    Closing,
}

#[derive(Default)]
pub(super) struct Shutdown(Mutex<Phase>);

#[tauri::command]
pub(super) fn watch_window_close(
    window: WebviewWindow,
    channel: Channel<()>,
) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    let shutdown = window.state::<Shutdown>();
    let mut phase = shutdown.0.lock().map_err(|_| "Window unavailable")?;
    if matches!(*phase, Phase::Closing) {
        return Err("Player window closing".into());
    }
    *phase = Phase::Listening(channel);
    Ok(())
}

fn finish(app: &AppHandle) -> Result<(), String> {
    let shutdown = app.state::<Shutdown>();
    {
        let mut phase = shutdown.0.lock().map_err(|_| "Window unavailable")?;
        if !matches!(*phase, Phase::Closing) {
            return Err("No pending close request".into());
        }
        *phase = Phase::Detached;
    }
    if let Some(window) = app.get_webview_window("player") {
        window.destroy().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(super) fn finish_window_close(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "player" {
        return Err("Player window required".into());
    }
    finish(window.app_handle())
}

fn request(app: &AppHandle) -> bool {
    let shutdown = app.state::<Shutdown>();
    let channel = {
        let Ok(mut phase) = shutdown.0.lock() else {
            return false;
        };
        match std::mem::take(&mut *phase) {
            Phase::Detached => return false,
            Phase::Closing => {
                *phase = Phase::Closing;
                return true;
            }
            Phase::Listening(channel) => {
                *phase = Phase::Closing;
                channel
            }
        }
    };
    // Keep the worker, IPC and native HTTP client alive through the final
    // clock report and encoder release. Do not send twice on repeated closes.
    if channel.send(()).is_err() {
        if let Ok(mut phase) = shutdown.0.lock() {
            *phase = Phase::Detached;
        }
        return false;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // A crashed renderer cannot acknowledge. Allow both serial HTTP
        // requests their normal 20-second timeout before forcing teardown.
        tokio::time::sleep(Duration::from_secs(50)).await;
        let _ = finish(&app);
    });
    true
}

pub(super) fn window_event(window: &Window, event: &WindowEvent) {
    super::library_http::window_event(window, event);
    if let WindowEvent::CloseRequested { api, .. } = event
        && window.label() == "player"
        && request(window.app_handle())
    {
        api.prevent_close();
    }
}

pub(super) fn run_event(app: &AppHandle, event: RunEvent) {
    // Application quit can bypass the title bar on macOS.
    if let RunEvent::ExitRequested {
        code: None, api, ..
    } = event
        && app.get_webview_window("player").is_some()
        && request(app)
    {
        api.prevent_exit();
    }
}
