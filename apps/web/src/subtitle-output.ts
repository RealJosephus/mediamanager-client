import type { FilePlayback } from './file-player';
import { message as t } from '@mediamanager/i18n';

interface DocumentPip {
  requestWindow(size: { width: number; height: number }): Promise<Window>;
}

export function subtitleOutput(container: HTMLElement, session: FilePlayback, canPair: boolean, signal: AbortSignal,
  onError: (message: string) => void, paired: () => boolean, reset: () => void) {
  const owner = container.ownerDocument;
  const pip = (owner.defaultView as (Window & { documentPictureInPicture?: DocumentPip }) | null)?.documentPictureInPicture;
  const supported = canPair && pip && !session.video?.mediaKeys && !session.video?.disablePictureInPicture;
  let active: Window | undefined, restore: (() => void) | undefined, opening = false;
  function limited() { onError(t('player:subtitleOutputLimited')); return false; }
  function close() {
    const current = active;
    restore?.();
    if (current && !current.closed) current.close();
  }
  signal.addEventListener('abort', close, { once: true });
  function moved() {
    container.dispatchEvent(new Event('subtitle-window-changed'));
    reset();
  }
  async function pictureInPicture() {
    if (active) { close(); return false; }
    if (!paired() && session.pictureInPicture) return session.pictureInPicture();
    if (!supported || !pip || session.video?.mediaKeys || session.video?.disablePictureInPicture) return limited();
    if (opening || signal.aborted) return false;
    opening = true;
    try {
      const ratio = container.clientWidth / (container.clientHeight || 1) || 16 / 9;
      const child = await pip.requestWindow({ width: 480, height: Math.max(160, Math.round(480 / ratio)) });
      if (signal.aborted || !container.parentNode) { child.close(); return false; }
      active = child;
      const doc = child.document, marker = owner.createComment('media surface');
      container.before(marker);
      const events = new AbortController();
      restore = () => {
        if (active !== child) return;
        active = undefined;
        restore = undefined;
        events.abort();
        if (marker.parentNode) marker.replaceWith(container);
        moved();
      };
      child.addEventListener('pagehide', restore, { signal: events.signal, once: true });
      // Move the existing surface and both renderers. No screen extraction,
      // secondary video element, credential handoff or canvas video readback.
      doc.documentElement.lang = owner.documentElement.lang;
      doc.documentElement.dir = owner.documentElement.dir;
      doc.title = owner.title;
      for (const sheet of owner.querySelectorAll('style, link[rel="stylesheet"]')) doc.head.append(sheet.cloneNode(true));
      const root = doc.createElement('main');
      root.className = 'stage inactive';
      root.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;aspect-ratio:auto;border-radius:0';
      const toggle = doc.createElement('button');
      toggle.type = 'button';
      toggle.className = 'subtitle-pip-toggle';
      function label() { toggle.textContent = t(session.state().paused ? 'common:play' : 'common:pause'); }
      const togglePause = async () => {
        if (session.state().paused) await session.play(); else await session.pause();
        label();
      };
      toggle.addEventListener('click', () => void togglePause().catch(() => limited()), { signal: events.signal });
      child.addEventListener('keydown', event => {
        if (event.code === 'Space' && event.target !== toggle) {
          event.preventDefault();
          void togglePause().catch(() => limited());
        }
      }, { signal: events.signal });
      label();
      const timer = child.setInterval(label, 500);
      events.signal.addEventListener('abort', () => child.clearInterval(timer), { once: true });
      doc.body.append(root);
      root.append(container, toggle);
      moved();
      return true;
    } catch (reason) {
      close();
      throw reason;
    } finally { opening = false; }
  }
  return {
    pictureInPicture: session.pictureInPicture || supported ? pictureInPicture : undefined,
    systemFullscreen: session.systemFullscreen && (async () => {
      if (!paired()) return session.systemFullscreen!();
      const stage = container.closest<HTMLElement>('.stage');
      if (!stage?.requestFullscreen || !owner.fullscreenEnabled) return limited();
      if (owner.fullscreenElement === stage) { await owner.exitFullscreen(); return false; }
      await stage.requestFullscreen();
      return true;
    }),
  };
}
