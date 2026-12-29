// @ts-check

/** @param {{ id: string; started: boolean; readRequested?: boolean; activeEncoding: boolean;
 *   isLive?: boolean; liveStreamId?: string }} current
 * @param {{ deviceId: string; variant: boolean; request(path: string, init?: RequestInit): Promise<Response>;
 *   stop(): Promise<void>; close(id: string): Promise<void> }} context */
export async function releasePlayback(current, { request, deviceId, variant, stop, close }) {
  const reported = current.started || current.readRequested;
  let failure;
  try {
    if (reported) await stop();
    else if (current.liveStreamId) await close(current.liveStreamId);
  } catch (reason) { failure = { reason }; }

  // Stopped releases a live tuner. Its response can be lost after the server
  // has decremented a shared tuner's reference count. Never close it twice.
  // Only the encoder identified by this play session is safe to stop then.
  const denied = failure?.reason instanceof Error && ['unauthorized', 'forbidden'].includes(failure.reason.message);
  const interruptedLiveStop = reported && failure && !denied;
  if (current.activeEncoding && (!current.isLive || interruptedLiveStop)) {
    if (!deviceId?.trim() || !current.id?.trim()) throw failure?.reason ?? Error('response');
    const query = new URLSearchParams(variant ? { DeviceId: deviceId, PlaySessionId: current.id }
      : { deviceId, playSessionId: current.id });
    try { await request('Videos/ActiveEncodings?' + query, { method: 'DELETE', keepalive: true }); }
    catch (reason) {
      if (!failure && !(reason instanceof Error && reason.message === 'unauthorized')) throw reason;
    }
  }
  if (failure) throw failure.reason;
}
