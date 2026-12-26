import { maximumPlaybackRate, playbackLevels } from '@mediamanager/app-state/playback-levels';

interface EngineLevels {
  isSuspended?(): boolean;
  resume?(): Promise<void>;
  getPlaybackRate(): number;
  setPlaybackRate(rate: number): void | Promise<void>;
  getVolume(): number | undefined;
  setVolume(volume: number, immediate?: boolean): void | Promise<void>;
}

// Desktop website mode on iPad reports Macintosh.
export function appleTouchBrowser() {
  return navigator.maxTouchPoints > 0 && /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent)
    && /AppleWebKit/.test(navigator.userAgent);
}

let primed: AudioContext | undefined;

/** Unlock PCM synchronously, before fetching playback info consumes the tap. */
export function preparePlaybackAudio() {
  if (!appleTouchBrowser() || '__TAURI_INTERNALS__' in window || typeof AudioContext !== 'function'
    || navigator.userActivation?.isActive === false) return;
  try {
    const active = window.AVPlayer?.audioContext ?? primed;
    const context = active ?? (primed ??= new AudioContext());
    if (context.state !== 'running') void context.resume().catch(() => {});
    if (!active) window.setTimeout(() => {
      if (primed !== context) return;
      primed = undefined;
      void context.close().catch(() => {});
    }, 30000);
  } catch { /* The speaker button can retry if the device is unavailable. */ }
}

export function adoptPreparedAudioContext(engine: { audioContext?: AudioContext }) {
  if (!primed || engine.audioContext) return;
  engine.audioContext = primed;
  primed = undefined;
}

function independentVolume(element: HTMLMediaElement) {
  // Probe a detached element. On some mobile systems the setter has no effect.
  try {
    const probe = element.ownerDocument.createElement('video');
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch { return false; }
}

// On iOS media elements may expose mute but ignore every write to volume.
// Route only local or CORS-enabled media, and only after the user adjusts it.
function elementGain(element: HTMLMediaElement, signal: AbortSignal) {
  if (typeof AudioContext !== 'function' || !AudioContext.prototype.createMediaElementSource) return;
  const url = element.currentSrc || element.src;
  if (url && !element.crossOrigin && new URL(url, location.href).origin !== location.origin) return;
  let context: AudioContext | undefined, gain: GainNode | undefined;
  let source: MediaElementAudioSourceNode | undefined;
  const resume = () => {
    if (context && context.state !== 'running' && context.state !== 'closed') void context.resume().catch(() => {});
  };
  signal.addEventListener('abort', () => {
    source?.disconnect();
    gain?.disconnect();
    void context?.close().catch(() => {});
  }, { once: true });
  return async (value: number) => {
    if (!context) {
      context = new AudioContext();
      // Some platforms only grant activation at the end of a swipe.
      for (const event of ['pointerup', 'touchend', 'click']) {
        element.ownerDocument.addEventListener(event, resume, { capture: true, passive: true, signal });
      }
    }
    if (context.state !== 'running') {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([context.resume(), new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error('Audio playback unavailable')), 2500);
        })]);
      } finally { clearTimeout(timeout); }
      signal.throwIfAborted();
    }
    if (!gain) {
      const node = context.createGain();
      node.gain.value = value;
      node.connect(context.destination);
      source = context.createMediaElementSource(element);
      source.connect(node);
      gain = node;
    } else {
      gain.gain.setTargetAtTime(value, context.currentTime, .008);
    }
  };
}

export function browserLevels({ element, engine, hasAudio, canChangeSpeed, signal, updatePosition, allowGain = true }: {
  element?: HTMLMediaElement; engine?: EngineLevels; hasAudio: boolean; canChangeSpeed: boolean;
  signal: AbortSignal; updatePosition?(): void; allowGain?: boolean;
}) {
  const directVolume = hasAudio && element && !appleTouchBrowser() && independentVolume(element);
  const setGain = allowGain && hasAudio && element && !directVolume ? elementGain(element, signal) : undefined;
  const variable = hasAudio && (element ? directVolume || !!setGain : engine?.getVolume() !== undefined);
  const readRate = () => engine ? engine.getPlaybackRate() : element!.playbackRate;
  // Safari can start a muted video while the independent PCM context still
  // needs a gesture. Reflect that in the existing sound control.
  let gain = engine?.getVolume() ?? 1, muted = !element && !!engine?.isSuspended?.();
  function read() {
    return {
      rate: canChangeSpeed ? readRate() : undefined,
      volume: variable ? Math.round((element && directVolume ? element.volume : gain) * 100) : undefined,
      muted: hasAudio && (element || variable) ? element?.muted ?? muted : undefined,
    };
  }
  const controller = playbackLevels(read(), maximumPlaybackRate, async (key, value) => {
    signal.throwIfAborted();
    if (key === 'rate') {
      if (engine) await engine.setPlaybackRate(value);
      else element!.playbackRate = value;
      if (readRate() !== value) throw Error('Playback rate unavailable');
      updatePosition?.();
    } else if (element && key === 'muted') {
      element.muted = !!value;
      if (element.muted !== !!value) throw Error('Player mute unavailable');
    } else if (setGain) {
      await setGain(value / 100);
      gain = value / 100;
    } else if (element) {
      if (engine) await engine.setVolume(value / 100, true);
      else element.volume = value / 100;
      if (Math.round(element.volume * 100) !== value) throw Error('Player volume unavailable');
    } else if (engine) {
      const silent = key === 'muted' ? !!value : muted;
      if (!silent && engine.isSuspended?.()) {
        await engine.resume?.();
        if (engine.isSuspended()) throw Error('Audio playback unavailable');
      }
      const next = key === 'volume' ? value / 100 : gain;
      const applied = silent ? 0 : next;
      await engine.setVolume(applied, true);
      if (engine.getVolume() !== applied) throw Error('Audio gain unavailable');
      muted = silent;
      gain = next;
    }
  });
  const refresh = () => controller.refresh(read());
  element?.addEventListener('volumechange', refresh, { signal });
  element?.addEventListener('ratechange', refresh, { signal });
  return controller;
}
