export interface SpatialCommand {
  action: 'space';
  document: string;
  media: number;
  op: 'enter' | 'leave' | 'pause' | 'play' | 'seek' | 'read';
  seconds?: number;
  subtitles?: boolean;
}

// A compositor display uses the site's original element. Keep siblings laid
// out so a site adapter can still detect ads and interaction prompts.
const rules = `
html[data-mm-screen], html[data-mm-screen] [data-mm-screen-parent] {
  perspective: none !important; contain: none !important; transform: none !important;
  filter: none !important; backdrop-filter: none !important; will-change: auto !important;
  clip-path: none !important; overflow: visible !important; opacity: 1 !important;
  content-visibility: visible !important; transition: none !important; animation: none !important;
}
html[data-mm-screen] { background: black !important; overflow: hidden !important; }
html[data-mm-screen] :not([data-mm-screen-parent], [data-mm-screen-video]) {
  opacity: 0 !important; pointer-events: none !important;
  animation: none !important; transition: none !important;
}
html[data-mm-screen] *::before, html[data-mm-screen] *::after { content: none !important; }
html[data-mm-screen] video[data-mm-screen-video] {
  position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  margin: 0 !important; border: 0 !important; padding: 0 !important; transform: none !important;
  width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important;
  object-fit: contain !important; object-position: center !important; background: black !important;
  clip-path: none !important; transition: none !important; animation: none !important;
}
html[data-mm-screen="closed"] [data-mm-screen-parent], html[data-mm-screen="closed"] video[data-mm-screen-video] {
  visibility: hidden !important; opacity: 0 !important;
}
html[data-mm-screen] video::-webkit-media-controls { display: none !important; }
`;

function openScreen(video: HTMLVideoElement, subtitles: boolean) {
  const root = document.documentElement;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(rules);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const parents: HTMLElement[] = [];
  for (let node = video.parentElement; node && node !== root; node = node.parentElement) {
    parents.push(node);
    node.setAttribute('data-mm-screen-parent', '');
  }
  video.setAttribute('data-mm-screen-video', '');
  root.setAttribute('data-mm-screen', 'open');
  const controls = video.controls;
  video.controls = false;
  const selected = new Set<TextTrack>();
  function caption() {
    const lines: string[] = [];
    for (const track of Array.from(video.textTracks)) {
      if (track.kind !== 'captions' && track.kind !== 'subtitles') continue;
      if (track.mode === 'showing') {
        selected.add(track);
        track.mode = 'hidden';
      }
      if (!subtitles || !selected.has(track) || track.mode !== 'hidden') continue;
      for (const cue of Array.from(track.activeCues ?? [])) {
        if (cue instanceof VTTCue) lines.push(cue.getCueAsHTML().textContent ?? '');
      }
    }
    if (subtitles && !lines.length) {
      for (const node of document.querySelectorAll<HTMLElement>('[data-mm-screen-caption]')) {
        if (node.getClientRects().length && !node.closest('[hidden],[aria-hidden=true]') &&
            getComputedStyle(node).visibility === 'visible') lines.push(node.innerText);
      }
    }
    return lines.join('\n').trim().slice(0, 4096);
  }
  return {
    blank() { root.setAttribute('data-mm-screen', 'closed'); },
    close() {
      root.removeAttribute('data-mm-screen');
      for (const node of parents) node.removeAttribute('data-mm-screen-parent');
      video.removeAttribute('data-mm-screen-video');
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
      video.controls = controls;
      for (const track of selected) if (track.mode === 'hidden') track.mode = 'showing';
    },
    read(command: SpatialCommand) {
      if (!video.isConnected || !document.adoptedStyleSheets.includes(sheet) ||
          root.getAttribute('data-mm-screen') !== 'open' || video.parentElement !== parents[0]) return;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const seekable = duration > 0 && video.seekable.length > 0;
      if (command.op === 'play') void video.play().catch(() => {});
      if (command.op === 'pause') video.pause();
      if (command.op === 'seek' && seekable && typeof command.seconds === 'number' && Number.isFinite(command.seconds)) {
        video.currentTime = Math.max(0, Math.min(duration, command.seconds));
      }
      return { time: video.currentTime, duration, paused: video.paused, ended: video.ended, seekable, caption: caption() };
    },
  };
}

export function spatialViewport() {
  let screen: ReturnType<typeof openScreen> | undefined;
  let revision: number | undefined;
  return {
    invalidate() { screen?.blank(); },
    close(media?: number) {
      if (media !== undefined && media !== revision) return;
      screen?.close();
      screen = undefined;
      revision = undefined;
    },
    update(video: HTMLVideoElement, command: SpatialCommand) {
      if (command.op === 'enter' && !screen) {
        screen = openScreen(video, command.subtitles === true);
        revision = command.media;
      }
      if (command.media !== revision) return;
      return screen?.read(command);
    },
    get active() { return !!screen; },
  };
}
