/** A scrubber can display the requested position before either the ordered
 * decoder queue or the browser media element has completed the seek. */
export function confirmedPlaybackClock(player: { seeking?(): boolean; video?: { seeking: boolean } }, clock: { time: number }) {
  return Number.isFinite(clock.time) && clock.time >= 0 && !player.seeking?.() && !player.video?.seeking;
}

/** Keep the latest paused and playing snapshots in observation order. A
 * slow progress request must not suppress a pause followed by Stop, or
 * let repeated seeks create an unbounded queue of obsolete positions. */
export function playbackProgress(signal: AbortSignal, failed: () => void) {
  const pending: { paused: boolean; send: () => Promise<void> }[] = [];
  let running: Promise<void> | undefined;
  let finishing = false;
  signal.addEventListener('abort', () => {
    // A replacement decoder will report its own clock on the same session.
    if (!finishing) pending.length = 0;
  }, { once: true });

  async function drain() {
    while (pending.length) {
      const { send } = pending.shift()!;
      try { await Promise.resolve().then(() => !signal.aborted || finishing ? send() : undefined); }
      catch { if (!signal.aborted) failed(); }
    }
    running = undefined;
  }

  return {
    get busy() { return !!running; },
    submit(paused: boolean, send: () => Promise<void>) {
      if (finishing || signal.aborted) return;
      const previous = pending.findIndex(item => item.paused === paused);
      if (previous !== -1) pending.splice(previous, 1);
      pending.push({ paused, send });
      running ??= drain();
    },
    finish() {
      finishing = true;
      return running;
    },
  };
}
