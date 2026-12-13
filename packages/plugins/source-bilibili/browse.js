// Keep the site's routing, account checks and card events. Only convert app
// links with an unambiguous web destination. No unrecognized parameters are dropped.
(() => {
  const root = document.documentElement;
  const previous = new Map();
  let viewport, inserted = false, watching, queued = false;
  function toWeb(input) {
    let url;
    try { url = new URL(input); } catch { return; }
    if (url.protocol !== 'bilibili:' || url.username || url.password || url.port) return;
    const path = url.host + url.pathname.replace(/\/$/, '');
    let destination;
    let match;
    if ((match = /^video\/(av\d+|\d+|BV[a-zA-Z0-9]{10})$/.exec(path))) {
      destination = 'https://www.bilibili.com/video/' + (/^\d/.test(match[1]) ? 'av' : '') + match[1] + '/';
    } else if ((match = /^bangumi\/(season|episode)\/(\d+)$/.exec(path))) {
      destination = 'https://www.bilibili.com/bangumi/play/' + (match[1] === 'season' ? 'ss' : 'ep') + match[2];
    } else if ((match = /^live\/(\d+)$/.exec(path))) destination = 'https://live.bilibili.com/' + match[1];
    if (!destination) return;
    if ([...url.searchParams.keys()].some(key => !['p', 't', 'start_progress', 'cid'].includes(key))) return;
    if (url.searchParams.has('start_progress')) return;
    return destination + url.search + url.hash;
  }
  function page() {
    return location.hostname === 'search.bilibili.com' || location.hostname === 't.bilibili.com' ||
      /^\/(?:history(?:\/.*)?|search(?:\/.*)?|v\/popular(?:\/.*)?)?$/.test(location.pathname);
  }
  function rewrite(node) {
    const target = toWeb(node.getAttribute('href'));
    if (!target) return;
    previous.set(node, { old: node.getAttribute('href'), next: target });
    node.href = target;
  }
  function history() {
    if (!/^\/history/.test(location.pathname)) return;
    let last;
    const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
    for (const row of document.querySelectorAll('.history-record, .history-item, .history-card, [data-view-at]')) {
      const seconds = Number(row.getAttribute('data-view-at'));
      const time = row.querySelector('time[datetime]')?.dateTime;
      const date = seconds > 0 ? new Date(seconds * 1000) : time ? new Date(time) : undefined;
      if (!date || !Number.isFinite(date.getTime())) continue;
      const current = day.format(date);
      if (last !== current) row.setAttribute('data-mm-day', current);
      else row.removeAttribute('data-mm-day');
      last = current;
    }
  }
  function update() {
    queued = false;
    const browse = page();
    if (browse !== watching) {
      watching = browse;
      document.documentElement.toggleAttribute('data-mm-browse', browse);
      if (!browse) {
        if (viewport && inserted) viewport.remove();
        if (viewport && !inserted) {
          const content = viewport.getAttribute('data-mm-before');
          if (content == null) viewport.removeAttribute('content');
          else viewport.content = content;
          viewport.removeAttribute('data-mm-before');
        }
        viewport = undefined;
        for (const [node, { old, next }] of previous) if (node.href === next) node.setAttribute('href', old);
        previous.clear();
        return;
      }
    }
    if (!browse || !document.head) return;
    if (!viewport?.isConnected) {
      viewport = document.head.querySelector('meta[name=viewport]');
      inserted = !viewport;
      if (!viewport) {
        viewport = document.createElement('meta');
        viewport.name = 'viewport';
        document.head.append(viewport);
      } else if (viewport.hasAttribute('content')) viewport.setAttribute('data-mm-before', viewport.content);
      viewport.content = 'width=device-width, initial-scale=1, viewport-fit=cover';
    }
    for (const node of previous.keys()) if (!node.isConnected) previous.delete(node);
    for (const node of document.querySelectorAll('a[href^="bilibili:"]')) rewrite(node);
    history();
  }
  function schedule() {
    if (!queued) { queued = true; requestAnimationFrame(update); }
  }
  new MutationObserver(schedule).observe(document, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'datetime', 'data-view-at'] });
  addEventListener('pageshow', schedule);
  addEventListener('popstate', schedule);
  if (window.navigation) window.navigation.addEventListener('currententrychange', schedule);
  else setInterval(() => { if (!document.hidden && watching !== page()) schedule(); }, 500);
  if (root) update();
  else schedule();
})();
