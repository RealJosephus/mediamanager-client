import limiterUrl from './music-limiter.worklet.js?url&no-inline';
import type { PcmOutput } from './playback-audio-filters';

/** Keep normalization downstream of optional filters. The element retains its
 * own timeline, volume and mute controls, and is never captured a second time. */
export async function levelNode(context: BaseAudioContext, gainDb: number) {
  const scale = 10 ** (Math.max(-24, Math.min(24, Number.isFinite(gainDb) ? gainDb : 0)) / 20);
  if (scale <= 1) {
    const node = context.createGain();
    node.gain.value = scale;
    return node;
  }
  if (context.audioWorklet && typeof AudioWorkletNode === 'function') {
    try {
      await context.audioWorklet.addModule(limiterUrl);
      return new AudioWorkletNode(context, 'music-peak-limiter', { processorOptions: { scale } });
    } catch { /* Local HTTP playback and some WebViews do not support worklet modules. */ }
  }
  // Apply the gain inside a soft knee so the input never clips before
  // limiting. The response is linear up to 90% of full scale.
  const shaper = context.createWaveShaper();
  shaper.curve = Float32Array.from({ length: 65537 }, (_, i) => {
    const value = (i / 32768 - 1) * scale, peak = Math.abs(value);
    return peak <= 0.9 ? value : Math.sign(value) * (0.9 + 0.08 * Math.tanh((peak - 0.9) / 0.08));
  });
  return shaper;
}

export async function musicLevels(media: HTMLMediaElement, gainDb: number, signal: AbortSignal) {
  if (!gainDb || !globalThis.AudioContext || media.mediaKeys || media.sinkId && media.sinkId !== 'default') return;
  const context = new AudioContext();
  let source: MediaElementAudioSourceNode | undefined, target: AudioNode | undefined;
  const close = () => {
    source?.disconnect();
    target?.disconnect();
    if (context.state !== 'closed') void context.close().catch(() => undefined);
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    target = await levelNode(context, gainDb);
    signal.throwIfAborted();
    target.connect(context.destination);
    const destination = target;
    let route: PcmOutput | undefined;
    return {
      get pcm() { return route; },
      attach() {
        if (route || signal.aborted || media.mediaKeys || context.state === 'closed') return;
        try {
          source = context.createMediaElementSource(media);
          source.connect(destination);
          route = { node: source, channels: context.destination.channelCount, destination };
        } catch { close(); }
      },
      resume() {
        if (context.state === 'suspended') void context.resume().catch(() => undefined);
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
