const { awaitItems, choices, displayed, installPlayer, list } = pluginPlayer;
const selected = node => node.classList.contains('bpx-state-active');

// The original manifest is often stale after autoplay or an in-page navigation.
// Use only the active player's own video URL and an audio segment requested
// for the same content id. Never synthesize a CDN URL or replay a page API.
function playingPair(video, id) {
  const player = window.player;
  const manifest = player?.getManifest?.();
  const cid = String(manifest?.cid);
  if (!/^\d+$/.test(cid) || (manifest.bvid !== id && 'av' + manifest.aid !== id)) return;
  const url = player.getMediaInfo?.()?.playUrl;
  if (!url || !url.startsWith('https://')) return;
  const path = '/' + cid + '/' + cid + '-';
  const videoPath = new URL(url).pathname;
  if (!videoPath.includes(path) || !videoPath.endsWith('.m4s')) return;
  let audio, seen;
  for (const resource of performance.getEntriesByType('resource').reverse()) {
    if (!resource.name.includes(path) || !['xmlhttprequest', 'fetch'].includes(resource.initiatorType)) continue;
    const file = new URL(resource.name).pathname;
    if (file === videoPath) seen = resource.name;
    else if (!audio && /-302(?:16|32|80)\.m4s$/.test(file)) audio = resource.name;
    if (seen && audio) return { url: audio, variants: [{ url: seen, label: video.videoHeight + 'p' }] };
  }
}

const currentPart = () => location.pathname + ':' + (new URLSearchParams(location.search).get('p') || '1');
const bootstrap = currentPart();
function stream(video) {
  const info = window.__INITIAL_STATE__?.videoData;
  const data = window.__playinfo__?.data;
  const id = location.pathname.match(/\/video\/(BV[\w]+|av\d+)(?:\/|$)/)?.[1];
  if (!id) return;
  const protectedTrack = t => [t?.is_drm, t?.drm_type, t?.drm, t?.content_protection, t?.ContentProtection]
    .some(field => field && field !== '0');
  if (protectedTrack(data) || protectedTrack(data?.dash) || data?.is_preview || data?.preview) return;
  const index = Number(new URLSearchParams(location.search).get('p') || '1') - 1;
  const part = info?.pages?.[index];
  const duration = data?.timelength / 1000;
  const expected = Number.isFinite(video?.duration) ? video.duration : part?.duration ?? info?.duration;
  if (!info || !data || currentPart() !== bootstrap || (id !== info.bvid && id !== 'av' + info.aid) ||
      !(duration > 0 && Math.abs(expected - duration) < 2)) {
    return Number.isFinite(video?.duration) ? playingPair(video, id) : undefined;
  }
  const address = t => {
    const primary = t.baseUrl || t.base_url;
    const backups = t.backupUrl || t.backup_url || [];
    return [primary, ...backups].find(url => /^https:\/\/[\w.-]+\.bilivideo\.(com|cn|net)\//i.test(url)) ?? primary;
  };
  const valid = t => !protectedTrack(t) && address(t) && t.bandwidth > 0;
  const audio = data.dash?.audio?.filter(t => valid(t) && /^mp4a/i.test(t.codecs))
    .sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (!audio) return;
  const videos = new Map();
  for (const t of data.dash.video || []) {
    if (!valid(t) || ![7, 12, 13].includes(t.codecid) || !t.height || t.id > data.quality) continue;
    const label = data.support_formats?.find(f => f.quality === t.id)?.new_description || t.height + 'p';
    if (!videos.has(t.id) || t.codecid === data.video_codecid) videos.set(t.id, { url: address(t), label });
  }
  const first = videos.get(data.quality);
  if (!first) return;
  videos.delete(data.quality);
  if (part?.cid && !new URL(first.url).pathname.includes('/' + part.cid + '/')) return;
  return { url: address(audio), variants: [first, ...videos.values()], duration };
}

const interaction = '.bpx-player-dialog-wrap, .bpx-player-dialog-mask, .bpx-player-interactive-choice, ' +
  '.bpx-player-interactive-wrap .interact-choice, .bpx-player-ad-wrap, .bpx-player-ad-video, .bpx-player-paybar, ' +
  '.bpx-player-ending-related, .bili-mini-mask, .bili-dialog, [role=dialog], .bili-login-panel, .bpx-player-toast-ad';
const quality = '.bpx-player-ctrl-quality-menu-item, .bilibili-player-video-quality-menu-list, ' +
  '.quality-wrap .quality-item, .quality-btn .quality-list li, .m-player-quality-list li';
const settings = '.bpx-player-ctrl-quality, .bilibili-player-video-btn-quality, .quality-wrap .quality-btn, .m-player-quality';
const danmaku = '.bui-danmaku-switch-input, .bpx-player-dm-switch input, .bpx-player-dm-switch, .bilibili-player-video-danmaku-switch, ' +
  '.danmaku-switch, .bili-danmaku-switch';
const parts = '#multi_page .list-box li a, .video-pod__list .video-pod__item, .video-episode-card, ' +
  '.ep-list-wrapper .ep-item, .episode-list .episode-item, .part-list a, .bpx-player-viewpoint-list .bpx-player-viewpoint-item, ' +
  '.bpx-player-pagelist-item, .video-page-card-small .card-box a[href*="?p="]';

installPlayer({
  stream,
  title: () => document.querySelector('h1.video-title, .video-info-title h1')?.textContent?.trim() ||
    document.title.replace(/(?:_哔哩哔哩(?:_bilibili)?|\s*[-–]\s*bilibili)\s*$/i, '').trim(),
  route() {
    return (/^\/(?:zh-Han[st]\/)?(?:video\/|bangumi\/play\/|festival\/|list\/|medialist\/play\/)/i.test(location.pathname)
      || (location.hostname === 'live.bilibili.com' && /^\/\d+/.test(location.pathname)))
      ? location.pathname + ':' + (new URLSearchParams(location.search).get('p') || '1') : '';
  },
  players: '.bpx-player-video-area, .bpx-player-container, #live-player, .live-player-mounter, .m-video-player, .m-player, #bilibili-player, #bofqi, #playerWrap',
  interaction,
  live: () => location.hostname === 'live.bilibili.com',
  interrupted: player => !!player.closest('.bpx-state-ad') || list(document, interaction).some(node => {
    if (!displayed(node)) return false;
    // The persistent, zero-height wrapper also holds a hidden danmaku tip.
    // A real dialog may be absolutely positioned inside that same wrapper.
    return !node.matches('.bpx-player-dialog-wrap') || node.clientHeight > 0 || [...node.children].some(displayed);
  }),
  commentLabel: 'Danmaku',
  heatmap: '.bpx-player-pbp > svg path, :is(.bpx-player-high-energy, .bilibili-player-video-progress-shadow) :is(svg path, canvas)',
  commentLayers: '.bpx-player-row-dm-wrap, .bpx-player-dm-wrap, .bilibili-player-video-danmaku, .danmaku-screen, .danmaku-container',
  captionLayers: '.bpx-player-subtitle-panel, .bilibili-player-video-subtitle, .subtitle-wrap',
  captions(player) {
    const target = (player.closest('.bpx-player-container') ?? player).querySelector(danmaku);
    if (!target) return;
    const input = target.matches('input') ? target : target.querySelector('input');
    const on = target.getAttribute('aria-checked');
    return { target: input ?? target, selected: input ? input.checked : on != null ? on === 'true' :
      !target.matches('.off, .closed, .bpx-state-disabled, .bpx-state-off') };
  },
  episodes: () => choices(list(document, parts), selected),
  native: (player, section) => player.querySelector(section === 'quality' ? settings : danmaku),
  async quality(player, active) {
    const read = () => choices(list(player, quality), selected);
    const visible = read();
    if (visible.length) return visible;
    const button = player.querySelector(settings);
    if (!button) return [];
    button.dispatchEvent(new MouseEvent('mouseenter'));
    button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    try { return await awaitItems(read, active); }
    finally { button.dispatchEvent(new MouseEvent('mouseleave')); }
  },
});
