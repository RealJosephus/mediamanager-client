// The player receives only a cost class. Never expose network names,
// addresses or connection identifiers to a plugin or settings frame.
#[tauri::command]
pub(crate) async fn quality_network(webview: tauri::Webview) -> Result<serde_json::Value, String> {
    if webview.label() != "player" {
        return Err("forbidden".into());
    }
    let network = tauri::async_runtime::spawn_blocking(metered)
        .await
        .ok()
        .flatten()
        .map(|limited| if limited { "metered" } else { "standard" });
    Ok(serde_json::json!({ "network": network }))
}

#[cfg(target_os = "linux")]
fn metered() -> Option<bool> {
    use gtk::gio::{NetworkMonitor, prelude::NetworkMonitorExt};
    let monitor = NetworkMonitor::default();
    monitor
        .is_network_available()
        .then(|| monitor.is_network_metered())
}

#[cfg(target_os = "macos")]
fn metered() -> Option<bool> {
    unsafe extern "C" {
        fn mm_network_cost() -> i32;
    }
    // The native probe owns its monitor and bounds the wait for the first path.
    match unsafe { mm_network_cost() } {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

#[cfg(windows)]
fn metered() -> Option<bool> {
    use windows::Networking::Connectivity::{NetworkCostType, NetworkInformation};
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // Pair only a successful initialization on this worker thread.
            unsafe { RoUninitialize() };
        }
    }

    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.ok()?;
    let _apartment = Apartment;
    let profile = NetworkInformation::GetInternetConnectionProfile().ok()?;
    let cost = profile.GetConnectionCost().ok()?;
    if cost.Roaming().ok()?
        || cost.OverDataLimit().ok()?
        || cost.ApproachingDataLimit().ok()?
        || cost.BackgroundDataUsageRestricted().ok()?
    {
        return Some(true);
    }
    match cost.NetworkCostType().ok()? {
        NetworkCostType::Fixed | NetworkCostType::Variable => Some(true),
        NetworkCostType::Unrestricted => Some(false),
        _ => None,
    }
}
