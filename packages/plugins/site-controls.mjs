import { tr, pageDirection } from './page-language.mjs';
import { gestures } from './site-gestures.mjs';
import { skin } from './site-controls-style.mjs';
import { boostCycle, osdPaths, rateLabel, skipSeconds } from '../plugin-sdk/osd/controls.mjs';

const paths = {
  ...osdPaths, sound: osdPaths.volume, muted: osdPaths.mute, captions: osdPaths.subtitles, queue: osdPaths['list-tree'],
  more: osdPaths.settings, original: 'M4 3h16q2 0 2 2v14q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM4 8v11h16V8ZM10 10l6 3.5-6 3.5Z',
  theater: 'M2 5h20v14H2ZM4.5 7.5v9h15v-9Z',
  check: 'M3 12l1.5-1.5 5 5 10-10L21 7 9.5 18.5Z', next: 'M8 5l1.6-1.5L18 12l-8.4 8.5L8 19l7-7Z',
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
  path.setAttribute('fill-rule', 'evenodd');
  path.setAttribute('fill', 'currentColor');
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
  const boostBox = element('div', stage, 'playback-boost');
  const gauge = element('div', stage, 'gesture-level');
  const railFill = element('span', gauge);
  gauge.setAttribute('role', 'meter');
  function level(kind, value) {
    gauge.toggleAttribute('data-active', !!kind);
    if (!kind) return;
    hint('');
    const glyph = kind === 'brightness' ? 'sun' : value ? 'volume' : 'mute';
    if (gauge.dataset.glyph !== glyph) {
      gauge.dataset.glyph = glyph;
      gauge.dataset.kind = kind;
      gauge.setAttribute('aria-label', tr(kind === 'brightness' ? 'Brightness' : 'Volume'));
      gauge.replaceChildren(railFill, icon(glyph));
    }
    const percent = Math.round(value * 100);
    gauge.setAttribute('aria-valuenow', String(percent));
    railFill.style.setProperty('--level', percent + '%');
  }
  boostBox.setAttribute('role', 'status');
  element('span', boostBox, '', tr('Speed boost'));
  boostBox.hidden = true;
  function boost(visible) {
    boostBox.hidden = !visible;
    if (visible) boostBox.style.setProperty('--boost-cycle', boostCycle(video.playbackRate));
  }
  const curtain = element('div', stage, 'cover');
  curtain.hidden = true;
  const sheet = element('aside', curtain);
  sheet.dir = pageDirection;
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  const heading = element('div', sheet, 'heading');
  button(heading, tr('Back'), back, 'back');
  const name = element('span', heading);
  sheet.tabIndex = -1;
  const items = element('div', sheet, 'items');
  let locked = false, idle, message, dismissTimer, seekId, preview, lastSeek, focus, pending, sequence = 0;
  let section = '', parentOption, restoreStyle;
  const visible = () => !stage.hasAttribute('data-idle');
  let tabbing = false;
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
      if (tabbing && shadow.activeElement || seekId !== undefined || volume.matches(':active')) return;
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
    parentOption = undefined;
    items.replaceChildren();
    curtain.hidden = true;
    wake();
    if (focusBack) (focus?.isConnected && focus.offsetWidth ? focus : more).focus({ preventScroll: true });
  }
  function lock(value) {
    locked = value;
    stage.toggleAttribute('data-locked', locked);
    label(lockButton, locked ? tr('Unlock controls') : tr('Lock controls'), locked ? 'unlock' : 'lock', locked);
    syncFullscreen();
    wake();
  }
  function back() {
    if (locked) { lock(false); return true; }
    if (parentOption) {
      const restore = parentOption;
      open('options');
      const row = items.querySelector('[data-opens="' + restore + '"]');
      row?.focus({ preventScroll: true });
      if (row && row.offsetTop + row.offsetHeight > items.offsetTop + items.clientHeight) {
        items.scrollTop = row.offsetTop - items.offsetTop;
      }
      return true;
    }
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
    label(expand, active ? tr('Exit fullscreen') : tr('Fullscreen'), active ? 'shrink' : 'expand');
    updateReturn();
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

  const returnButton = button(top, tr('Original controls'), () => {
    if (fullPlayer()) fullscreen();
    else if (theater.active()) theater.set(false);
    else original();
  }, 'original', 'original', true);
  function updateReturn() {
    const expanded = fullPlayer() || theater.active();
    label(returnButton, expanded ? tr('Back') : tr('Original controls'), expanded ? 'back' : 'original', !expanded);
  }
  const lockButton = button(top, tr('Lock controls'), () => lock(!locked), 'lock', 'lock');
  const rail = element('div', bottom, 'timeline-line');
  const time = element('span', rail, 'clock');
  const timeline = element('div', rail, 'timeline');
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
  const sound = element('div', row, 'volume-group');
  const mute = button(sound, tr('Mute'), () => { video.muted = !video.muted; }, 'sound', 'mute');
  const column = element('div', sound, 'volume-column');
  const percent = element('span', column);
  const volume = element('input', column);
  volume.type = 'range';
  volume.setAttribute('aria-label', tr('Volume'));
  volume.setAttribute('aria-orientation', 'vertical');
  listen(volume, 'input', () => {
    video.volume = volume.valueAsNumber / 100;
    video.muted = false;
    state();
  });
  const speedButton = button(row, tr('Playback speed'), () => open('speed'), undefined, 'speed');
  const wide = button(row, tr('Theater'), () => theater.set(!theater.active()), 'theater', 'theater');
  const captions = button(row, tr(site.commentLabel), () => open('comments'), site.commentLabel === 'Danmaku' ? 'comments' : 'captions');
  const queue = button(row, tr('Episodes and chapters'), () => open('queue'), 'queue');
  const more = button(row, tr('Video options'), () => open('options'), 'more');
  function pictureInPicture() {
    void video.requestPictureInPicture().catch(() => { pip.hidden = true; });
  }
  const pip = button(row, tr('Picture in picture'), pictureInPicture, 'pip');
  const expand = button(row, tr('Fullscreen'), fullscreen, 'expand', 'exit');
  function state() {
    updateReturn();
    pip.hidden = !document.pictureInPictureEnabled || !video.requestPictureInPicture || video.disablePictureInPicture || !video.videoWidth;
    if (!boostBox.hidden) boost(true);
    label(play, video.paused ? tr('Play') : tr('Pause'), video.paused ? 'play' : 'pause');
    const silenced = video.muted || !video.volume;
    const level = String(silenced ? 0 : Math.round(video.volume * 100));
    if (level !== percent.textContent) {
      percent.textContent = volume.value = level;
      volume.setAttribute('aria-valuetext', level + '%');
    }
    label(mute, silenced ? tr('Unmute') : tr('Mute'), silenced ? 'muted' : 'sound');
    wide.setAttribute('aria-pressed', String(theater.active()));
    const canSeek = seekable();
    speedButton.hidden = !canSeek;
    const speed = rateLabel(video.playbackRate);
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
      step((event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 30 : skipSeconds) * (getComputedStyle(timeline).direction === 'rtl' ? -1 : 1));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });

  function option(text, choose, checked) {
    const node = button(items, text, choose);
    if (typeof checked === 'boolean') node.setAttribute('aria-pressed', String(checked));
    if (checked) node.append(icon('check'));
    return node;
  }
  function submenu(text, next) {
    const node = option(text, () => open(next));
    node.dataset.opens = next;
    node.setAttribute('aria-haspopup', 'dialog');
    node.append(icon('next'));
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
  function revealSelection(keyboard) {
    const selected = items.querySelector('button[aria-pressed=true]:enabled');
    items.scrollTop = selected ? selected.offsetTop - items.offsetTop - (items.clientHeight - selected.offsetHeight) / 2 : 0;
    if (keyboard && shadow.activeElement === sheet) {
      (selected ?? items.querySelector('button:enabled,input'))?.focus({ preventScroll: true });
    }
  }
  async function quality(request, keyboard) {
    const waiting = element('p', items, '', tr('Reading available quality options…'));
    let levels;
    try { levels = await site.quality(player, () => !signal.aborted && request === sequence); } catch {}
    if (request !== sequence || signal.aborted) return;
    waiting.remove();
    if (levels?.length) showOptions(levels);
    else showNative(tr('Open site quality settings'));
    revealSelection(keyboard);
  }
  function placeMenu() {
    if (!section) return;
    const trigger = !parentOption && ({ speed: speedButton, comments: captions, queue })[section];
    const anchor = (trigger?.offsetWidth ? trigger : more).getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    const x = anchor.left - bounds.left + (anchor.width - sheet.offsetWidth) / 2;
    sheet.style.setProperty('--menu-x', Math.max(14, Math.min(x, bounds.width - sheet.offsetWidth - 14)) + 'px');
    sheet.style.setProperty('--menu-bottom', bounds.bottom - anchor.top + 8 + 'px');
  }
  function open(next) {
    const keyboard = shadow.activeElement?.matches(':focus-visible');
    if (!section) focus = shadow.activeElement;
    parentOption = section === 'options' ? next : undefined;
    const request = ++sequence;
    section = next;
    items.replaceChildren();
    curtain.hidden = false;
    name.textContent = ({ options: tr('Video options'), quality: tr('Quality'), queue: tr('Episodes and chapters'),
      comments: tr(site.commentLabel), speed: tr('Playback speed') })[next];
    sheet.setAttribute('aria-label', name.textContent);
    wake();
    sheet.toggleAttribute('data-submenu', !!parentOption);
    sheet.dataset.menu = next;
    placeMenu();
    sheet.focus({ preventScroll: true });
    if (next === 'options') {
      submenu(tr('Quality'), 'quality');
      if (seekable() && !speedButton.offsetWidth) submenu(tr('Playback speed'), 'speed');
      if (!queue.offsetWidth) submenu(tr('Episodes and chapters'), 'queue');
      if (!pip.hidden && !pip.offsetWidth) option(tr('Picture in picture'), () => { close(true); pictureInPicture(); });
      if (!wide.offsetWidth) option(theater.active() ? tr('Show page') : tr('Theater'), () => { close(true); theater.set(!theater.active()); });
      if (!sound.offsetWidth) option(video.muted ? tr('Unmute') : tr('Mute'), () => { video.muted = !video.muted; close(true); });
    } else if (next === 'quality') void quality(request, keyboard);
    else if (next === 'speed') {
      for (let speed = 4; speed >= .5; speed -= .5) option(rateLabel(speed), () => {
        try {
          video.playbackRate = speed;
          if (video.playbackRate !== speed) throw Error();
          close(true);
        } catch { hint(tr('This speed is unavailable'), 1600); }
      }, video.playbackRate === speed);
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
    revealSelection(keyboard);
  }
  listen(curtain, 'click', event => { if (event.target === curtain) close(true); });
  listen(sheet, 'keydown', event => {
    if (event.target instanceof HTMLInputElement && event.key !== 'Tab') return;
    if (!['Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const scope = event.key === 'Tab' ? sheet : items;
    const list = [...scope.querySelectorAll('button:not(:disabled),input')].filter(node => node.offsetWidth);
    if (!list.length) return;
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
  listen(stage, 'keydown', event => { tabbing = event.key === 'Tab'; wake(); }, { capture: true });
  listen(stage, 'pointerdown', () => { tabbing = false; });
  listen(stage, 'pointermove', event => { if (event.pointerType === 'mouse') { tabbing = false; wake(); } });
  listen(volume, 'input', wake);
  listen(volume, 'pointerup', wake);
  listen(volume, 'pointercancel', wake);
  listen(stage, 'focusin', wake);
  listen(stage, 'focusout', () => { if (tabbing) wake(); });
  listen(window, 'mm-control-back', back);
  for (const type of ['play', 'pause', 'ended']) listen(video, type, event => { confirmAction(event); state(); wake(); });
  listen(video, 'ratechange', state);
  for (const type of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'volumechange', 'seeked']) listen(video, type, state);
  for (const type of ['fullscreenchange', 'webkitfullscreenchange']) listen(document, type, syncFullscreen);
  gestures(surface, video, {
    toggle, step, seek, wake, hide, hint, boost, level, clock, fullscreen, fullPlayer, back, seekable, visible, locked: () => locked,
    dim: amount => { dimmer.style.opacity = String(amount); }, busy: () => !!section || seekId !== undefined,
  }, signal);
  const position = player.style.position;
  const relative = getComputedStyle(player).position === 'static';
  if (relative) player.style.position = 'relative';
  player.setAttribute('data-mm-player', '');
  root.setAttribute('data-mm-skin', '');
  const observer = new ResizeObserver(() => {
    placeMenu();
    player.style.setProperty('--mm-controls-height', Math.ceil(bottom.getBoundingClientRect().height + 12) + 'px');
  });
  observer.observe(bottom);
  observer.observe(stage);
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
