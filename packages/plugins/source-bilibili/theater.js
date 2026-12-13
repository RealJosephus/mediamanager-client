// Resize the site's actual player. Moving or cloning its video would detach
// its MediaSource, text tracks and playback history.
(() => {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('data-mm-theater-toggle', '');
  let player, route, active = false;
  const ancestors = new Set();
  function reset() {
    for (const ancestor of ancestors) ancestor.removeAttribute('data-mm-player-parent');
    ancestors.clear();
  }
  function show() {
    if (!player) return;
    reset();
    if (active) {
      for (let parent = player.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
        ancestors.add(parent);
        parent.setAttribute('data-mm-player-parent', '');
      }
    }
    player.toggleAttribute('data-mm-theater', active);
    document.documentElement.toggleAttribute('data-mm-theater-page', active);
    button.textContent = active ? 'Show page' : 'Theater';
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-label', active ? 'Show video page' : 'Expand player');
    window.dispatchEvent(new Event('resize'));
  }
  function toggle() { active = !active; show(); }
  button.addEventListener('click', toggle);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && player && active && !event.defaultPrevented && !document.fullscreenElement) toggle();
  });
  function update() {
    const current = location.pathname;
    const watch = /^\/(video\/|bangumi\/play\/|festival\/|list\/|medialist\/play\/)/.test(current)
      || (location.hostname === 'live.bilibili.com' && /^\/\d+/.test(current));
    const video = watch && document.querySelector('#bilibili-player video, .bpx-player-container video, '
      + '#live-player video, .live-player-mounter video, #bofqi video, .m-video-player video, .m-player video, #playerWrap video');
    const next = video && (video.closest('.bpx-player-container, #live-player, .live-player-mounter, .m-video-player, .m-player')
      || video.closest('#bilibili-player, #bofqi, #playerWrap'));
    if (route === current && player === next && (!player || button.isConnected)) return;
    reset();
    if (player) player.removeAttribute('data-mm-theater');
    if (route !== current) active = false;
    route = current;
    player = next;
    if (player) {
      if (!button.isConnected) document.body.appendChild(button);
      show();
    } else {
      document.documentElement.removeAttribute('data-mm-theater-page');
      button.remove();
    }
  }
  let scheduled = false;
  function schedule() {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(() => { scheduled = false; update(); });
    }
  }
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { subtree: true, childList: true });
  window.addEventListener('popstate', schedule);
  window.addEventListener('pageshow', schedule);
  if (window.navigation) window.navigation.addEventListener('currententrychange', schedule);
  else setInterval(() => { if (!document.hidden && location.pathname !== route) schedule(); }, 500);
  update();
})();
