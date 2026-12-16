import { skin } from './video-style.mjs';
import { formatPlaybackTime as clock, osdPaths, panelAtBottom, playerLayout, sizePlayer } from './controls.mjs';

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
// Bind the page element and its contextual actions to the shared player.
export function mountControls(player, video, adapter, mountTransport) {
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
  const surface = element('div', stage, 'surface');
  const overlay = element('div', stage, 'overlay');
  overlay.dir = direction;
  overlay.setAttribute('role', 'group');
  overlay.setAttribute('aria-label', tr('controls'));
  const top = element('div', null, 'player-strip native-header');
  const messageBox = element('div', stage, 'transport-feedback');
  messageBox.setAttribute('role', 'status');
  messageBox.hidden = true;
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
  let unlock, idle, message, dismissTimer, focus, pending, sequence = 0;
  let section = '', parentOption, restoreStyle;
  let dismissRate, rateFromOptions = false;
  const visible = () => !stage.hasAttribute('data-idle');
  let tabbing = false;
  const seekable = () => Number.isFinite(video.duration) && video.duration > 0 && !!video.seekable?.length && !adapter.live();
  const full = () => document.fullscreenElement ?? document.webkitFullscreenElement;
  const fullPlayer = () => !!full() && (full() === player || full().contains(player));
  const updateLayer = () => {
    root.toggleAttribute('data-mm-control-drawer', !!section || !!dismissRate);
    root.toggleAttribute('data-mm-locked', !!unlock);
    player.toggleAttribute('data-mm-controls-visible', visible() && !unlock);
  };
  const dragging = () => !!overlay.querySelector('[data-dragging=true], .level-volume:active');
  function hide() {
    if (section || dismissRate || dragging() || pending) return;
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
    if (!section && (unlock || !video.paused)) idle = setTimeout(() => {
      if (tabbing && shadow.activeElement || dragging()) return;
      hide();
    }, 3000);
  }
  function hint(value, duration = 0) {
    clearTimeout(message);
    messageBox.textContent = value;
    messageBox.hidden = !value;
    if (duration) message = setTimeout(() => { messageBox.hidden = true; }, duration);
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
  function lock(release) {
    if (unlock === release) return;
    unlock = release;
    if (tabbing) overlay.querySelector(unlock ? '.locked-actions button' : '.transport-lock')?.focus({ preventScroll: true });
    wake();
  }
  function back() {
    if (dismissRate) { dismissRate(); return true; }
    if (unlock) { unlock(); return true; }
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
    // Key events focused inside the shadow controls never bubble out to
    // the page's theater listener. Respect the same back stack here.
    if (theater.active() && !fullPlayer()) { theater.set(false); return true; }
    return false;
  }
  function seek(target) {
    if (!seekable()) return;
    const time = Math.max(0, Math.min(target, video.duration));
    try { video.currentTime = time; }
    catch { hint(tr('seekFailed'), 2000); return false; }
    return true;
  }
  function toggle() {
    wake();
    if (video.paused || video.ended) void video.play().catch(() => {
      if (!signal.aborted) hint(tr('playHint'), 2400);
    });
    else video.pause();
  }
  function syncFullscreen() {
    const active = fullPlayer();
    if (pending && pending.enter === active) {
      clearTimeout(dismissTimer);
      pending = undefined;
    }
    state();
    wake();
  }
  function fullscreen() {
    if (pending || signal.aborted) return;
    if (unlock) return;
    const attempt = pending = { enter: !fullPlayer() };
    state();
    const failed = () => {
      if (signal.aborted || pending !== attempt) return;
      pending = undefined;
      state();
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
  const captions = button(tools, adapter.commentLabel, () => open('comments'), adapter.commentIcon, 'panel-button');
  const queue = button(tools, tr('queue'), () => open('queue'), 'queue', 'panel-button');
  const more = button(tools, tr('options'), () => open('options'), 'more', 'panel-button');
  for (const trigger of [captions, queue, more]) trigger.setAttribute('aria-haspopup', 'dialog');
  function pictureInPicture() {
    void video.requestPictureInPicture().catch(() => { if (!signal.aborted) hint(tr('playHint'), 2000); });
  }
  function rateMenu(dismiss, changed) {
    dismissRate = dismiss;
    if (!dismiss && rateFromOptions) {
      rateFromOptions = false;
      if (!changed) {
        open('options');
        items.querySelector('[data-opens="speed"]')?.focus({ preventScroll: true });
      } else more.focus({ preventScroll: true });
    }
    wake();
  }
  const info = element('div', null, 'playback-info');
  const transport = mountTransport(overlay, video, {
    tr, title: adapter.title, info, stage, metrics: adapter.metrics, statistics: adapter.statistics,
    embedded: { surface, busy: () => !!section || !!dismissRate || dragging(), back, lock, rateMenu },
    toggle, seek, wake, hide, fullscreen, fullPlayer, seekable, pictureInPicture, theater,
    pending: () => !!pending, stop: () => { if (!video.paused) video.pause(); },
  });
  overlay.prepend(top);
  const bottom = overlay.querySelector('.controls');
  const menus = bottom.querySelector('.transport-menus');
  function updateHeatmap() {
    const heat = bottom.querySelector('.timeline-heatmap');
    if (heat && visible()) adapter.heatmap(heat, seekable());
  }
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
    transport.render();
  }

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
    const trigger = !parentOption && ({ comments: captions, queue })[section];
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
    if (next === 'speed') {
      rateFromOptions = true;
      close(true);
      bottom.querySelector('.choice-trigger')?.click();
      return;
    }
    const keyboard = shadow.activeElement?.matches(':focus-visible');
    if (!section) focus = shadow.activeElement;
    parentOption = section === 'options' ? next : undefined;
    const request = ++sequence;
    section = next;
    items.replaceChildren();
    curtain.hidden = false;
    name.textContent = ({ options: tr('options'), quality: tr('quality'), queue: tr('queue'),
      comments: adapter.commentLabel })[next];
    sheet.setAttribute('aria-label', name.textContent);
    wake();
    sheet.toggleAttribute('data-submenu', !!parentOption);
    sheet.dataset.menu = next;
    placeMenu();
    sheet.focus({ preventScroll: true });
    if (next === 'options') {
      submenu(tr('quality'), 'quality');
      items.append(info);
      if (seekable() && !bottom.querySelector('.choice-trigger')?.offsetWidth) submenu(tr('speed'), 'speed');
      if (!queue.offsetWidth) submenu(tr('queue'), 'queue');
      const pip = bottom.querySelector('.picture-in-picture');
      if (pip && !pip.offsetWidth) option(tr('pictureInPicture'), () => { close(true); pictureInPicture(); });
      if (!bottom.querySelector('.theater')?.offsetWidth) option(theater.active() ? tr('showPage') : tr('theater'), () => { close(true); theater.set(!theater.active()); });
      if (!bottom.querySelector('.mm-vol-group')?.offsetWidth) option(video.muted ? tr('unmute') : tr('mute'), () => { void transport.mute(); close(true); });
      option(tr('originalControls'), original);
    } else if (next === 'quality') void quality(request, keyboard);
    else if (next === 'comments') comments();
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
  for (const type of ['input', 'pointerup', 'pointercancel']) listen(overlay, type, wake);
  listen(stage, 'focusin', wake);
  listen(stage, 'focusout', () => { if (tabbing) wake(); });
  listen(window, 'mm-control-back', back);
  for (const type of ['play', 'pause', 'ended']) listen(video, type, () => { state(); wake(); });
  listen(video, 'ratechange', state);
  for (const type of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'volumechange', 'seeked']) listen(video, type, state);
  for (const type of ['fullscreenchange', 'webkitfullscreenchange']) listen(document, type, syncFullscreen);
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
      transport.remove();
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
