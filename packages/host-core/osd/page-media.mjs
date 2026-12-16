// The site keeps ownership of navigation, sign-in and the document. No IPC
// or privileged API is installed in its world. The owner samples this binding.
export const apertureCSS = `
html[data-mm-inline], html[data-mm-inline] :has([data-mm-inline-player]),
html[data-mm-inline] [data-mm-inline-player][data-mm-player],
html[data-mm-inline] [data-mm-inline-player] :has(video[data-mm-inline-video]),
html[data-mm-inline] [data-mm-inline-player]::backdrop {
  background: transparent !important;
}
video[data-mm-inline-video] { clip-path: inset(100%) !important; }
/* The movie is behind the transparent WebView. A transparent fullscreen
   backdrop alone would also reveal the page between the two surfaces. */
html[data-mm-inline]:has([data-mm-inline-player]:is(:fullscreen,[data-mm-theater]))
  :is(body,body *):not([data-mm-inline-player],[data-mm-inline-player] *) {
  visibility: hidden !important;
}
html[data-mm-inline] [data-mm-inline-player]:is(:fullscreen,[data-mm-theater]) {
  visibility: visible !important; background: transparent !important;
}
`;

function aperture(player, video) {
  const root = document.documentElement;
  let fill = getComputedStyle(root).colorScheme === 'dark' ? '#181818' : '#fff';
  for (let node = player.parentElement; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color.startsWith('rgb(') && color !== 'rgb(0, 0, 0)') { fill = color; break; }
  }
  const cover = document.createElement('div');
  cover.style.cssText = 'position:fixed;pointer-events:none;z-index:-2147483647;box-shadow:0 0 0 300vmax ' + fill;
  cover.setAttribute('aria-hidden', 'true');
  document.body.prepend(cover);
  root.setAttribute('data-mm-inline', '');
  player.setAttribute('data-mm-inline-player', '');
  video.setAttribute('data-mm-inline-video', '');
  let last;
  return {
    measure() {
      const { x, y, width, height } = player.getBoundingClientRect();
      if (!last || last.x !== x || last.y !== y || last.width !== width || last.height !== height || last.viewport !== innerWidth) {
        last = { x, y, width, height, viewport: innerWidth };
        Object.assign(cover.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
      }
      return last;
    },
    close() {
      cover.remove();
      root.removeAttribute('data-mm-inline');
      player.removeAttribute('data-mm-inline-player');
      video.removeAttribute('data-mm-inline-video');
    },
  };
}

// Start from the document's own manifest, before a video element has
// metadata or a first frame. The element is used for layout and intent.
export function reserveStream(site) {
  let pending, timer;
  // Capture before the site or a user script replaces pause on either the
  // element or its prototype. Do not patch other media in the document.
  const pause = Function.call.bind(HTMLMediaElement.prototype.pause);
  const fallback = new WeakSet();
  function hold(offer, video) {
    const previous = Object.getOwnPropertyDescriptor(video, 'play');
    const play = async () => { offer.play = true; };
    try {
      Object.defineProperty(video, 'play', { value: play, configurable: true, writable: true });
    } catch { return; } // A locked player can still be paused by the capture listener.
    return () => {
      if (Object.getOwnPropertyDescriptor(video, 'play')?.value !== play) return;
      if (previous) Object.defineProperty(video, 'play', previous);
      else delete video.play;
    };
  }
  function cancel(resume) {
    const video = pending?.video;
    const intended = pending?.play;
    pending?.restore?.();
    pending = undefined;
    clearTimeout(timer);
    if (video && resume) {
      fallback.add(video);
      if (intended && video.isConnected && video.paused) void video.play().catch(() => {});
    }
  }
  function prepare(video) {
    const route = site.route();
    if (pending && (pending.route !== route || video && pending.video && video !== pending.video)) cancel(false);
    if (!route || document.hidden || video && (fallback.has(video) || video.ended || video.mediaKeys || video.webkitKeys)) return;
    if (!pending) {
      const stream = site.stream(video);
      const duration = stream?.duration ?? video?.duration;
      if (!stream || !(duration > 0 && Number.isFinite(duration))) return;
      pending = { id: crypto.getRandomValues(new Uint32Array(4)).join('-'), route, stream, duration };
      timer = setTimeout(() => cancel(true), 11000);
    }
    if (video) {
      if (!pending.video) {
        pending.video = video;
        pending.restore = hold(pending, video);
      }
      if (!video.paused) { pending.play = true; pause(video); }
    }
    return pending;
  }
  function exchange(input, video) {
    if (input?.release && input.id === pending?.id) { cancel(input.resume); return; }
    if (input) return pending && input.id === pending.id && JSON.stringify({ id: input.id, waiting: true });
    const offer = prepare(video);
    if (offer) return JSON.stringify({ id: offer.id, page: location.href, stream: offer.stream,
      time: video?.currentTime || 0, duration: offer.duration, title: site.title?.()?.slice(0, 240) });
  }
  return { prepare, exchange, cancel, pause, current: () => pending, fail: video => fallback.add(video), failed: video => fallback.has(video) };
}

export function pageMedia(site, player, video, bind, eligible, reservation) {
  let id, src, surface, stream, restore, changes = {}, state;
  const same = () => video.isConnected && (!src || video.currentSrc === src);
  const dispatch = name => clock.dispatchEvent(new Event(name));
  const set = (key, value, event) => {
    changes[key] = value;
    state[key] = value;
    dispatch(event);
  };
  // Only the media properties consumed by the common controls are adapted.
  // Never patch HTMLMediaElement or the page's network and history methods.
  const clock = new class extends EventTarget {
    get currentTime() { return state.time; }
    set currentTime(time) { set('time', time, 'seeked'); }
    get paused() { return state.paused; }
    get ended() { return state.ended; }
    get duration() { return state.duration; }
    get seekable() { return { length: Number(state.seekable !== false) }; }
    get buffered() { return { length: 0 }; }
    get volume() { return state.volume / 100; }
    set volume(value) { set('volume', Math.round(value * 100), 'volumechange'); }
    get muted() { return state.muted; }
    set muted(value) { set('muted', value, 'volumechange'); }
    get playbackRate() { return state.rate; }
    set playbackRate(value) { set('rate', value, 'ratechange'); }
    pause() { set('paused', true, 'pause'); }
    async play() {
      if (state.ended) { state.ended = false; this.currentTime = 0; }
      set('paused', false, 'play');
    }
  }();
  function guard() { if (surface && same() && !video.paused) reservation.pause(video); }
  function release(resume) {
    if (!surface) return;
    surface.close();
    surface = undefined;
    restore?.();
    restore = undefined;
    state.statistics = undefined;
    video.removeEventListener('play', guard);
    video.removeEventListener('playing', guard);
    if (!same()) return;
    try {
      video.currentTime = Math.max(0, Math.min(state.time, video.duration));
      video.playbackRate = state.rate;
      video.volume = state.volume / 100;
      video.muted = state.muted;
    } catch { /* The document may already be replacing the resource. */ }
    if (resume && !state.paused && !state.ended) void video.play().catch(() => {});
  }
  function quality() {
    return stream.variants?.map(({ label }, index) => ({
      text: label, selected: state.quality === index, select: () => { changes.quality = index; },
    })) ?? [];
  }
  function exchange(input) {
    if (input?.release && input.id === id) {
      if (!surface) return reservation.exchange(input, video);
      if (input.failed) reservation.fail(video);
      if (surface) { release(input.resume); bind(); }
      return;
    }
    if (!same() || document.hidden) return;
    if (!surface && !input?.take) return input?.release || eligible() ? reservation.exchange(input, video) : undefined;
    if (input?.take && !surface && eligible()) {
      const offer = reservation.current() && reservation.prepare(video);
      if (!offer || offer.id !== input.id || offer.route !== site.route() ||
          Number.isFinite(video.duration) && Math.abs(offer.duration - video.duration) > 2) return;
      ({ id, stream, restore } = offer);
      offer.restore = undefined;
      src = video.currentSrc;
      reservation.cancel(false);
      changes = { time: video.currentTime, paused: !offer.play && video.paused, rate: video.playbackRate,
        volume: Math.round(video.volume * 100), muted: video.muted };
      state = { ...changes, duration: offer.duration, ended: false, quality: 0 };
      reservation.pause(video);
      video.addEventListener('play', guard);
      video.addEventListener('playing', guard);
      surface = aperture(player, video);
      bind(clock, quality);
    } else if (surface && input?.id === id && input.state) {
      guard();
      const before = state;
      state = { ...state, ...input.state, ...changes };
      if (state.ended && !before.ended) dispatch('ended');
      else if (state.paused !== before.paused) dispatch(state.paused ? 'pause' : 'play');
      if (state.rate !== before.rate) dispatch('ratechange');
      if (state.volume !== before.volume || state.muted !== before.muted) dispatch('volumechange');
      if (state.time !== before.time || state.duration !== before.duration) dispatch('timeupdate');
    }
    if (!surface || input?.id !== id) return;
    const result = JSON.stringify({ id, changes, bounds: surface.measure(), statistics: site.statistics });
    changes = {};
    return result;
  }
  function metrics() {
    if (surface) return state.statistics ?? { pipeline: 'libmpv' };
    return { reason: reservation.failed(video) ? 'siteNativeFailed' : reservation.current() ? 'sitePreparing' : 'siteNoStream' };
  }
  return { exchange, release, metrics, active: () => !!surface };
}
