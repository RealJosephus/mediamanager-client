import type { PlaybackFilterOperation } from '@mediamanager/plugin-sdk';

export type Compressor = Extract<PlaybackFilterOperation, { kind: 'compressor' }>;
export type Equalizer = Extract<PlaybackFilterOperation, { kind: 'equalizer' }>;
export interface AudioSettings { compressor?: Compressor; equalizer?: Equalizer }
export type PcmOutput = { node: AudioNode; channels: number; destination?: AudioNode };
type CapturableMedia = HTMLMediaElement & { captureStream?: () => MediaStream };

export function canCaptureAudio(element: HTMLMediaElement) {
  return typeof (element as CapturableMedia).captureStream === 'function' && typeof AudioContext === 'function'
    && (!element.sinkId || element.sinkId === 'default') && (!element.remote || element.remote.state === 'disconnected');
}

/** The engine owns its gain -> destination connection. Element capture leaves the original
 * element attached to its native sink so that stopping can restore that route immediately. */
export async function connectFilterAudio(input: PcmOutput | HTMLMediaElement, settings: AudioSettings,
  signal: AbortSignal, lost: () => void) {
  const events = new AbortController();
  const element = input instanceof HTMLMediaElement ? input : undefined;
  const pcm = 'node' in input ? input : undefined;
  let owned: AudioContext | undefined, stream: MediaStream | undefined, track: MediaStreamTrack | undefined;
  let source: AudioNode | undefined, destination: AudioNode | undefined;
  let nodes: AudioNode[] = [], volume: GainNode | undefined;
  let channels = pcm?.channels ?? 0, muted = false, routed = false, closed = false;
  function detach() {
    if (source && nodes[0]) source.disconnect(nodes[0]);
    for (const node of nodes) node.disconnect();
    nodes = [];
  }
  function close() {
    if (closed) return;
    closed = true; events.abort();
    try { detach(); }
    finally {
      if (routed && pcm && destination) pcm.node.connect(destination);
      if (routed && element) element.muted = muted;
      volume?.disconnect();
      for (const track of stream?.getTracks() ?? []) track.stop();
      if (owned && owned.state !== 'closed') void owned.close().catch(() => {});
    }
  }
  function update(next: AudioSettings) {
    if (closed || !source || !destination) throw new Error('Audio output is unavailable');
    const context = source.context, filters: AudioNode[] = [];
    if (next.equalizer) {
      const { frequencyHz, q, gainDb } = next.equalizer;
      if (frequencyHz >= context.sampleRate / 2) throw new Error('The playback sample rate is too low');
      const eq = context.createBiquadFilter(); eq.type = 'peaking';
      eq.frequency.value = frequencyHz; eq.Q.value = q; eq.gain.value = gainDb; filters.push(eq);
    }
    if (next.compressor) {
      // DynamicsCompressorNode is limited to two channels. Never downmix a multichannel master to enable it.
      if (channels < 1 || channels > 2) throw new Error('This audio output requires a multichannel compressor');
      const c = context.createDynamicsCompressor(), { thresholdDb, ratio, attackMs, releaseMs } = next.compressor;
      c.threshold.value = thresholdDb; c.knee.value = 0; c.ratio.value = ratio;
      c.attack.value = attackMs / 1000; c.release.value = releaseMs / 1000; filters.push(c);
    }
    if (!filters.length) throw new Error('Empty audio filter graph');
    for (let i = 1; i < filters.length; i++) filters[i - 1]!.connect(filters[i]!);
    filters.at(-1)!.connect(volume ?? destination);
    try {
      source.connect(filters[0]!);
      if (routed) detach();
      else if (pcm) source.disconnect(destination);
      else if (element) { muted = element.muted; element.muted = true; }
      nodes = filters;
      routed = true;
    } catch (reason) {
      source.disconnect(filters[0]!);
      for (const filter of filters) filter.disconnect();
      throw reason;
    }
  }
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true, signal: events.signal });
    if (element) {
      owned = new AudioContext();
      await owned.resume();
      signal.throwIfAborted();
      stream = (element as CapturableMedia).captureStream!();
      for (const track of stream.getVideoTracks()) track.stop();
      const tracks = stream.getAudioTracks();
      if (tracks.length !== 1 || tracks[0]!.readyState !== 'live') throw new Error('No capturable audio track');
      track = tracks[0]!;
      source = owned.createMediaStreamSource(stream);
      // Chromium publishes the captured layout after its first PCM block. Keep native playout
      // intact while acquiring it, including when a user requests a filter on a paused track.
      const deadline = performance.now() + 1200;
      while (!(channels = track.getSettings().channelCount ?? 0) && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        signal.throwIfAborted();
      }
      const capacity = Math.max(owned.destination.channelCount, owned.destination.maxChannelCount);
      if (!channels || channels > capacity) throw new Error('Cannot route ' + channels + ' captured channels to a ' + capacity + '-channel output');
      if (channels > owned.destination.channelCount) owned.destination.channelCount = channels;
      destination = owned.destination;
      volume = owned.createGain();
      volume.gain.value = element.muted ? 0 : element.volume;
      volume.connect(destination);
      element.addEventListener('volumechange', () => {
        if (!element.muted) { muted = false; element.muted = true; }
        volume!.gain.value = muted ? 0 : element.volume;
      }, { signal: events.signal });
      track.addEventListener('ended', lost, { signal: events.signal });
      stream.addEventListener('removetrack', e => { if (e.track.kind === 'audio') lost(); }, { signal: events.signal });
    } else if (pcm) {
      source = pcm.node; destination = pcm.destination ?? source.context.destination;
    }
    const available = () => !closed && (!element || (canCaptureAudio(element) && track?.readyState === 'live' && track.getSettings().channelCount === channels));
    if (!available()) throw new Error('The audio output changed');
    update(settings);
    return { update, close, channels, available };
  } catch (reason) { close(); throw reason; }
}
