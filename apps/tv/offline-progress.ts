import type { DeviceDownloads } from '@mediamanager/app-state/device-downloads';
import type { StreamClock } from './stream-playback.ts';

type Opened = Awaited<ReturnType<DeviceDownloads['open']>>;
type Sample = Pick<StreamClock, 'time' | 'duration' | 'paused' | 'ended' | 'buffering'> & { timeAvailable?: boolean };

// Keep only confirmed decoder positions. During a seek mpv may temporarily
// report zero, the requested target or the previous frame. None of those
// should replace the last usable bookmark if the TV suspends the app.
export function offlineProgress(opened: Opened, store: Pick<DeviceDownloads, 'position'>, now = Date.now) {
  let last: Sample | undefined, writtenAt = 0, forwardedAt = now();
  async function save(ended: boolean, final = true) {
    if (!last || !opened.current()) return true;
    const duration = Number.isFinite(last.duration) && last.duration > 0 ? last.duration : opened.item.duration;
    writtenAt = now();
    const forward = final || last.paused || writtenAt - forwardedAt >= 30_000;
    if (forward) forwardedAt = writtenAt;
    try {
      // The store serializes writes against this exact download revision.
      await store.position(opened.item, last.time, duration, ended, forward);
      return true;
    } catch { return false; }
  }
  function observe(sample: Sample) {
    if (!opened.current()) return 'revoked';
    if (sample.buffering) return;
    if (sample.ended) {
      // EOF may arrive after the native player has dropped its timestamp.
      const duration = Number.isFinite(sample.duration) && sample.duration > 0 ? sample.duration : last?.duration || opened.item.duration;
      last = { ...sample, duration, time: duration };
      return 'ended';
    }
    if (sample.timeAvailable === false || !Number.isFinite(sample.time) || sample.time < 0) return;
    const changed = last?.paused !== sample.paused || (sample.paused && last.time !== sample.time);
    last = sample;
    // Paused seeks have no following play/pause event. Persist the settled
    // frame immediately even if the user leaves without pressing Back.
    if (changed || !sample.paused && now() - writtenAt >= 5000) void save(false, false);
  }
  return { observe, save };
}
