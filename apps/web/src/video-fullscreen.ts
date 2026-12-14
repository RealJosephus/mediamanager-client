import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from 'react';
import type { LibraryPlayer } from './library-movie-player';
import { videoOrientation } from './window-appearance';

type Direction = 'landscape' | 'portrait';
type MobileOrientation = ScreenOrientation & { lock?(direction: Direction): Promise<void> };

// Keep captions and overlays in the fullscreen element. On WebViews the native
// presentation owns both system bars and rotation, including downloaded video.
export function useVideoFullscreen(stage: RefObject<HTMLElement | null>, player: LibraryPlayer | null | undefined,
  active: boolean, setActive: (enabled: boolean) => void) {
  const pending = useRef<Promise<void> | undefined>(undefined);
  const exited = useEffectEvent(() => {
    player?.setImmersive(false);
    setActive(false);
  });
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
        const next = videoOrientation(ratio).orientation;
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
  }, [active, player, player?.video, stage]);

  return () => {
    if (!player) return;
    const node = stage.current;
    player.setImmersive(!active);
    setActive(!active);
    if (active || !node || '__TAURI_INTERNALS__' in window || !navigator.maxTouchPoints ||
      !document.fullscreenEnabled || document.fullscreenElement) return;
    pending.current = node.requestFullscreen({ navigationUI: 'hide' }).then(() => {
      if (document.fullscreenElement === node && !pending.current) {
        void document.exitFullscreen().catch(() => {});
      }
    }, () => { /* Keep the in-page player when the system refuses fullscreen. */ });
  };
}
