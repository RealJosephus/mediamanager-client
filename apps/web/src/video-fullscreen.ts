import { createContext, useCallback, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { LibraryPlayer } from './library-movie-player';
import { videoOrientation } from './window-appearance';
import { useDevicePreferences } from './device-preferences';

type Direction = 'landscape' | 'portrait';
type MobileOrientation = ScreenOrientation & { lock?(direction: Direction): Promise<void> };

function useSystemFullscreen(stage: RefObject<HTMLElement | null>, active: boolean, onExit: () => void) {
  const pending = useRef<Promise<void> | undefined>(undefined);
  const exited = useEffectEvent(onExit);
  useLayoutEffect(() => {
    const node = stage.current;
    if (!active || !node || !pending.current) return;
    let entered = document.fullscreenElement === node;
    const changed = () => {
      if (document.fullscreenElement === node) entered = true;
      else if (entered && !document.fullscreenElement) exited();
    };
    document.addEventListener('fullscreenchange', changed);
    return () => {
      pending.current = undefined;
      document.removeEventListener('fullscreenchange', changed);
      if (document.fullscreenElement === node) void document.exitFullscreen().catch(() => {});
    };
  }, [active, stage]);
  function enter(automatic = false) {
    const node = stage.current;
    if (!node || '__TAURI_INTERNALS__' in window || (!automatic && !navigator.maxTouchPoints) ||
      !document.fullscreenEnabled || document.fullscreenElement || navigator.userActivation?.isActive === false) return;
    pending.current = node.requestFullscreen({ navigationUI: 'hide' }).then(() => {
      if (document.fullscreenElement === node && !pending.current) {
        void document.exitFullscreen().catch(() => {});
      }
    }, () => { /* Keep the in-page player when the system refuses fullscreen. */ });
  }
  return { pending, enter };
}

// Keep the browser's fullscreen element mounted while a new episode replaces the decoder.
export function useEpisodeScreen(dismiss: () => void | Promise<void>) {
  const host = useRef<HTMLDivElement>(null);
  const stop = useRef<(() => void) | null>(null);
  const [opening, setOpening] = useState<HTMLDivElement | null>(null);
  const [active, setActive] = useState(false);
  const [stopping, setStopping] = useState(false);
  const system = useSystemFullscreen(host, active, () => setActive(false));
  return { host, stop, active, setActive, system, opening, setOpening, stopping, setStopping,
    dismiss: () => { if (!stopping) return dismiss(); } };
}
export const EpisodeScreen = createContext<ReturnType<typeof useEpisodeScreen> | undefined>(undefined);

export function useVideoDirection(aspect?: number) {
  const { direction } = useDevicePreferences();
  return direction.value === 'auto' ? videoOrientation(aspect) : { orientation: direction.value };
}

// On WebViews the native presentation owns both system bars and rotation.
export function useVideoFullscreen(stage: RefObject<HTMLElement | null>, player: LibraryPlayer | null | undefined,
  active: boolean, setActive: (enabled: boolean) => void, shared?: ReturnType<typeof useSystemFullscreen>) {
  const local = useSystemFullscreen(stage, active && !shared, () => {
    player?.setImmersive(false);
    setActive(false);
  });
  const { pending, enter } = shared ?? local;
  const { direction } = useDevicePreferences();
  const preferred = direction.value;

  useLayoutEffect(() => {
    if (!shared && active && player) player.setImmersive(true);
  }, [player, active, shared]);

  useLayoutEffect(() => {
    const node = stage.current;
    if (!node || !player || '__TAURI_INTERNALS__' in window) return;
    const orientation: MobileOrientation | undefined = active && navigator.maxTouchPoints ? window.screen.orientation : undefined;
    let disposed = false;
    let requested: Direction | undefined;
    let aspect: number | undefined;
    let reading = false, changed = false;
    const release = () => {
      if (!requested) return;
      requested = undefined;
      try { orientation?.unlock?.(); } catch { /* The browser may already have released it. */ }
    };
    const sync = async () => {
      if (disposed) return;
      if (document.hidden) { release(); return; }
      if (reading) { changed = true; return; }
      reading = true;
      try {
        await pending.current;
        if (disposed) return;
        const video = player.video;
        const frame = video ? { width: video.videoWidth, height: video.videoHeight }
          : player.subtitleFrame?.() ?? (orientation?.lock ? await player.statistics() : undefined);
        if (disposed || document.hidden) return;
        const ratio = frame?.width && frame.height ? frame.width / frame.height : undefined;
        if (ratio && ratio > 0 && Number.isFinite(ratio) && ratio !== aspect) {
          aspect = ratio;
          node.style.setProperty('--video-aspect', String(Math.max(9 / 16, Math.min(16 / 9, ratio))));
        }
        if (!orientation?.lock) return;
        const next = preferred === 'auto' ? videoOrientation(ratio).orientation : preferred;
        if (next === requested) return;
        if (!next) { release(); return; }
        requested = next;
        // Ordinary web pages can require fullscreen first. Standalone apps may
        // accept a lock even if the Fullscreen API is unavailable.
        await orientation.lock(next);
      } catch {
        // The viewport presentation remains usable when the browser denies rotation.
      } finally {
        reading = false;
        if (changed) { changed = false; void sync(); }
      }
    };
    const video = player.video;
    video?.addEventListener('resize', sync);
    video?.addEventListener('loadedmetadata', sync);
    document.addEventListener('visibilitychange', sync);
    const timer = !video && (player.subtitleFrame || orientation?.lock) ? window.setInterval(sync, 500) : undefined;
    void sync();
    return () => {
      disposed = true;
      clearInterval(timer);
      video?.removeEventListener('resize', sync);
      video?.removeEventListener('loadedmetadata', sync);
      document.removeEventListener('visibilitychange', sync);
      node.style.removeProperty('--video-aspect');
      release();
    };
  }, [active, player, player?.video, stage, pending, preferred]);

  // Remote input may arrive twice before the next render. It may change
  // the app's presentation, but cannot spend a local user activation.
  const presented = useRef(active);
  useLayoutEffect(() => { presented.current = active; }, [active, player]);
  const togglePresentation = useCallback(() => {
    if (!player) return;
    if (!shared && presented.current) player.setImmersive(false);
    presented.current = !presented.current;
    setActive(presented.current);
    return presented.current;
  }, [player, shared, setActive]);
  function toggle() {
    if (togglePresentation()) enter();
  }
  function enterOnPlay() {
    if (active) return;
    setActive(true);
    enter(true);
  }
  return { toggle, togglePresentation, enterOnPlay };
}
