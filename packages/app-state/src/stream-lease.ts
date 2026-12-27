import type { LibraryStream } from './library.ts';

type Refresh = (id: string, deadline: number) => Promise<LibraryStream>;

export interface StreamLease {
  /** Recheck wall time on a decoder event or when a suspended UI resumes. */
  check(): void;
  close(): void;
}

/** A single decoder owns one source authorization. Arm a new guard on each handover.
 * The hard deadline runs separately so a stuck provider cannot extend playback. */
export function watchStreamLease(stream: LibraryStream, refresh: Refresh,
  replace: (stream: LibraryStream) => void, expire: () => void,
  renewDecoder?: (next: LibraryStream, previous: number) => Promise<boolean>): StreamLease {
  const access = stream.accessSignal;
  if (stream.expiresAtMs === undefined && !access) return { check() {}, close() {} };
  let deadline = stream.expiresAtMs ?? Infinity;
  let closed = false, retry = 500, nextAttempt = Infinity;
  let hard: ReturnType<typeof setTimeout>, soft: ReturnType<typeof setTimeout>;
  function close() {
    closed = true;
    access?.removeEventListener('abort', stop);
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
  function plan(at: number) {
    nextAttempt = at;
    soft = schedule(at, check);
  }
  function check() {
    if (closed) return;
    const until = deadline;
    const now = Date.now();
    if (access?.aborted || now >= until) return stop();
    if (now < nextAttempt) return;
    // JS timers may be throttled while another Activity owns the display.
    // A native sample and the timer can arrive in the same event loop turn.
    nextAttempt = Infinity;
    clearTimeout(soft);
    void refresh(stream.id, until).then(async next => {
      if (closed) return;
      if (Date.now() >= until || next.id !== stream.id || next.slotId !== stream.slotId || next.accessSignal !== access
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
      const again = Date.now() + retry;
      if (again < until) plan(again);
      retry = Math.min(5000, retry * 2);
    });
  }
  function arm() {
    hard = schedule(deadline, stop);
    if (stream.renewable && deadline > Date.now()) {
      const lead = Math.min(30_000, Math.ceil((deadline - Date.now()) / 4));
      plan(deadline - lead);
    }
  }
  if (access?.aborted) stop();
  else {
    access?.addEventListener('abort', stop, { once: true });
    if (deadline !== Infinity) arm();
  }
  return { check, close };
}
