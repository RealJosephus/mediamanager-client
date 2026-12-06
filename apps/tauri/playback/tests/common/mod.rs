use mediamanager_native_playback::NativePlayer;

// The English track draws on the left and the French track draws three other markers.
pub fn paused_track_frame<S>(
    player: &mut NativePlayer<S>,
    seconds: f64,
    enabled: bool,
    matches: impl Fn(i16, i16, [u8; 3]) -> bool,
) -> bool {
    if let Some(error) = player.take_error() {
        panic!("Native playback failed: {error}");
    }
    let state = player.status();
    let green = [0, 255, 0];
    let blue = [0, 0, 255];
    let magenta = [255, 0, 255];
    state.track_revision != 0
        && state.seekable
        && state.paused
        && state.position.is_some_and(|t| (t - seconds).abs() < 0.1)
        && matches(40, 32, green)
        && matches(240, 32, if enabled { blue } else { green })
        && matches(
            240,
            80,
            if enabled && seconds < 3.0 {
                blue
            } else {
                green
            },
        )
        && matches(
            160,
            128,
            if enabled && seconds >= 6.0 {
                magenta
            } else {
                green
            },
        )
}
