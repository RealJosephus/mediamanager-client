import type { LibraryStream } from './library.ts';

type Refresh = (id: string, deadline: number) => Promise<LibraryStream>;

/** A single decoder owns one source authorization. Arm a new guard on each handover.
 * The hard deadline runs separately so a stuck provider cannot extend playback. */
export function watchStreamLease(stream: LibraryStream, refresh: Refresh,
  replace: (stream: LibraryStream) => void, expire: () => void,
  renewDecoder?: (next: LibraryStream, previous: number) => Promise<boolean>): () => void {
  if (stream.expiresAtMs === undefined) return () => {};
  let deadline = stream.expiresAtMs;
  let closed = false, retry = 500;
  let hard: ReturnType<typeof setTimeout>, soft: ReturnType<typeof setTimeout>;
  function close() {
    closed = true;
    clearTimeout(hard);
    clearTimeout(soft);
  }
  function stop() {
    if (closed) return;
    close();
    expire();
  }
  // Browser timers and Android's JS bridge use signed 32-bit delays.
  function schedule(at: number, run: () => void) {
    const remaining = at - Date.now();
    return setTimeout(() => {
      if (closed) return;
      if (Date.now() < at) {
        if (at === deadline) hard = schedule(at, run);
        else soft = schedule(at, run);
      } else run();
    }, Math.min(0x7fffffff, Math.max(0, remaining)));
  }
  function renew() {
    const until = deadline;
    if (closed || Date.now() >= until) return stop();
    void refresh(stream.id, until).then(async next => {
      if (closed) return;
      if (Date.now() >= until || next.id !== stream.id || next.slotId !== stream.slotId
        || next.expiresAtMs === undefined || !Number.isSafeInteger(next.expiresAtMs) || next.expiresAtMs <= until) return stop();
      if (renewDecoder) {
        // The old hard timer stays armed while the playback process accepts
        // both addresses. Losing the stage or a late reply cannot extend it.
        let retained: boolean;
        try { retained = await renewDecoder(next, until); }
        catch { return stop(); }
        if (closed) return;
        if (Date.now() >= until) return stop();
        if (retained) {
          clearTimeout(hard);
          stream = next;
          deadline = next.expiresAtMs;
          retry = 500;
          arm();
          return;
        }
      }
      close();
      replace(next);
    }, () => {
      if (closed) return;
      if (Date.now() + retry < until) soft = schedule(Date.now() + retry, renew);
      retry = Math.min(5000, retry * 2);
    });
  }
  function arm() {
    hard = schedule(deadline, stop);
    if (stream.renewable && deadline > Date.now()) {
      const lead = Math.min(30_000, Math.ceil((deadline - Date.now()) / 4));
      soft = schedule(deadline - lead, renew);
    }
  }
  arm();
  return close;
}
