import type { SourcePreparedStream } from '@mediamanager/plugin-sdk';

// Native bridges reject with strings or Errors. A transport diagnostic must
// never expose a server reason phrase, request headers or the media URL.
export function mediaFailureCode(reason: unknown) {
  const raw = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  if (reason instanceof Error && reason.cause === 'media-decoder-load') return 'media-decoder-load';
  if (reason instanceof Error && /^(?:WebAssembly\.Memory(?:\(\))?: )?(?:out of memory|could not allocate memory)\b/i.test(raw))
    return 'media-memory';
  return /(?:^|: )(media-(?:http-[45]\d\d|open|format|audio-output|video-output|decoder(?:-load)?|memory))$/.exec(raw)?.[1];
}

export type LocalRecovery = 'software' | 'stereo' | 'hls';
type Retry = { kind: 'local'; mode: LocalRecovery } | { kind: 'source' };
type Stream = Pick<SourcePreparedStream, 'recovery' | 'protectedContent' | 'isLive' | 'isHls'>;
type MusicStream = Stream & Pick<SourcePreparedStream, 'playMethod' | 'mediaSourceId' | 'selectedQualityId' | 'qualities'>;

const stableMs = 30_000;

function httpFailureStatus(reason: unknown) {
  if (!reason || typeof reason !== 'object' || !('status' in reason)) return;
  const status = reason.status;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) return status;
}

type Route = Pick<SourcePreparedStream, 'url' | 'fallbackUrl' | 'protectedContent' | 'isLive' | 'separateVideo' | 'expiresAtMs'>
  & { accessSignal?: AbortSignal };

// An alternate URL belongs to this exact, still-authorized VOD session.
// Only the source can negotiate a replacement stream or another track set.
export function serverFallbackUrl(stream: Route, controlled: boolean, growing?: boolean) {
  if (!stream.fallbackUrl || stream.fallbackUrl === stream.url || controlled || growing || stream.isLive ||
      stream.protectedContent || stream.separateVideo || stream.accessSignal?.aborted) return;
  if (stream.expiresAtMs !== undefined && (!Number.isSafeInteger(stream.expiresAtMs) || Date.now() >= stream.expiresAtMs)) return;
  return stream.fallbackUrl;
}

// libmpv reports a failed connection or an unreadable response as open or
// format. HTTP failures and decoder/output failures have separate policies.
export function nativeStartupFallback(stream: Route, reason: unknown, controlled: boolean, growing?: boolean) {
  if (httpFailureStatus(reason) !== undefined) return;
  const code = mediaFailureCode(reason);
  if (code === 'media-open' || code === 'media-format') return serverFallbackUrl(stream, controlled, growing);
}

/** One instance per user playback request, shared by its replacement decoders
 * and source sessions. No plugin code, addresses or error text cross this boundary. */
export class PlaybackRecovery {
  private local = new Set<LocalRecovery>();
  private alternatives = new Set<string>();
  private refreshed = false;
  private recoveryId?: string;
  private stable = 0;
  private last?: { time: number; now: number; rate: number };
  private seeking = new Set<symbol>();

  /** A delayed acknowledgement of an older seek cannot resume accounting
   * while a newer seek is still in flight, even across a decoder change. */
  beginSeek() {
    const token = Symbol();
    this.seeking.add(token);
    this.last = undefined;
    return () => { this.seeking.delete(token); };
  }

  observe(time: number, paused: boolean, now: number, rate = 1) {
    const last = this.last;
    if (paused || this.seeking.size || !Number.isFinite(time) || !Number.isFinite(now) || !Number.isFinite(rate) || rate <= 0) {
      this.last = undefined;
      return;
    }
    if (last && time === last.time && rate === last.rate && now >= last.now) return;
    this.last = { time, now, rate };
    if (!last || last.rate !== rate || time <= last.time || now <= last.now || now - last.now > 2000) return;
    const elapsed = now - last.now, played = (time - last.time) * 1000 / rate;
    // Platform media keys and native controls can move the decoder without
    // passing through the app. Allow clock quantization but reject jumps.
    if (played > elapsed + 250) return;
    this.stable += Math.min(elapsed, played);
    if (this.stable < stableMs) return;
    this.stable = 0;
    this.local.clear();
    this.alternatives.clear();
    this.refreshed = false;
  }

  /** An encoder can exit normally while the media endpoint returns an error.
   * Retry only a reported transient HTTP failure at the exact same quality. */
  nextMusic(stream: MusicStream, reason: unknown) {
    const { mediaSourceId, selectedQualityId: qualityId } = stream;
    if (stream.playMethod !== 'Transcode' || !mediaSourceId || !qualityId
      || !stream.qualities.some(option => option.id === qualityId)) return;
    const code = mediaFailureCode(reason);
    const status = httpFailureStatus(reason) ?? (code?.startsWith('media-http-') ? Number(code.slice(11)) : undefined);
    if (status === undefined || status !== 408 && status < 500) return;
    if (this.next(stream, 'media-http-' + status, false)?.kind === 'source') return { mediaSourceId, qualityId };
  }

  next(stream: Stream, reason: unknown, native: boolean): Retry | undefined {
    if (!Array.isArray(stream.recovery?.alternatives) || stream.isLive || stream.protectedContent) return;
    const status = httpFailureStatus(reason);
    if (status !== undefined && status < 500 && status !== 408) return;
    const code = mediaFailureCode(reason) ?? (reason instanceof Error ? reason.message : reason);
    if (typeof code !== 'string') return;
    const transient = /^(?:media-http-(?:408|5\d\d)|expired|request)$/.test(code);
    if (!transient && !['media-open', 'media-format', 'media-decoder', 'media-audio-output', 'media-video-output',
      'unsupported', 'playback'].includes(code)) return;
    this.last = undefined;
    this.seeking.clear();
    this.stable = 0;
    if (status !== undefined) {
      if (this.refreshed) return;
      this.refreshed = true;
      return { kind: 'source' };
    }
    let mode: LocalRecovery | undefined;
    if (code === 'media-decoder' || code === 'media-video-output') mode = 'software';
    if (code === 'media-audio-output' && native) mode = 'stereo';
    if (code === 'media-format' && !stream.isHls) mode = 'hls';
    if (mode && !this.local.has(mode)) {
      this.local.add(mode);
      return { kind: 'local', mode };
    }
    if (!this.refreshed) {
      this.refreshed = true;
      return { kind: 'source' };
    }
    // A failing transport alone gives no reason to spend encoder resources.
    if (!transient) return this.alternative(stream);
  }

  /** Only a negotiation that explicitly reports an unavailable route may skip
   * to the next alternative. Never advance on an auth or policy rejection. */
  async prepare<T>(previous: Stream | undefined, open: (id?: string) => Promise<T>, cancelled: () => boolean) {
    for (;;) {
      if (cancelled()) throw Error('cancelled');
      try { return await open(this.recoveryId); }
      catch (reason) {
        if (!previous || httpFailureStatus(reason) !== undefined || (reason instanceof Error ? reason.message : reason) !== 'unsupported' || cancelled()
          || !this.alternative(previous)) throw reason;
      }
    }
  }

  private alternative(stream: Stream): Retry | undefined {
    const list = stream.recovery?.alternatives;
    if (!Array.isArray(list) || this.alternatives.size >= 3 || stream.isLive || stream.protectedContent) return;
    for (const id of list.slice(0, 3)) {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(id) || id === this.recoveryId || this.alternatives.has(id)) continue;
      this.alternatives.add(id);
      this.recoveryId = id;
      return { kind: 'source' };
    }
  }
}
