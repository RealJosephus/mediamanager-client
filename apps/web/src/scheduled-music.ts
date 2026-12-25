import type { MusicDecoderClock, MusicOutput, QueueMusic } from '@mediamanager/app-state/music-playback';
import { musicGainDb } from '@mediamanager/app-state/music-playback';
import type { QueuedTrack } from '@mediamanager/app-state/music';
import { boundedBody, discardMedia, fetchMediaResponse } from '@mediamanager/libmedia-custom/media-range';
import { levelNode } from './music-levels';
import type { PcmOutput } from './playback-audio-filters';

type Slot = {
  buffer: AudioBuffer;
  pcm: PcmOutput;
  source?: AudioBufferSourceNode;
  origin: number;
};

export function canSchedule(entry: QueuedTrack, output: MusicOutput) {
  const { stream } = output;
  return !!globalThis.AudioContext && !entry.track.isAudiobook && !stream.protectedContent && !stream.isLive
    && stream.playMethod === 'DirectPlay' && !stream.isHls && !stream.separateVideo && !stream.timelineStartMs
    && stream.expiresAtMs === undefined && entry.track.duration > 0 && /^https?:\/\//i.test(stream.url);
}

/** Schedule the next occurrence in the device sample clock. An unavailable
 * decoder or a large recording stays on streaming element playback. */
export async function scheduledMusic(entry: QueuedTrack, output: MusicOutput, lifetime: AbortSignal) {
  const lowMemory = ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4 ||
    ('standalone' in navigator && 'orientation' in window);
  const bytesPerTrack = (lowMemory ? 48 : 128) * 1024 * 1024;
  const context = new AudioContext({ latencyHint: 'playback' });
  let revision = 1, ended = false, closed = false;
  let previous: number | undefined, waiting: AbortController | undefined;
  let current: Slot | undefined, next: Slot | undefined;
  let tick: number | undefined, publish: ((clock: MusicDecoderClock, seeked: boolean) => void) | undefined;

  function stop(slot: Slot | undefined, release = false) {
    if (!slot) return;
    if (slot.source) {
      slot.source.onended = null;
      slot.source.stop();
      slot.source.disconnect();
      slot.source = undefined;
    }
    if (release) {
      slot.pcm.node.disconnect();
      slot.pcm.destination?.disconnect();
    }
  }
  function withdraw() {
    waiting?.abort();
    waiting = undefined;
    stop(next, true);
    next = undefined;
  }
  function destroy() {
    if (closed) return;
    closed = true;
    window.clearInterval(tick);
    lifetime.removeEventListener('abort', destroy);
    context.onstatechange = null;
    withdraw();
    stop(current, true);
    current = undefined;
    void context.close().catch(() => undefined);
  }
  lifetime.addEventListener('abort', destroy, { once: true });
  async function decode(url: string, duration: number, gainDb: number, pending: AbortController, deadline: number): Promise<Slot> {
    if (!Number.isFinite(duration) || duration <= 0 || duration * context.sampleRate * 8 > bytesPerTrack)
      throw Error('Streaming required');
    const cancel = () => pending.abort();
    const timeout = window.setTimeout(cancel, deadline);
    lifetime.addEventListener('abort', cancel, { once: true });
    const { signal } = pending;
    try {
      signal.throwIfAborted();
      const response = await fetchMediaResponse(fetch, url, { signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
      const limit = Math.min(48 * 1024 * 1024, bytesPerTrack / 2);
      if (response.status !== 200 || Number(response.headers.get('Content-Length')) > limit) {
        discardMedia(response);
        throw Error('Streaming required');
      }
      const bytes = await boundedBody(response, limit, undefined, signal);
      signal.throwIfAborted();
      const buffer = await context.decodeAudioData(bytes.buffer);
      signal.throwIfAborted();
      if (buffer.numberOfChannels > context.destination.channelCount || buffer.length * buffer.numberOfChannels * 4 > bytesPerTrack ||
        !buffer.length || Math.abs(buffer.duration - duration) > Math.max(1, duration * 0.02)) throw Error('Unsupported decoded layout');
      const destination = await levelNode(context, gainDb);
      signal.throwIfAborted();
      const node = context.createGain();
      node.connect(destination).connect(context.destination);
      return { buffer, pcm: { node, channels: buffer.numberOfChannels, destination }, origin: 0 };
    } finally { window.clearTimeout(timeout); lifetime.removeEventListener('abort', cancel); }
  }
  const position = () => current ? Math.max(0, Math.min(current.buffer.duration, context.currentTime - current.origin)) : 0;
  const duration = () => current?.buffer.duration ?? 0;
  function sample(seeked = false) {
    if (!current || closed) return;
    publish?.({ time: ended ? duration() : position(), duration: duration(), paused: context.state !== 'running',
      seekable: true, ended, trackRevision: revision, musicFrom: previous }, seeked);
  }
  function schedule(slot: Slot, when: number, offset = 0) {
    const source = context.createBufferSource();
    source.buffer = slot.buffer;
    source.connect(slot.pcm.node);
    slot.source = source;
    slot.origin = when - offset;
    source.onended = () => {
      if (closed || current !== slot || slot.source !== source) return;
      if (next) {
        stop(slot, true);
        current = next;
        next = undefined;
        previous = revision++;
      } else {
        ended = true;
        window.clearInterval(tick);
        waiting?.abort();
      }
      sample();
    };
    source.start(when, offset);
  }
  function scheduleNext() {
    if (!current || !next) return;
    const when = current.origin + current.buffer.duration;
    if (context.currentTime >= when) { withdraw(); return; }
    schedule(next, when);
  }
  const enqueue: QueueMusic = async (id, url, gainDb, upcoming) => {
    if (closed || ended || id !== revision) return;
    withdraw();
    if (!url || !upcoming || upcoming.track.isAudiobook) return;
    const pending = waiting = new AbortController();
    void decode(url, upcoming.track.duration, gainDb, pending, 30000).then(slot => {
      if (closed || ended || revision !== id || waiting !== pending) { stop(slot, true); return; }
      next = slot;
      scheduleNext();
    }).catch(() => { if (waiting === pending) withdraw(); });
  };
  try {
    lifetime.throwIfAborted();
    current = await decode(output.stream.url, entry.track.duration, musicGainDb(entry.track), new AbortController(), 6000);
    lifetime.throwIfAborted();
    if (output.paused && context.state === 'running') await context.suspend();
    lifetime.throwIfAborted();
    schedule(current, context.currentTime + 0.02, output.startTime);
  } catch (error) { destroy(); throw error; }
  return {
    enqueue, position, duration, get pcm() { return current?.pcm; },
    listen(callback: NonNullable<typeof publish>) {
      publish = callback;
      tick = window.setInterval(() => sample(), 100);
      context.onstatechange = () => sample();
      sample();
      if (!output.paused && context.state === 'suspended') void context.resume().catch(() => undefined);
    },
    async play() { await context.resume(); sample(); },
    async pause() { await context.suspend(); sample(); },
    async seek(time: number) {
      if (!current || closed || ended || !Number.isFinite(time)) return;
      stop(current);
      stop(next);
      schedule(current, context.currentTime, Math.min(duration(), Math.max(0, time)));
      scheduleNext();
      sample(true);
    },
  };
}
