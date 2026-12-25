import { setTimeout as delay } from 'node:timers/promises';

export const status = page => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('playback_status'));

// Evaluate the predicate on the resolved IPC response. Passing an async
// predicate to WebView2's in-page poller can match the pending Promise.
export async function untilClock(page, predicate, read = status) {
  const deadline = Date.now() + 15000;
  let clock;
  do {
    clock = await read(page);
    if (predicate(clock)) return clock;
    await delay(25);
  } while (Date.now() < deadline);
  const { time, duration, paused, buffering, width, height, trackRevision, levels } = clock;
  throw Error('Timed out waiting for the playback clock ' +
    JSON.stringify({ time, duration, paused, buffering, width, height, trackRevision, rate: levels?.rate }));
}
