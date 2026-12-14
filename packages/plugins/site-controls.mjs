import { tr, pageDirection } from './page-language.mjs';
import { gestures } from './site-gestures.mjs';
import { skin } from './site-controls-style.mjs';

const paths = {
  play: 'M6 4l14 8-14 8z', pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  sound: 'M3 9h4l5-4v14l-5-4H3z M16 9q3 3 0 6 M19 6q6 6 0 12',
  muted: 'M3 9h4l5-4v14l-5-4H3z M16 9l6 6 M22 9l-6 6',
  expand: 'M4 10V4h6 M14 4h6v6 M20 14v6h-6 M10 20H4v-6',
  shrink: 'M10 4v6H4 M14 4v6h6 M20 14h-6v6 M4 14h6v6',
  theater: 'M2 5h20v14H2z M5 16h14',
  original: 'M3 8h17l-4-4 M21 16H4l4 4',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 118 0v3 M12 14v3',
  unlock: 'M5 10h14v11H5z M8 10V7a4 4 0 118 0 M12 14v3',
  captions: 'M2 4h20v16H2z M5 12h4 M13 12h6 M5 16h7 M16 16h3',
  queue: 'M4 5h16 M4 12h10 M4 19h8 M17 10l5 4-5 4z',
  more: 'M5 11v2 M12 11v2 M19 11v2',
};
function element(tag, parent, cls = '', text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', paths[name]);
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', name === 'more' ? '3' : '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('fill', name === 'play' || name === 'pause' ? 'currentColor' : 'none');
  svg.append(path);
  return svg;
}
function label(button, text, glyph, withText = false) {
  if (button.title === text && button.dataset.glyph === glyph) return;
  button.title = text;
  button.setAttribute('aria-label', text);
  button.dataset.glyph = glyph;
  button.replaceChildren(...(glyph ? [icon(glyph)] : []));
  if (withText || !glyph) element('span', button, '', text);
}
function button(parent, text, click, glyph, cls = '', withText = false) {
  const node = element('button', parent, cls);
  node.type = 'button';
  label(node, text, glyph, withText);
  node.addEventListener('click', event => { event.stopPropagation(); click(); });
  return node;
}
function clock(time) {
  const seconds = Math.max(0, Math.floor(time));
  const pad = n => String(n).padStart(2, '0');
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

export function mountControls(player, video, site, theater, original) {
  const life = new AbortController(), { signal } = life;
  const listen = (target, name, listener, options = {}) => target.addEventListener(name, listener, { ...options, signal });
  const root = document.documentElement;
  const layer = element('div', player);
  layer.setAttribute('data-mm-osd', '');
  const shadow = layer.attachShadow({ mode: 'open' });
  element('style', shadow, '', skin);
  const stage = element('div', shadow, 'stage');
  const dimmer = element('div', stage, 'shade');
  const surface = element('div', stage, 'surface');
  const overlay = element('div', stage, 'controls');
  overlay.dir = pageDirection;
  overlay.setAttribute('role', 'group');
  overlay.setAttribute('aria-label', tr('Video controls'));
  const top = element('div', overlay, 'top');
  const bottom = element('div', overlay, 'bottom');
  const hintBox = element('div', stage, 'hint');
  hintBox.setAttribute('role', 'status');
  hintBox.hidden = true;
  const curtain = element('div', stage, 'cover');
  curtain.hidden = true;
  const sheet = element('aside', curtain);
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  const heading = element('div', sheet, 'heading');
  const name = element('span', heading);
  sheet.tabIndex = -1;
  const items = element('div', sheet, 'items');
  let locked = false, idle, message, dismissTimer, seekId, preview, lastSeek, focus, pending, sequence = 0;
  let section = '', restoreStyle;
  const visible = () => !stage.hasAttribute('data-idle');
  const seekable = () => Number.isFinite(video.duration) && video.duration > 0 && !!video.seekable?.length && !site.live?.(player);
  const full = () => document.fullscreenElement ?? document.webkitFullscreenElement;
  const fullPlayer = () => !!full() && (full() === player || full().contains(player));
  const updateLayer = () => {
    root.toggleAttribute('data-mm-control-drawer', !!section);
    root.toggleAttribute('data-mm-locked', locked);
    player.toggleAttribute('data-mm-controls-visible', visible() && !locked);
  };
  function hide() {
    if (section || seekId !== undefined || pending) return;
    if (shadow.activeElement && overlay.contains(shadow.activeElement)) shadow.activeElement.blur();
    stage.setAttribute('data-idle', '');
    overlay.inert = true;
    updateLayer();
  }
  function wake() {
    clearTimeout(idle);
    stage.removeAttribute('data-idle');
    overlay.inert = !!section;
    updateLayer();
    if (!section && (locked || !video.paused)) idle = setTimeout(() => {
      if (shadow.activeElement?.matches(':focus-visible') || seekId !== undefined) return;
      hide();
    }, 3000);
  }
  function hint(value, duration = 0) {
    clearTimeout(message);
    hintBox.textContent = value;
    hintBox.hidden = !value;
    if (duration) message = setTimeout(() => { hintBox.hidden = true; }, duration);
  }
  function close(focusBack = false) {
    if (!section) return;
    sequence++;
    section = '';
    items.replaceChildren();
    curtain.hidden = true;
    wake();
    if (focusBack) (focus?.isConnected ? focus : more).focus({ preventScroll: true });
  }
  function lock(value) {
    locked = value;
    stage.toggleAttribute('data-locked', locked);
    label(lockButton, locked ? tr('Unlock controls') : tr('Lock controls'), locked ? 'unlock' : 'lock');
    syncFullscreen();
    wake();
  }
  function back() {
    if (locked) { lock(false); return true; }
    if (section) { close(true); return true; }
    if (seekId !== undefined) { cancelSeek(); return true; }
    return false;
  }
  function seek(target) {
    if (!seekable()) return;
    const time = Math.max(0, Math.min(target, video.duration));
    const previous = video.currentTime;
    try {
      video.currentTime = time;
      lastSeek = { time, previous, at: performance.now() };
    } catch { hint(tr('This position is unavailable'), 2000); }
  }
  let steps = 0, lastStep = -Infinity;
  function step(delta) {
    if (!seekable()) return;
    const now = performance.now(), start = video.currentTime;
    const continuing = lastSeek && now - lastSeek.at <= 1000 &&
      (Math.abs(lastSeek.previous - start) < 1 || Math.abs(lastSeek.time - start) < .1);
    const target = Math.min(video.duration, Math.max(0, (continuing ? lastSeek.time : start) + delta));
    steps = (continuing && Math.sign(steps) === Math.sign(delta) && now - lastStep <= 1000 ? steps : 0) + delta;
    lastStep = now;
    seek(target);
    hint(tr('{value} s', { value: (steps > 0 ? '+' : '') + steps }) + '  ·  ' + clock(target), 900);
  }
  let action, flash;
  function toggle() {
    wake();
    action = video.paused ? 'play' : 'pause';
    if (video.paused) void video.play().catch(() => {
      action = undefined;
      if (!signal.aborted) hint(tr('Tap Play to continue'), 2400);
    });
    else video.pause();
  }
  function confirmAction(event) {
    if (event.type !== action || video.ended) return;
    flash?.remove();
    flash = element('div', stage, 'playback-flash');
    flash.setAttribute('aria-hidden', 'true');
    flash.append(icon(action));
    flash.onanimationend = event => event.currentTarget.remove();
    action = undefined;
  }
  function syncFullscreen() {
    const active = fullPlayer();
    if (pending && pending.enter === active) {
      clearTimeout(dismissTimer);
      pending = undefined;
    }
    if (locked && !active) label(expand, tr('Exit player controls'), 'close');
    else label(expand, active ? tr('Exit fullscreen') : tr('Fullscreen'), active ? 'shrink' : 'expand');
    expand.disabled = !!pending;
    wake();
  }
  function fullscreen() {
    if (pending || signal.aborted) return;
    if (locked) { lock(false); if (!fullPlayer()) { original(); return; } }
    const attempt = pending = { enter: !fullPlayer() };
    expand.disabled = true;
    const failed = () => {
      if (signal.aborted || pending !== attempt) return;
      pending = undefined;
      expand.disabled = false;
      clearTimeout(dismissTimer);
      if (attempt.enter && !full()) {
        theater.set(true);
        hint(tr('Fullscreen unavailable. Staying in theater mode.'), 2800);
      } else hint(tr('Use the system fullscreen controls'), 2500);
      wake();
    };
    dismissTimer = setTimeout(failed, 1500);
    try {
      const result = attempt.enter ? (player.requestFullscreen ?? player.webkitRequestFullscreen).call(player)
        : (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
      void Promise.resolve(result).catch(failed);
    } catch { failed(); }
  }

  button(top, tr('Original controls'), () => original(), 'original', 'original', true);
  const lockButton = button(top, tr('Lock controls'), () => lock(!locked), 'lock', 'lock');
  const expand = button(top, tr('Fullscreen'), fullscreen, 'expand', 'exit');
  const timeline = element('div', bottom, 'timeline');
  timeline.setAttribute('role', 'slider');
  timeline.setAttribute('aria-label', tr('Playback position'));
  timeline.setAttribute('aria-valuemin', '0');
  timeline.tabIndex = 0;
  const heat = element('div', timeline, 'heatmap');
  heat.setAttribute('aria-hidden', 'true');
  let previousPaths = [];
  // Sites create or replace their graph asynchronously. Only transfer bounded
  // geometry, never markup, links or event handlers from the underlying page.
  function updateHeatmap() {
    if (!site.heatmap || !visible()) return;
    const parts = [];
    let size = 0;
    if (!timeline.hidden) for (const source of player.querySelectorAll(site.heatmap)) {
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
  }
  const track = element('div', timeline, 'track');
  const cached = element('div', track, 'cached');
  const filled = element('div', track, 'filled');
  const tip = element('div', timeline, 'tip');
  tip.hidden = true;
  const row = element('div', bottom, 'row');
  const play = button(row, tr('Play'), toggle, 'play', 'play');
  const mute = button(row, tr('Mute'), () => { video.muted = !video.muted; }, 'sound', 'mute');
  const time = element('span', row, 'clock');
  const speedButton = button(row, tr('Playback speed'), () => open('speed'), undefined, 'speed');
  const wide = button(row, tr('Theater'), () => theater.set(!theater.active()), 'theater', 'theater');
  const captions = button(row, tr(site.commentLabel), () => open('comments'), 'captions');
  const queue = button(row, tr('Episodes and chapters'), () => open('queue'), 'queue');
  const more = button(row, tr('Video options'), () => open('options'), 'more');
  function state() {
    label(play, video.paused ? tr('Play') : tr('Pause'), video.paused ? 'play' : 'pause');
    const silenced = video.muted || !video.volume;
    label(mute, silenced ? tr('Unmute') : tr('Mute'), silenced ? 'muted' : 'sound');
    wide.setAttribute('aria-pressed', String(theater.active()));
    const canSeek = seekable();
    speedButton.hidden = !canSeek;
    const speed = video.playbackRate + '×';
    if (speedButton.textContent !== speed) speedButton.textContent = speed;
    timeline.hidden = !canSeek;
    const position = preview ?? video.currentTime;
    time.textContent = Number.isFinite(video.duration) ? clock(position) : tr('Live');
    if (!timeline.hidden) {
      element('span', time, 'duration', ' / ' + clock(video.duration));
      const fraction = Math.min(position / video.duration, 1);
      filled.style.width = fraction * 100 + '%';
      const ranges = video.buffered;
      let end = 0;
      for (let i = 0; i < ranges.length; i++) if (ranges.start(i) <= position && ranges.end(i) >= position) end = ranges.end(i);
      cached.style.width = Math.min(end / video.duration, 1) * 100 + '%';
      timeline.setAttribute('aria-valuemax', String(Math.floor(video.duration)));
      timeline.setAttribute('aria-valuenow', String(Math.floor(position)));
      timeline.setAttribute('aria-valuetext', clock(position) + ' of ' + clock(video.duration));
    }
  }
  function previewAt(event, drag) {
    if (!seekable()) return;
    const rect = timeline.getBoundingClientRect();
    const x = Math.max(0, Math.min(event.clientX - rect.left, rect.width));
    const ratio = x / rect.width;
    const target = (getComputedStyle(timeline).direction === 'rtl' ? 1 - ratio : ratio) * video.duration;
    tip.hidden = false;
    tip.style.left = Math.max(0, Math.min(rect.width - 102, x - 51)) + 'px';
    tip.textContent = clock(target);
    if (drag) { preview = target; state(); }
  }
  function cancelSeek() {
    preview = seekId = undefined;
    tip.hidden = true;
    state();
    wake();
  }
  listen(window, 'pointerdown', event => { if (seekId !== undefined && event.pointerId !== seekId) cancelSeek(); }, { capture: true });
  listen(timeline, 'pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    timeline.setPointerCapture(event.pointerId);
    seekId = event.pointerId;
    previewAt(event, true);
  });
  listen(timeline, 'pointermove', event => {
    if (event.pointerId === seekId || (seekId === undefined && event.pointerType === 'mouse')) previewAt(event, event.pointerId === seekId);
  });
  listen(timeline, 'pointerleave', () => { if (seekId === undefined) tip.hidden = true; });
  listen(timeline, 'pointerup', event => {
    if (event.pointerId !== seekId) return;
    previewAt(event, true);
    if (preview !== undefined) seek(preview);
    cancelSeek();
  });
  for (const event of ['pointercancel', 'lostpointercapture']) listen(timeline, event, () => { if (seekId !== undefined) cancelSeek(); });
  listen(window, 'blur', () => { if (seekId !== undefined) cancelSeek(); });
  listen(timeline, 'keydown', event => {
    if (event.key === 'Home') seek(0);
    else if (event.key === 'End') seek(video.duration);
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      step((event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 30 : 5) * (getComputedStyle(timeline).direction === 'rtl' ? -1 : 1));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });

  function option(text, choose, checked) {
    const node = button(items, text, choose);
    if (typeof checked === 'boolean') node.setAttribute('aria-pressed', String(checked));
    return node;
  }
  function showOptions(options) {
    for (const entry of options) {
      const row = option(entry.text, () => {
        if (entry.target && !entry.target.isConnected) { hint(tr('The page changed. Try again.'), 1800); return; }
        close(true);
        entry.select();
      }, entry.selected);
      row.disabled = !!entry.disabled;
    }
  }
  function showNative(text) {
    option(text, () => {
      const source = site.native?.(player, section);
      original();
      if (source?.isConnected) source.click();
    });
  }
  function comments() {
    const switcher = site.captions(player);
    if (switcher) option(tr(site.commentLabel), () => {
      switcher.target.click();
      close(true);
    }, switcher.selected);
    const targets = Array.from(player.querySelectorAll(site.commentLayers))
      .filter(node => !node.parentElement?.closest(site.commentLayers));
    if (targets.length) {
      const label = element('label', items, 'opacity');
      element('span', label, '', tr('Opacity'));
      const opacity = element('input', label);
      opacity.type = 'range';
      opacity.min = '0'; opacity.max = '100'; opacity.step = '5';
      opacity.value = String(Math.round(Number(getComputedStyle(targets[0]).opacity) * 100));
      const value = element('span', label, '', opacity.value + '%');
      opacity.addEventListener('input', () => {
        if (!restoreStyle) restoreStyle = new Map();
        for (const node of targets) {
          if (!restoreStyle.has(node)) restoreStyle.set(node, node.style.opacity);
          node.style.opacity = String(Number(opacity.value) / 100);
        }
        value.textContent = opacity.value + '%';
      });
    }
    const tracks = Array.from(video.textTracks ?? []).filter(track => ['captions', 'subtitles'].includes(track.kind));
    if (tracks.length) {
      for (const track of [undefined, ...tracks]) {
        option(track ? track.label || track.language || tr('Subtitles') : tr('Subtitles off'), () => {
          for (const item of tracks) item.mode = item === track ? 'showing' : 'disabled';
          close(true);
        }, track ? track.mode === 'showing' : tracks.every(item => item.mode !== 'showing'));
      }
    }
    if (!switcher && !tracks.length) showNative(tr('Open site controls'));
  }
  async function quality(request) {
    const waiting = element('p', items, '', tr('Reading available quality options…'));
    let levels;
    try { levels = await site.quality(player, () => !signal.aborted && request === sequence); } catch {}
    if (request !== sequence || signal.aborted) return;
    waiting.remove();
    if (levels?.length) showOptions(levels);
    else showNative(tr('Open site quality settings'));
  }
  function open(next) {
    if (!section) focus = shadow.activeElement;
    const request = ++sequence;
    section = next;
    items.replaceChildren();
    curtain.hidden = false;
    name.textContent = ({ options: tr('Video options'), quality: tr('Quality'), queue: tr('Episodes and chapters'),
      comments: tr(site.commentLabel), speed: tr('Playback speed') })[next];
    sheet.setAttribute('aria-label', name.textContent);
    wake();
    heading.hidden = next === 'quality' || next === 'speed';
    sheet.focus({ preventScroll: true });
    if (next === 'options') {
      option(tr('Quality'), () => open('quality'));
      if (seekable()) option(tr('Playback speed'), () => open('speed'));
      option(theater.active() ? tr('Show page') : tr('Theater'), () => { close(true); theater.set(!theater.active()); });
      option(video.muted ? tr('Unmute') : tr('Mute'), () => { video.muted = !video.muted; close(true); });
    } else if (next === 'quality') void quality(request);
    else if (next === 'speed') {
      for (let speed = .5; speed <= 4; speed += .25) option(speed + '×', () => {
        try {
          video.playbackRate = speed;
          if (video.playbackRate !== speed) throw Error();
          close(true);
        } catch { hint(tr('This speed is unavailable'), 1600); }
      }, video.playbackRate === speed);
      const selected = items.querySelector('[aria-pressed=true]');
      if (selected) items.scrollTop = selected.offsetTop - items.offsetTop - (items.clientHeight - selected.offsetHeight) / 2;
    } else if (next === 'comments') comments();
    else {
      const rows = site.episodes(player);
      for (const track of Array.from(video.textTracks ?? [])) if (track.kind === 'chapters') {
        for (const cue of Array.from(track.cues ?? [])) rows.push({ text: clock(cue.startTime) + ' · ' + (cue.text || tr('Chapter')),
          select: () => seek(cue.startTime), selected: video.currentTime >= cue.startTime && video.currentTime < cue.endTime });
      }
      showOptions(rows);
      if (!rows.length) element('p', items, '', tr('No episodes or chapters on this page.'));
    }
  }
  listen(curtain, 'click', event => { if (event.target === curtain) close(true); });
  listen(sheet, 'keydown', event => {
    if (event.target instanceof HTMLInputElement && event.key !== 'Tab') return;
    if (!['Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const list = [...sheet.querySelectorAll('button:not(:disabled),input')];
    const index = list.indexOf(shadow.activeElement);
    const reverse = event.shiftKey || event.key === 'ArrowUp';
    const next = event.key === 'Home' ? 0 : event.key === 'End' || index < 0 && reverse ? list.length - 1 :
      index + (reverse ? -1 : 1);
    event.preventDefault();
    list[(next + list.length) % list.length]?.focus();
  });
  for (const type of ['pointerdown', 'pointerup', 'click', 'dblclick', 'keydown', 'keyup', 'touchstart', 'touchend']) {
    listen(stage, type, event => event.stopPropagation());
  }
  listen(stage, 'pointermove', event => { if (event.pointerType === 'mouse') wake(); });
  listen(stage, 'focusin', wake);
  listen(stage, 'focusout', wake);
  listen(window, 'mm-control-back', back);
  for (const type of ['play', 'pause', 'ended']) listen(video, type, event => { confirmAction(event); state(); wake(); });
  listen(video, 'ratechange', state);
  for (const type of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'volumechange', 'seeked']) listen(video, type, state);
  for (const type of ['fullscreenchange', 'webkitfullscreenchange']) listen(document, type, syncFullscreen);
  gestures(surface, video, {
    toggle, step, seek, wake, hide, hint, clock, fullscreen, back, seekable, visible, locked: () => locked,
    dim: amount => { dimmer.style.opacity = String(amount); }, busy: () => !!section || seekId !== undefined,
  }, signal);
  const position = player.style.position;
  const relative = getComputedStyle(player).position === 'static';
  if (relative) player.style.position = 'relative';
  player.setAttribute('data-mm-player', '');
  root.setAttribute('data-mm-skin', '');
  const observer = new ResizeObserver(() => {
    player.style.setProperty('--mm-controls-height', Math.ceil(bottom.getBoundingClientRect().height + 12) + 'px');
  });
  observer.observe(bottom);
  state();
  syncFullscreen();
  return {
    element: layer, update: state, updateHeatmap,
    remove() {
      sequence++;
      life.abort();
      observer.disconnect();
      clearTimeout(idle);
      clearTimeout(message);
      clearTimeout(dismissTimer);
      if (relative && player.style.position === 'relative') player.style.position = position;
      for (const [node, opacity] of restoreStyle ?? []) node.style.opacity = opacity;
      player.style.removeProperty('--mm-controls-height');
      for (const attr of ['data-mm-player', 'data-mm-controls-visible']) player.removeAttribute(attr);
      for (const attr of ['data-mm-control-drawer', 'data-mm-locked', 'data-mm-skin']) root.removeAttribute(attr);
      layer.remove();
    },
  };
}
