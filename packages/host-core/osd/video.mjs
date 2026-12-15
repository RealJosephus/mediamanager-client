import { gestures } from './gestures.mjs';
import { skin } from './video-style.mjs';
import { boostCycle, durationDisplay, formatPlaybackTime as clock, maximumPlaybackRate, osdPaths, panelAtBottom,
  playerLayout, rateLabel, rateSteps, sizePlayer, skipFeedback, skipSeconds, skipTarget, transportView } from './controls.mjs';

const paths = {
  ...osdPaths, sound: osdPaths.volume, muted: osdPaths.mute, captions: osdPaths.subtitles, queue: osdPaths['list-tree'],
  more: osdPaths.settings,
  theater: 'M2 5h20v14H2ZM4.5 7.5v9h15v-9Z',
  check: 'M3 12l1.5-1.5 5 5 10-10L21 7 9.5 18.5Z', next: 'M8 5l1.6-1.5L18 12l-8.4 8.5L8 19l7-7Z',
};
function element(tag, parent, cls = '', text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  parent?.append(node);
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
// Create only the fixed elements and attributes specified by transportView.
function dom(tag, props, ...children) {
  const node = ['svg', 'path', 'text'].includes(tag)
    ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key === 'onClick') node.addEventListener('click', value);
    else node.setAttribute(key === 'className' ? 'class' : key === 'viewBox' ? key :
      key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), String(value));
  }
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

export function mountControls(player, video, adapter) {
  const { tr, direction, theater, original } = adapter;
  const life = new AbortController(), { signal } = life;
  const listen = (target, name, listener, options = {}) => target.addEventListener(name, listener, { ...options, signal });
  const root = document.documentElement;
  const layer = element('div', player);
  layer.setAttribute('data-mm-osd', '');
  const shadow = layer.attachShadow({ mode: 'open' });
  element('style', shadow, '', skin);
  const stage = element('div', shadow, 'stage');
  stage.dir = direction;
  const dimmer = element('div', stage, 'shade');
  const surface = element('div', stage, 'surface');
  const overlay = element('div', stage, 'overlay');
  overlay.dir = direction;
  overlay.setAttribute('role', 'group');
  overlay.setAttribute('aria-label', tr('controls'));
  const top = element('div', overlay, 'player-strip native-header');
  const hintBox = element('div', stage, 'transport-feedback');
  hintBox.setAttribute('role', 'status');
  hintBox.hidden = true;
  const boostBox = element('div', stage, 'playback-boost');
  const cancelZone = element('div', stage, 'seek-cancel');
  const cancelLabel = element('span', cancelZone);
  cancelZone.hidden = true;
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
      gauge.setAttribute('aria-label', tr(kind));
      gauge.replaceChildren(railFill, icon(glyph));
    }
    const percent = Math.round(value * 100);
    gauge.setAttribute('aria-valuenow', String(percent));
    railFill.style.setProperty('--level', percent + '%');
  }
  boostBox.setAttribute('role', 'status');
  element('span', boostBox, '', tr('speedBoost'));
  boostBox.hidden = true;
  function boost(visible) {
    boostBox.hidden = !visible;
    if (visible) boostBox.style.setProperty('--boost-cycle', boostCycle(video.playbackRate));
  }
  const curtain = element('div', stage, 'cover');
  curtain.hidden = true;
  const sheet = element('aside', curtain);
  sheet.dir = direction;
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  const heading = element('div', sheet, 'heading');
  button(heading, tr('back'), back, 'back');
  const name = element('span', heading);
  sheet.tabIndex = -1;
  const items = element('div', sheet, 'items');
  let locked = false, idle, message, dismissTimer, seekId, preview, lastSeek, focus, pending, sequence = 0;
  let section = '', parentOption, restoreStyle;
  const visible = () => !stage.hasAttribute('data-idle');
  let tabbing = false;
  const seekable = () => Number.isFinite(video.duration) && video.duration > 0 && !!video.seekable?.length && !adapter.live();
  const full = () => document.fullscreenElement ?? document.webkitFullscreenElement;
  const fullPlayer = () => !!full() && (full() === player || full().contains(player));
  const updateLayer = () => {
    root.toggleAttribute('data-mm-control-drawer', !!section);
    root.toggleAttribute('data-mm-locked', locked);
    player.toggleAttribute('data-mm-controls-visible', visible() && !locked);
  };
  function hide() {
    if (section || seekId !== undefined || pending) return;
    sound.removeAttribute('data-volume-open');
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
    unlock.hidden = !locked;
    const target = locked ? unlock.firstElementChild : lockButton;
    if (tabbing) target.focus({ preventScroll: true });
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
    lastSeek = undefined;
    try { video.currentTime = time; }
    catch { hint(tr('seekFailed'), 2000); return false; }
    return true;
  }
  function step(delta) {
    if (!seekable()) return;
    const next = skipTarget(lastSeek, video.currentTime, video.duration, delta, performance.now());
    if (next.target !== next.base && !seek(next.target)) return;
    lastSeek = next;
    hint(skipFeedback(next.total), 1000);
    wake();
  }
  let action, flash;
  function toggle() {
    wake();
    action = video.paused ? 'play' : 'pause';
    if (video.paused) void video.play().catch(() => {
      action = undefined;
      if (!signal.aborted) hint(tr('playHint'), 2400);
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
    label(expand, active ? tr('exitFullscreen') : tr('fullscreen'), active ? 'shrink' : 'expand');
    updateReturn();
    expand.disabled = !!pending;
    wake();
  }
  function fullscreen() {
    if (pending || signal.aborted) return;
    if (locked) return;
    const attempt = pending = { enter: !fullPlayer() };
    expand.disabled = true;
    const failed = () => {
      if (signal.aborted || pending !== attempt) return;
      pending = undefined;
      expand.disabled = false;
      clearTimeout(dismissTimer);
      if (attempt.enter && !full()) {
        theater.set(true);
        hint(tr('fullscreenFailed'), 2800);
      } else hint(tr('systemFullscreen'), 2500);
      wake();
    };
    dismissTimer = setTimeout(failed, 1500);
    try {
      const result = attempt.enter ? (player.requestFullscreen ?? player.webkitRequestFullscreen).call(player)
        : (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
      void Promise.resolve(result).catch(failed);
    } catch { failed(); }
  }

  const returnButton = button(top, tr('back'), () => {
    if (fullPlayer()) fullscreen();
    else theater.set(false);
  }, 'back', 'panel-button');
  function updateReturn() {
    returnButton.hidden = !fullPlayer() && !theater.active();
  }
  const tools = element('div', top, 'player-tools');
  const lockButton = button(null, tr('lockControls'), () => lock(true), 'lock', 'transport-lock');
  lockButton.hidden = !navigator.maxTouchPoints;
  const unlock = element('div', overlay, 'locked-actions');
  button(unlock, tr('unlockControls'), () => lock(false), 'unlock', '', true);
  unlock.hidden = true;
  const title = element('div', null, 'osd-title');
  const headingText = element('h1', title);
  headingText.dir = 'auto';
  let total;
  const time = element('button', null, 'time');
  time.type = 'button';
  const elapsed = element('bdi', time);
  elapsed.dir = 'ltr';
  function showDuration(action) {
    total = durationDisplay(total, action);
    state();
  }
  listen(time, 'pointerenter', event => { if (event.pointerType === 'mouse') showDuration('enter'); });
  listen(time, 'pointerleave', () => showDuration('leave'));
  listen(time, 'click', () => showDuration('toggle'));
  listen(video, 'emptied', () => { total = lastSeek = undefined; });
  const timeline = element('div', null, 'timeline-scrubber');
  timeline.setAttribute('role', 'slider');
  timeline.setAttribute('aria-label', tr('position'));
  timeline.setAttribute('aria-valuemin', '0');
  timeline.tabIndex = 0;
  const heat = element('div', timeline, 'timeline-heatmap heatmap');
  heat.setAttribute('aria-hidden', 'true');
  function updateHeatmap() {
    if (visible()) adapter.heatmap(heat, !timeline.hidden);
  }
  const band = element('span', timeline, 'timeline-band');
  band.setAttribute('aria-hidden', 'true');
  const track = element('span', band, 'timeline-rail');
  element('span', band, 'timeline-handle');
  const tip = element('div', timeline, 'tip');
  tip.hidden = true;
  const sound = element('div', null, 'mm-vol-group');
  let touchVolume = false;
  const mute = button(sound, tr('mute'), () => {
    if (touchVolume) {
      touchVolume = false;
      const open = sound.hasAttribute('data-volume-open');
      sound.setAttribute('data-volume-open', '');
      if (!open && !video.muted && video.volume) return;
    }
    if (!video.volume) { video.volume = 1; video.muted = false; }
    else video.muted = !video.muted;
  }, 'sound', 'mute');
  listen(mute, 'pointerdown', event => { touchVolume = event.pointerType !== 'mouse'; });
  listen(mute, 'keydown', () => { touchVolume = false; });
  listen(sound, 'pointerenter', event => {
    if (event.pointerType === 'mouse') sound.setAttribute('data-volume-open', '');
  });
  listen(sound, 'pointerleave', event => {
    if (event.pointerType === 'mouse') sound.removeAttribute('data-volume-open');
  });
  listen(stage, 'pointerdown', event => {
    if (!sound.contains(event.target)) sound.removeAttribute('data-volume-open');
  }, { capture: true });
  const column = element('div', sound, 'mm-vol-wrap');
  const percent = element('span', column, 'mm-vol-pct');
  const volume = element('input', column, 'level-volume');
  volume.type = 'range';
  volume.setAttribute('aria-label', tr('volume'));
  volume.setAttribute('aria-orientation', 'vertical');
  listen(volume, 'keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    volume.valueAsNumber += event.key === 'ArrowUp' ? 5 : -5;
    volume.dispatchEvent(new Event('input'));
  });
  listen(volume, 'input', () => {
    video.volume = volume.valueAsNumber / 100;
    video.muted = false;
    state();
  });
  const speedButton = button(null, tr('speed'), () => open('speed'), undefined, 'choice-trigger');
  const wide = button(null, tr('theater'), () => theater.set(!theater.active()), 'theater', 'theater');
  const captions = button(tools, adapter.commentLabel, () => open('comments'), adapter.commentIcon, 'panel-button');
  const queue = button(tools, tr('queue'), () => open('queue'), 'queue', 'panel-button');
  const more = button(tools, tr('options'), () => open('options'), 'more', 'panel-button');
  for (const trigger of [speedButton, captions, queue, more]) trigger.setAttribute('aria-haspopup', 'dialog');
  function pictureInPicture() {
    void video.requestPictureInPicture().catch(() => { pip.hidden = true; });
  }
  const pip = button(null, tr('pictureInPicture'), pictureInPicture, 'pip', 'picture-in-picture');
  const expand = button(null, tr('fullscreen'), fullscreen, 'expand', 'exit');
  const bottom = transportView(dom, {
    title, time, timeline, canSeek: true, skip: step,
    backLabel: tr('backSeconds', { value: skipSeconds }), forwardLabel: tr('forwardSeconds', { value: skipSeconds }),
    playLabel: tr('play'), playIcon: icon('play'), toggle, levels: sound, rate: speedButton,
    lock: lockButton, pip, theater: wide, fullscreen: expand,
  });
  overlay.append(bottom);
  const play = bottom.querySelector('.transport-play');
  const skips = bottom.querySelectorAll('.transport-skip');
  const menus = bottom.querySelector('.transport-menus');
  function layout(width) {
    sizePlayer(stage, top);
    const mode = playerLayout(width);
    for (const [group, node] of [['episodes', queue], ['settings', more]]) {
      const parent = panelAtBottom(mode, group) ? menus : tools;
      if (parent !== node.parentElement) {
        const focused = shadow.activeElement === node;
        parent.insertBefore(node, node === queue && more.parentElement === parent ? more : null);
        if (focused) node.focus({ preventScroll: true });
      }
    }
  }
  function state() {
    updateReturn();
    const text = adapter.title();
    if (headingText.textContent !== text) headingText.textContent = text;
    title.hidden = !text;
    pip.hidden = !document.pictureInPictureEnabled || !video.requestPictureInPicture || video.disablePictureInPicture || !video.videoWidth;
    if (!boostBox.hidden) boost(true);
    label(play, video.paused ? tr('play') : tr('pause'), video.paused ? 'play' : 'pause');
    const silenced = video.muted || !video.volume;
    const level = String(silenced ? 0 : Math.round(video.volume * 100));
    if (level !== percent.textContent) {
      percent.textContent = volume.value = level;
      volume.setAttribute('aria-valuetext', level + '%');
      volume.style.setProperty('--range-pct', level + '%');
    }
    label(mute, silenced ? tr('unmute') : tr('mute'), silenced ? 'muted' : 'sound');
    wide.setAttribute('aria-pressed', String(theater.active()));
    const canSeek = seekable();
    speedButton.hidden = !canSeek;
    for (const node of skips) node.hidden = !canSeek;
    const speed = rateLabel(video.playbackRate);
    if (speedButton.textContent !== speed) speedButton.textContent = speed;
    timeline.hidden = !canSeek;
    const position = preview ?? video.currentTime;
    time.disabled = !canSeek;
    const value = canSeek ? tr('elapsed', { position: clock(position), duration: clock(video.duration) }) : tr('live');
    time.setAttribute('aria-label', value);
    time.setAttribute('aria-pressed', String(total === 'pinned'));
    elapsed.textContent = canSeek ? clock(position) : value;
    if (canSeek) {
      if (total) element('span', elapsed, 'time-duration', ' / ' + clock(video.duration));
      const fraction = Math.min(position / video.duration, 1);
      timeline.style.setProperty('--ratio', fraction);
      timeline.style.setProperty('--percent', fraction * 100 + '%');
      const ranges = video.buffered;
      let end = 0;
      for (let i = 0; i < ranges.length; i++) if (ranges.start(i) <= position && ranges.end(i) >= position) end = ranges.end(i);
      track.style.setProperty('--cached', Math.min(end / video.duration, 1) * 100 + '%');
      timeline.setAttribute('aria-valuemax', String(Math.floor(video.duration)));
      timeline.setAttribute('aria-valuenow', String(Math.floor(position)));
      timeline.setAttribute('aria-valuetext', value);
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
    else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') step(event.key === 'ArrowUp' ? skipSeconds : -skipSeconds);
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
        if (entry.target && !entry.target.isConnected) { hint(tr('pageChanged'), 1800); return; }
        close(true);
        entry.select();
      }, entry.selected);
      row.disabled = !!entry.disabled;
    }
  }
  function showNative(text) {
    option(text, () => {
      const source = adapter.native(section);
      original();
      if (source?.isConnected) source.click();
    });
  }
  function comments() {
    const switcher = adapter.captions();
    if (switcher) option(adapter.commentLabel, () => {
      switcher.target.click();
      close(true);
    }, switcher.selected);
    const targets = adapter.layers();
    if (targets.length) {
      const label = element('label', items, 'opacity');
      element('span', label, '', tr('opacity'));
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
        option(track ? track.label || track.language || tr('subtitles') : tr('subtitlesOff'), () => {
          for (const item of tracks) item.mode = item === track ? 'showing' : 'disabled';
          close(true);
        }, track ? track.mode === 'showing' : tracks.every(item => item.mode !== 'showing'));
      }
    }
    if (!switcher && !tracks.length) showNative(tr('openSiteControls'));
  }
  function revealSelection(keyboard) {
    const selected = items.querySelector('button[aria-pressed=true]:enabled');
    items.scrollTop = selected ? selected.offsetTop - items.offsetTop - (items.clientHeight - selected.offsetHeight) / 2 : 0;
    if (keyboard && shadow.activeElement === sheet) {
      (selected ?? items.querySelector('button:enabled,input'))?.focus({ preventScroll: true });
    }
  }
  async function quality(request, keyboard) {
    const waiting = element('p', items, '', tr('loadingQuality'));
    let levels;
    try { levels = await adapter.quality(() => !signal.aborted && request === sequence); } catch {}
    if (request !== sequence || signal.aborted) return;
    waiting.remove();
    if (levels?.length) showOptions(levels);
    else showNative(tr('siteQuality'));
    revealSelection(keyboard);
  }
  function placeMenu() {
    if (!section) return;
    const trigger = !parentOption && ({ speed: speedButton, comments: captions, queue })[section];
    const target = trigger?.offsetWidth ? trigger : more;
    const anchor = target.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    const x = anchor.left - bounds.left + (anchor.width - sheet.offsetWidth) / 2;
    sheet.style.setProperty('--menu-x', Math.max(14, Math.min(x, bounds.width - sheet.offsetWidth - 14)) + 'px');
    const above = bottom.contains(target);
    sheet.style.setProperty('--menu-bottom', above ? bounds.bottom - anchor.top + 8 + 'px' : 'auto');
    sheet.style.setProperty('--menu-top', above ? 'auto' : anchor.bottom - bounds.top + 8 + 'px');
  }
  function open(next) {
    const keyboard = shadow.activeElement?.matches(':focus-visible');
    if (!section) focus = shadow.activeElement;
    parentOption = section === 'options' ? next : undefined;
    const request = ++sequence;
    section = next;
    items.replaceChildren();
    curtain.hidden = false;
    name.textContent = ({ options: tr('options'), quality: tr('quality'), queue: tr('queue'),
      comments: adapter.commentLabel, speed: tr('speed') })[next];
    sheet.setAttribute('aria-label', name.textContent);
    wake();
    sheet.toggleAttribute('data-submenu', !!parentOption);
    sheet.dataset.menu = next;
    placeMenu();
    sheet.focus({ preventScroll: true });
    if (next === 'options') {
      submenu(tr('quality'), 'quality');
      if (seekable() && !speedButton.offsetWidth) submenu(tr('speed'), 'speed');
      if (!queue.offsetWidth) submenu(tr('queue'), 'queue');
      if (!pip.hidden && !pip.offsetWidth) option(tr('pictureInPicture'), () => { close(true); pictureInPicture(); });
      if (!wide.offsetWidth) option(theater.active() ? tr('showPage') : tr('theater'), () => { close(true); theater.set(!theater.active()); });
      if (!sound.offsetWidth) option(video.muted ? tr('unmute') : tr('mute'), () => { video.muted = !video.muted; close(true); });
      option(tr('originalControls'), original);
    } else if (next === 'quality') void quality(request, keyboard);
    else if (next === 'speed') {
      for (const speed of rateSteps(maximumPlaybackRate).reverse()) option(rateLabel(speed), () => {
        try {
          video.playbackRate = speed;
          if (video.playbackRate !== speed) throw Error();
          close(true);
        } catch { hint(tr('speedUnavailable'), 1600); }
      }, video.playbackRate === speed);
    } else if (next === 'comments') comments();
    else {
      const rows = adapter.episodes();
      for (const track of Array.from(video.textTracks ?? [])) if (track.kind === 'chapters') {
        for (const cue of Array.from(track.cues ?? [])) rows.push({ text: clock(cue.startTime) + ' · ' + (cue.text || tr('chapter')),
          select: () => seek(cue.startTime), selected: video.currentTime >= cue.startTime && video.currentTime < cue.endTime });
      }
      showOptions(rows);
      if (!rows.length) element('p', items, '', tr('emptyQueue'));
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
    tr, toggle, step, seek, wake, hide, hint, boost, level, fullscreen, fullPlayer, back, seekable, visible, locked: () => locked,
    clearStep: () => { lastSeek = undefined; },
    swipe(value) {
      if (!value && cancelZone.hidden) return;
      cancelZone.hidden = !value;
      if (value) {
        cancelZone.style.height = value.zone + 'px';
        cancelZone.toggleAttribute('data-active', value.cancel);
        cancelLabel.textContent = tr(value.cancel ? 'releaseToCancel' : 'swipeUpToCancel');
      }
      preview = value && !value.cancel ? value.seconds : undefined;
      state();
    },
    dim: amount => { dimmer.style.opacity = String(amount); }, busy: () => !!section || seekId !== undefined,
  }, signal);
  const position = player.style.position;
  const relative = getComputedStyle(player).position === 'static';
  if (relative) player.style.position = 'relative';
  player.setAttribute('data-mm-player', '');
  root.setAttribute('data-mm-skin', '');
  const observer = new ResizeObserver(entries => {
    layout(entries.find(entry => entry.target === bottom)?.contentRect.width ?? bottom.clientWidth - 8);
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
