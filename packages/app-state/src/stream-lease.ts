import type { LibraryStream } from './library.ts';

type Refresh = (id: string, deadline: number) => Promise<LibraryStream>;

/** A single decoder owns one source authorization. Arm a new guard on each handover.
 * The hard deadline runs separately so a stuck provider cannot extend playback. */
export function watchStreamLease(stream: LibraryStream, refresh: Refresh,
  replace: (stream: LibraryStream) => void, expire: () => void): () => void {
  const deadline = stream.expiresAtMs;
  if (deadline === undefined) return () => {};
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
  const until = deadline;
  function renew() {
    if (closed || Date.now() >= until) return stop();
    void refresh(stream.id, until).then(next => {
      if (closed) return;
      if (Date.now() >= until || next.id !== stream.id || next.slotId !== stream.slotId
        || next.expiresAtMs === undefined || next.expiresAtMs <= until) return stop();
      close();
      replace(next);
    }, () => {
      if (closed) return;
      if (Date.now() + retry < until) soft = schedule(Date.now() + retry, renew);
      retry = Math.min(5000, retry * 2);
    });
  }
  hard = schedule(deadline, stop);
  if (stream.renewable && deadline > Date.now()) {
    const lead = Math.min(30_000, Math.ceil((deadline - Date.now()) / 4));
    soft = schedule(deadline - lead, renew);
  }
  return close;
}
