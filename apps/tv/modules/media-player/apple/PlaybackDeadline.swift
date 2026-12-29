import Foundation

// The same grant covers Metal, the background interval without a decoder
// and the system picture. Switching outputs never extends its lifetime.
@MainActor
final class PlaybackDeadline {
    private final class Alarm {
        let at: UInt64
        let expired: () -> Void
        var timer: DispatchWorkItem?

        init(at: UInt64, expired: @escaping () -> Void) {
            self.at = at
            self.expired = expired
        }

        deinit { timer?.cancel() }
    }

    private var alarm: Alarm?
    private var ended = false
    var value: UInt64? { alarm?.at }

    func replace(_ value: String?, expired: @escaping () -> Void) throws {
        guard let value else { clear(); return }
        guard let at = UInt64(value), String(at) == value, at <= 9_007_199_254_740_991,
              Double(at) > Date().timeIntervalSince1970 * 1000 else {
            throw NSError(domain: "TVPlayback", code: 1, userInfo: [NSLocalizedDescriptionKey: "expired"])
        }
        clear()
        let next = Alarm(at: at, expired: expired)
        alarm = next
        schedule(next)
    }

    private func schedule(_ current: Alarm) {
        let timer = DispatchWorkItem { [weak self, weak current] in
            guard let self, let current, self.alarm === current else { return }
            if self.check(), self.alarm === current { self.schedule(current) }
        }
        current.timer = timer
        // DispatchWallTime stores nanoseconds. Recheck a distant cutoff
        // daily so a valid millisecond deadline cannot overflow it.
        let at = min(current.at, UInt64(Date().timeIntervalSince1970 * 1000) + 86_400_000)
        let end = timespec(tv_sec: Int(at / 1000), tv_nsec: Int(at % 1000) * 1_000_000)
        DispatchQueue.main.asyncAfter(wallDeadline: DispatchWallTime(timespec: end), execute: timer)
    }

    func clear() {
        alarm?.timer?.cancel()
        alarm = nil
        ended = false
    }

    func check() -> Bool {
        if let alarm, Double(alarm.at) <= Date().timeIntervalSince1970 * 1000 {
            clear()
            ended = true
            alarm.expired()
        }
        return !ended
    }
}
