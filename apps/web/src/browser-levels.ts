import { maximumPlaybackRate, playbackLevels } from '@mediamanager/app-state/playback-levels';

interface EngineLevels {
  getPlaybackRate(): number;
  setPlaybackRate(rate: number): void | Promise<void>;
  getVolume(): number | undefined;
  setVolume(volume: number, immediate?: boolean): void | Promise<void>;
}

function independentVolume(element: HTMLMediaElement) {
  // Probe a detached element. On some mobile systems the setter has no effect.
  try {
    const probe = element.ownerDocument.createElement('video');
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch { return false; }
}

export function browserLevels({ element, engine, hasAudio, canChangeSpeed, signal, updatePosition }: {
  element?: HTMLMediaElement; engine?: EngineLevels; hasAudio: boolean; canChangeSpeed: boolean;
  signal: AbortSignal; updatePosition?(): void;
}) {
  const variable = hasAudio && (element ? independentVolume(element) : engine?.getVolume() !== undefined);
  const readRate = () => engine ? engine.getPlaybackRate() : element!.playbackRate;
  let gain = engine?.getVolume() ?? 1, muted = false;
  function read() {
    return {
      rate: canChangeSpeed ? readRate() : undefined,
      volume: variable ? Math.round((element ? element.volume : gain) * 100) : undefined,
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
    } else if (element) {
      if (engine) await engine.setVolume(value / 100, true);
      else element.volume = value / 100;
      if (Math.round(element.volume * 100) !== value) throw Error('Player volume unavailable');
    } else if (engine) {
      const silent = key === 'muted' ? !!value : muted;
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
