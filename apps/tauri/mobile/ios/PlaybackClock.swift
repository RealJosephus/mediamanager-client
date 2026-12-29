import Foundation

// Keep only transport fields. A sample taken during a renderer change or
// failed read cannot replace the last valid position with a synthetic zero.
struct PlaybackClock {
    private(set) var confirmed: [String: Any]?

    mutating func observe(_ state: [String: Any]) {
        guard let revision = state["trackRevision"] as? NSNumber, revision.uint64Value > 0 else { return }
        if (confirmed?["trackRevision"] as? NSNumber) != revision { confirmed = nil }
        let ended = state["ended"] as? Bool == true
        let ready = state["timeAvailable"] as? Bool != false && (state["buffering"] as? Bool != true || ended)
        var clock = confirmed ?? ["trackRevision": revision, "duration": 0.0]
        if let duration = state["duration"] as? Double, duration.isFinite, duration > 0 {
            clock["duration"] = duration
        }
        if ready, let time = state["time"] as? Double, time.isFinite, time >= 0 {
            clock["time"] = time
        } else if ended, let duration = clock["duration"] as? Double, duration > 0 {
            clock["time"] = duration
        }
        guard clock["time"] != nil else { return }
        clock["paused"] = state["paused"] as? Bool ?? true
        clock["ended"] = ended
        confirmed = clock
    }
}
