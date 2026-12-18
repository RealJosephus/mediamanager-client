interface Controls {
  pausable?: boolean;
  seekable?: boolean;
  play(): void | Promise<void>;
  pause(): void | Promise<void>;
  seek(seconds: number): void | Promise<void>;
  position(): number;
  duration(): number;
  playbackRate?(): number;
  previousTrack?(): void;
  nextTrack?(): void;
  stop?(): void;
}
export type PresentationTransport = Pick<Controls, 'play' | 'pause' | 'seek' | 'previousTrack' | 'nextTrack' | 'stop'>;

const owners = new WeakMap<Navigator, () => void>();
const viewportStyles = { position: 'fixed', top: '0', right: '0', bottom: '0', left: '0', width: '100dvw', height: '100dvh',
  'max-width': 'none', 'max-height': 'none', 'z-index': '2147483647', 'background-color': 'black' };

/** Keeps the complete player surface, including overlays, in the document during immersive playback. */
export function createPlaybackPresentation(container: HTMLElement, controls: Controls, metadata?: MediaMetadataInit) {
  const document = container.ownerDocument;
  const view = document.defaultView!;
  const navigator = view.navigator as Navigator & { audioSession?: { type: string } };
  const listeners = new AbortController();
  const styles = new Map<string, [string, string]>();
  const handlers: MediaSessionAction[] = [];
  let sentinel: WakeLockSentinel | undefined;
  let requesting = false, playing = false, closed = false;
  let positionPublished = false;
  let previousType: string | undefined, previousMetadata: MediaMetadata | null = null;
  let previousState: MediaSessionPlaybackState = 'none';

  function wantsLock() {
    return !closed && playing && styles.size > 0 && document.visibilityState === 'visible';
  }
  function updateLock() {
    if (!wantsLock()) {
      if (sentinel) { void sentinel.release().catch(() => {}); sentinel = undefined; }
      return;
    }
    if (requesting || sentinel || !navigator.wakeLock) return;
    requesting = true;
    void navigator.wakeLock.request('screen').then(lock => {
      if (!wantsLock()) { void lock.release().catch(() => {}); return; }
      sentinel = lock;
      lock.addEventListener('release', () => { if (sentinel === lock) sentinel = undefined; }, { once: true });
    }, () => { /* The browser may deny a screen lock while power saving. */ }).finally(() => { requesting = false; });
  }
  function setImmersive(enabled: boolean) {
    if (enabled === !!styles.size || (enabled && (closed || owners.get(navigator) !== relinquish))) return;
    if (enabled) {
      for (const [key, value] of Object.entries(viewportStyles)) {
        styles.set(key, [container.style.getPropertyValue(key), container.style.getPropertyPriority(key)]);
        container.style.setProperty(key, value);
      }
    } else {
      for (const [key, [value, priority]] of styles) container.style.setProperty(key, value, priority);
      styles.clear();
    }
    updateLock();
  }
  function clearPosition() {
    if (positionPublished) {
      navigator.mediaSession.setPositionState();
      positionPublished = false;
    }
  }
  function updatePosition() {
    const system = navigator.mediaSession;
    if (closed || owners.get(navigator) !== relinquish || !system?.setPositionState || controls.seekable === false) return;
    const duration = controls.duration(), position = controls.position(), playbackRate = controls.playbackRate?.() ?? 1;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || !Number.isFinite(playbackRate) || playbackRate === 0) {
      clearPosition();
      return;
    }
    system.setPositionState({ duration, position: Math.max(0, Math.min(duration, position)), playbackRate });
    positionPublished = true;
  }
  function relinquish() {
    if (owners.get(navigator) !== relinquish) return;
    owners.delete(navigator);
    playing = false;
    setImmersive(false);
    if (navigator.audioSession && previousType !== undefined) navigator.audioSession.type = previousType;
    if (navigator.mediaSession) {
      clearPosition();
      for (const action of handlers) navigator.mediaSession.setActionHandler(action, null);
      handlers.length = 0;
      navigator.mediaSession.metadata = previousMetadata;
      navigator.mediaSession.playbackState = previousState;
    }
  }
  function activate() {
    if (closed || owners.get(navigator) === relinquish) return;
    owners.get(navigator)?.();
    owners.set(navigator, relinquish);
    if (navigator.audioSession) {
      previousType = navigator.audioSession.type;
      navigator.audioSession.type = 'playback';
    }
    const system = navigator.mediaSession;
    if (!system) return;
    previousMetadata = system.metadata;
    previousState = system.playbackState;
    system.metadata = metadata && view.MediaMetadata ? new view.MediaMetadata(metadata) : null;
    updatePosition();
    const actions = {
      ...(controls.pausable !== false && { play: () => controls.play(), pause: () => controls.pause() }),
      ...(controls.previousTrack && { previoustrack: controls.previousTrack }),
      ...(controls.nextTrack && { nexttrack: controls.nextTrack }),
      ...(controls.stop && { stop: controls.stop }),
      ...(controls.seekable !== false && {
        seekto: (detail: MediaSessionActionDetails) => detail.seekTime,
        seekbackward: (detail: MediaSessionActionDetails) => controls.position() - (detail.seekOffset ?? 10),
        seekforward: (detail: MediaSessionActionDetails) => controls.position() + (detail.seekOffset ?? 10),
      }),
    };
    for (const action of Object.keys(actions) as (keyof typeof actions)[]) {
      try {
        system.setActionHandler(action, details => {
          if (owners.get(navigator) !== relinquish) return;
          void Promise.resolve().then(() => {
            if (owners.get(navigator) !== relinquish) return;
            const result = actions[action]?.(details);
            if (typeof result !== 'number') return result;
            const duration = controls.duration();
            if (Number.isFinite(result)) return controls.seek(Math.max(0, Math.min(Number.isFinite(duration) ? duration : Infinity, result)));
          }).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
        });
        handlers.push(action);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error;
      }
    }
  }
  document.addEventListener('visibilitychange', updateLock, { signal: listeners.signal });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !styles.size ||
      [...document.querySelectorAll('dialog[open], [role="listbox"], [aria-modal="true"], [data-player-drawer="open"]')]
        .some(layer => !layer.contains(container))) return;
    setImmersive(false);
  }, { signal: listeners.signal });
  return {
    activate, setImmersive, updatePosition,
    setPlaying(value: boolean) {
      if (closed || owners.get(navigator) !== relinquish) return;
      playing = value;
      if (navigator.mediaSession) navigator.mediaSession.playbackState = value ? 'playing' : 'paused';
      updatePosition();
      updateLock();
    },
    destroy() {
      closed = true;
      listeners.abort();
      relinquish();
    },
  };
}
