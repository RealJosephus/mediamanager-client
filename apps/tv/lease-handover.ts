type Tracks = { audio?: number; subtitle?: number };
type Clock = { trackRevision?: number; time: number; timeAvailable?: boolean; paused: boolean; ended: boolean; buffering?: boolean; error?: string };

export interface LeaseDecoder {
  state: Clock;
  readonly trackChanges?: number;
  tracks(): Promise<Tracks>;
  savedTracks(): Tracks;
  clock(): Promise<Clock>;
  interrupted(): boolean;
}

// The old grant still owns the decoder until the handover completes. It can
// lose its surface or receive a final transport command while reading tracks.
export async function collectLeaseState<T extends LeaseDecoder>(read: () => T | undefined, active: () => boolean) {
  while (active()) {
    const first = read();
    if (!first) return;
    const revision = first.state.trackRevision;
    const changes = first.trackChanges;
    const tracks = await first.tracks().catch(() => undefined);
    if (!active()) return;
    if (read()?.state.trackRevision !== revision) continue;
    const clock = await first.clock().catch(() => undefined);
    if (!active()) return;
    const latest = read();
    if (!latest || latest.state.trackRevision !== revision || latest.trackChanges !== changes) continue;
    const { state } = latest;
    // A replacement output may still be opening. Never substitute its zero
    // clock for the last real sample or transfer decoder-local track ids.
    const current = revision && clock?.trackRevision === revision && !clock.error ? clock : undefined;
    const time = current && !current.buffering && current.timeAvailable !== false && Number.isFinite(current.time) && current.time >= 0
      ? current.time : state.time;
    return {
      latest, time, tracks: tracks ?? latest.savedTracks(),
      paused: latest.interrupted() || (current?.paused ?? state.paused),
      ended: state.ended || !!current?.ended,
      expired: clock?.error === 'expired',
    };
  }
}
