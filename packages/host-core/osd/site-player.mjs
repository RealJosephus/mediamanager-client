import { tr, pageDirection } from './page-language.mjs';
import { mountControls } from './video.mjs';
import { pageMedia, reserveStream, apertureCSS } from './page-media.mjs';

export const list = (root, selectors) => [...root.querySelectorAll(selectors)];
export const text = node => (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '')
  .replace(/\s+/gu, ' ').trim().slice(0, 250);
// Page selectors and references never enter the transport definition.
function pageControls(site, player, theater, original) {
  return {
    tr, direction: pageDirection, theater, original,
    title: () => site.title?.() || '',
    live: () => !!site.live?.(player),
    heatmap: pageHeatmap(site, player),
    commentLabel: tr(site.commentLabel === 'Danmaku' ? 'danmaku' : 'captions'),
    commentPanel: site.commentLabel === 'Danmaku' ? 'comments' : 'tracks',
    captions: () => site.captions(player),
    layers: () => list(player, site.commentLayers).filter(node => !node.parentElement?.closest(site.commentLayers)),
    episodes: () => site.episodes(player),
    quality: current => site.quality(player, current),
    native: section => site.native?.(player, section),
  };
}

function pageHeatmap(site, player) {
  let previousPaths = [];
  // Sites create or replace their graph asynchronously. Only transfer bounded
  // geometry, never markup, links or event handlers from the underlying page.
  return function updateHeatmap(heat, seekable) {
    if (!site.heatmap) return;
    const parts = [];
    let size = 0;
    if (seekable) for (const source of player.querySelectorAll(site.heatmap)) {
      if (parts.length >= 100) break;
      if (source instanceof HTMLCanvasElement && source.width && source.height) {
        let canvas = heat.firstElementChild;
        if (!(canvas instanceof HTMLCanvasElement)) {
          canvas = document.createElement('canvas');
          canvas.width = Math.min(1600, source.width);
          canvas.height = Math.min(120, source.height);
          heat.replaceChildren(canvas);
          previousPaths = [];
        }
        const context = canvas.getContext('2d');
        if (!context) continue;
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        return;
      }
      const svg = source.ownerSVGElement, data = source.getAttribute('d');
      if (!svg || !data || size + data.length > 100000 || !/^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\s-]+$/.test(data)) continue;
      const box = svg.viewBox.baseVal;
      const width = box.width || svg.width.baseVal.value, height = box.height || svg.height.baseVal.value;
      if (!(width > 0 && height > 0)) continue;
      const viewBox = [box.x, box.y, width, height].join(' ');
      const bounds = site.heatmapSection?.(source);
      if (bounds === null) continue;
      const left = Math.max(0, bounds?.left ?? 0);
      const span = Math.min(1 - left, bounds?.width ?? 1);
      if (span <= 0) continue;
      parts.push({ data, viewBox, left, span });
      size += data.length;
      if (!bounds) break;
    }
    if (parts.length === previousPaths.length && heat.childElementCount === parts.length &&
        parts.every(({ data, viewBox, left, span }, i) => {
          const last = previousPaths[i];
          return data === last.data && viewBox === last.viewBox && left === last.left && span === last.span;
        })) return;
    previousPaths = parts;
    heat.replaceChildren(...parts.map(({ data, viewBox, left, span }) => {
      const graph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      graph.setAttribute('viewBox', viewBox);
      graph.setAttribute('preserveAspectRatio', 'none');
      graph.style.left = (left * 100) + '%';
      graph.style.width = (span * 100) + '%';
      const path = document.createElementNS(graph.namespaceURI, 'path');
      path.setAttribute('d', data);
      graph.append(path);
      return graph;
    }));
  };
}

export function displayed(node) {
  if (!node?.isConnected || !node.getClientRects().length || node.hidden || node.closest('[aria-hidden=true]')) return false;
  const style = getComputedStyle(node);
  return style.visibility === 'visible' && Number(style.opacity) > 0;
}
export function choices(nodes, selected) {
  const keys = new Set(), values = [];
  for (const target of nodes) {
    const title = text(target);
    if (!title || keys.has(title)) continue;
    keys.add(title);
    values.push({ text: title, target, select: () => target.click(),
      disabled: target.disabled || target.getAttribute('aria-disabled') === 'true',
      selected: target.matches('[aria-current=true],[aria-checked=true],[aria-selected=true],[selected],.selected,.active,.on') || !!selected?.(target) });
  }
  return values;
}
export async function awaitItems(read, active, duration = 600) {
  const end = performance.now() + duration;
  do {
    if (!active()) return [];
    const items = read();
    if (items.length) return items;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (performance.now() < end);
  return [];
}

const theaterCSS = `
html[data-mm-theater-page], html[data-mm-theater-page] body {
  overflow: hidden !important; overscroll-behavior: none;
}
html[data-mm-theater-page] [data-mm-theater] {
  position: fixed !important; inset: 0 !important;
  width: 100vw !important; height: 100vh !important; height: 100dvh !important;
  min-width: 0 !important; min-height: 0 !important;
  max-width: none !important; max-height: none !important; margin: 0 !important;
  background: black !important; border-radius: 0 !important; z-index: 2147483500 !important;
}
html[data-mm-theater-page] [data-mm-player-parent] {
  transform: none !important; translate: none !important; perspective: none !important;
  filter: none !important; backdrop-filter: none !important; isolation: auto !important;
  contain: none !important; container-type: normal !important; will-change: auto !important;
  z-index: auto !important;
}
html[data-mm-theater-page] [data-mm-player-parent]:not(body) { overflow: visible !important; }
html[data-mm-theater-page] [data-mm-theater] video, [data-mm-player]:fullscreen video {
  object-fit: contain !important; border-radius: 0 !important;
}
html [data-mm-theater-toggle] {
  position: fixed !important; inset-block-start: max(8px, env(safe-area-inset-top));
  inset-inline-end: max(12px, env(safe-area-inset-right));
  z-index: 2147483601 !important; border: 1px solid #ffffff50; border-radius: 22px;
  background: #101015e6; color: #e5e5ea; cursor:pointer;
  padding: 8px 14px; min-height: 44px; min-width: 44px;
  font: 600 14px/1.3 system-ui, sans-serif;
}
html [data-mm-theater-toggle]:focus-visible { outline: 2px solid transparent; outline-offset: -2px; background: white; color: #0a0a0a; }
@media (hover:hover) {
  html [data-mm-theater-toggle]:not(:hover):not(:focus-visible) { opacity: .65; }
}
`;

// One top-level player owns theater state. Never move a video, duplicate it,
// replace its source or copy a site's DOM into our controls.
// A document can match multiple rules. Keep one observer, control tree and
// set of gesture handlers throughout same-document navigation.
let installed = false, media, preflight;
export function exchangePlayback(input) {
  return media ? media.exchange(input) : preflight?.(input);
}
export function installPlayer(site, mountTransport) {
  if (installed) return;
  installed = true;
  let player, video, route, active = false, original = false, controls, queued = false, interval;
  const encrypted = new WeakSet();
  const reservation = typeof pluginNativeVideo !== 'undefined' && pluginNativeVideo && site.stream
    ? reserveStream(site) : undefined;
  const supported = () => !original && !site.live?.(player) && !encrypted.has(video) &&
    !video?.mediaKeys && !video?.webkitKeys && (!player || !site.interrupted(player));
  if (reservation) {
    preflight = input => {
      if (input?.release || supported()) return reservation.exchange(input, video);
    };
    // Intercept the site's initial play request before any decoded frames
    // are required. Never hold an ad, protected video, live stream or preview.
    window.addEventListener('play', event => {
      const element = event.target;
      if (!(element instanceof HTMLVideoElement) || original || media?.active() ||
          !site.route() || site.ignore?.(element) || encrypted.has(element)) return;
      const box = element.closest(site.players);
      if (box && !site.live?.(box) && !site.interrupted(box)) reservation.prepare(element);
    }, true);
  }
  const ancestors = new Set();
  const style = document.createElement('style');
  style.textContent = theaterCSS + apertureCSS;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.setAttribute('data-mm-theater-toggle', '');
  function resetParents() {
    for (const parent of ancestors) parent.removeAttribute('data-mm-player-parent');
    ancestors.clear();
  }
  function show() {
    const root = document.documentElement;
    resetParents();
    if (active && player) {
      for (let node = player.parentElement; node && node !== root; node = node.parentElement) {
        ancestors.add(node);
        node.setAttribute('data-mm-player-parent', '');
      }
    }
    player?.toggleAttribute('data-mm-theater', active);
    root.toggleAttribute('data-mm-theater-page', active);
    const next = original ? tr('playerControls') : active ? tr('showPage') : tr('theater');
    if (toggle.textContent !== next) toggle.textContent = next;
    toggle.setAttribute('aria-pressed', String(active));
    toggle.setAttribute('aria-label', original ? tr('usePlayerControls') : active ? tr('showVideoPage') : tr('expandPlayer'));
    controls?.update();
  }
  const theater = {
    active: () => active,
    set(value) {
      if (!player || active === value) return;
      active = value;
      show();
      window.dispatchEvent(new Event('resize'));
    },
  };
  function originalPage() {
    original = true;
    theater.set(false);
    update();
    toggle.focus({ preventScroll: true });
  }
  toggle.addEventListener('click', event => {
    event.stopPropagation();
    if (original) { original = false; update(); }
    else theater.set(!active);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && active && !event.defaultPrevented && !document.fullscreenElement && !document.webkitFullscreenElement) {
      event.preventDefault();
      event.stopImmediatePropagation();
      theater.set(false);
    }
  });
  window.addEventListener('mm-exit-theater', () => theater.set(false));
  const captionLayers = new Set();
  function markCaptions(container) {
    const layers = container && site.captionLayers ? list(container, site.captionLayers) : [];
    for (const layer of captionLayers) if (!layers.includes(layer)) {
      layer.removeAttribute('data-mm-screen-caption');
      captionLayers.delete(layer);
    }
    for (const layer of layers) if (!captionLayers.has(layer)) {
      layer.setAttribute('data-mm-screen-caption', '');
      captionLayers.add(layer);
    }
  }
  function detach() {
    media?.release(true);
    media = undefined;
    controls?.remove();
    controls = undefined;
  }
  function unmount() {
    markCaptions();
    detach();
    toggle.remove();
    resetParents();
    player?.removeAttribute('data-mm-theater');
    document.documentElement?.removeAttribute('data-mm-theater-page');
    document.documentElement?.removeAttribute('data-mm-skip-frames');
  }
  function update() {
    if (!document.body) return;
    if (!document.documentElement) return;
    if (!style.isConnected) (document.head || document.documentElement).append(style);
    const current = site.route();
    const available = current ? list(document, 'video').map(node => ({ node, box: node.closest(site.players) }))
      .filter(({ box, node }) => box && displayed(node) && displayed(box) && !site.ignore?.(node)) : [];
    const playing = available.filter(({ node }) => !node.paused && !node.ended);
    const main = playing.length === 1 ? playing[0] : available.length === 1 ? available[0] : undefined;
    const playerChanged = main?.box !== player;
    const routeChanged = current !== route;
    if (routeChanged || playerChanged || main?.node !== video) {
      unmount();
      if (routeChanged || !main) { active = false; original = false; }
      route = current;
      player = main?.box;
      video = main?.node;
      if (active) show();
    }
    const root = document.documentElement;
    if (!main) { root.toggleAttribute('data-mm-skip-frames', !!current); return; }
    const protectedVideo = encrypted.has(video) || video.mediaKeys || video.webkitKeys;
    const full = document.fullscreenElement ?? document.webkitFullscreenElement;
    const interrupted = site.interrupted(player);
    if (interrupted && active) theater.set(false);
    const blocked = interrupted || protectedVideo || video.webkitDisplayingFullscreen ||
      document.pictureInPictureElement === video || (full && full !== player && !full.contains(player));
    root.toggleAttribute('data-mm-skip-frames', !!blocked);
    markCaptions(blocked ? undefined : player);
    if (blocked || original) reservation?.cancel(true);
    const ready = (media?.active() || reservation?.current() ||
      video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) &&
      player.clientWidth >= 230 && player.clientHeight >= 130;
    const eligible = ready && !original && !blocked;
    if (controls && (!eligible || !controls.element.isConnected)) detach();
    if (eligible && !controls) {
      const adapter = pageControls(site, player, theater, originalPage);
      adapter.metrics = () => media?.metrics();
      adapter.statistics = {
        get visible() { return !!site.statistics; },
        set visible(value) { site.statistics = value; },
      };
      function bind(clock = video, quality) {
        controls?.remove();
        controls = undefined;
        try {
          controls = mountControls(player, clock, quality ? { ...adapter, quality } : adapter, mountTransport);
        } catch {
          for (const layer of player.querySelectorAll(':scope > [data-mm-osd]')) layer.remove();
          player.removeAttribute('data-mm-player');
          media?.release(true);
          media = undefined;
          original = true;
        }
      }
      if (reservation && !adapter.live()) media = pageMedia(site, player, video, bind, () =>
        supported() && site.route() === route, reservation);
      if (!reservation?.current() || video.readyState >= 2) bind();
    }
    controls?.updateHeatmap();
    if (blocked || eligible || reservation?.current()) toggle.remove();
    else {
      const parent = full && full.contains(player) ? player : document.body;
      if (toggle.parentElement !== parent) parent.append(toggle);
      show();
    }
  }
  function schedule() {
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => { queued = false; update(); });
    }
  }
  function invalidate(event) {
    const target = event.target;
    if (!(target instanceof HTMLVideoElement)) return;
    if (event.type === 'emptied' && !target.mediaKeys && !target.webkitKeys) encrypted.delete(target);
    else encrypted.add(target);
    if (target === video) {
      detach();
      document.documentElement.toggleAttribute('data-mm-skip-frames', true);
    }
    schedule();
  }
  for (const type of ['encrypted', 'webkitneedkey', 'emptied']) window.addEventListener(type, invalidate, true);
  for (const type of ['loadedmetadata', 'loadeddata', 'playing', 'pause', 'resize', 'popstate', 'fullscreenchange',
    'webkitfullscreenchange', 'webkitbeginfullscreen', 'webkitendfullscreen', 'enterpictureinpicture', 'leavepictureinpicture']) {
    window.addEventListener(type, schedule, true);
  }
  const observer = new MutationObserver(changes => {
    if (queued) return;
    if (!video?.isConnected || controls && !controls.element.isConnected || site.route() !== route) { schedule(); return; }
    for (const change of changes) {
      if (change.type === 'attributes') {
        if (change.target === player || change.target === video || change.target.matches(site.interaction)) { schedule(); break; }
      } else if ([...change.addedNodes, ...change.removedNodes].some(node => node.nodeType === 1 &&
          (node.matches('video,' + site.interaction) || node.querySelector('video,' + site.interaction)))) { schedule(); break; }
    }
  });
  function listen() {
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden', 'style'] });
    // Covers same-document routing on engines without Navigation API,
    // autoplay transitions, native menus and lazy changes to player state.
    if (!interval) interval = setInterval(() => { if (!document.hidden) schedule(); }, 600);
    schedule();
  }
  if (window.navigation) window.navigation.addEventListener('currententrychange', schedule);
  window.addEventListener('pageshow', listen);
  window.addEventListener('pagehide', () => {
    observer.disconnect(); clearInterval(interval); interval = undefined;
    reservation?.cancel(false);
    unmount(); active = original = false; route = player = video = undefined;
  });
  listen();
}
