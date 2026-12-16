const { awaitItems, choices, displayed, installPlayer, list, text } = pluginPlayer;

const interaction = '.ytp-ad-player-overlay, .ytp-ad-preview-container, .ytp-ad-skip-button-container, ' +
  '.ytp-ad-overlay-container > *, .ytp-error-content-wrap, .ytp-paid-content-overlay button, ' +
  'ytm-player-error-message-renderer, ytm-player-overlay-renderer [role=dialog], ytd-enforcement-message-view-model, ' +
  'ytm-overlay-host .dialog-container, tp-yt-paper-dialog, [role=dialog]:not(.ytp-settings-menu), ' +
  '.ytp-interstitial, .ytp-endscreen-content, .ytp-ce-element.ytp-ce-element-show';
const settings = '.ytp-settings-button, .player-settings-icon, .player-settings-button, button[aria-label="Settings"]';
const subtitles = '.ytp-subtitles-button, .captions-button, button[aria-label*="captions" i]';
const queue = 'ytd-playlist-panel-video-renderer a#wc-endpoint, ytm-playlist-panel-video-renderer a, ' +
  'ytd-macro-markers-list-item-renderer a, ytm-macro-markers-list-item-renderer a, ' +
  'ytd-chapter-renderer a, ytm-chapter-renderer a, .ytp-chapters-container [data-time]';

installPlayer({
  stream(video) {
    const response = window.ytInitialPlayerResponse;
    const id = new URLSearchParams(location.search).get('v');
    const details = response?.videoDetails;
    const duration = Number(details?.lengthSeconds);
    if (!id || id !== details?.videoId || !Number.isFinite(duration) || duration <= 0 ||
        details.isLiveContent || response.playabilityStatus?.status !== 'OK' ||
        Number.isFinite(video?.duration) && Math.abs(video.duration - duration) >= 2) return;
    const data = response.streamingData;
    const direct = track => track.url && !track.drmFamilies && !track.drmTrackType && !track.signatureCipher && !track.cipher;
    const tracks = data?.adaptiveFormats?.filter(direct) || [];
    const audio = tracks.filter(t => /^audio\/mp4/.test(t.mimeType)).sort((a, b) => b.bitrate - a.bitrate)[0];
    const variants = tracks.filter(t => /^video\/mp4/.test(t.mimeType) && t.qualityLabel && t.height)
      .sort((a, b) => Math.abs(a.height - (video?.videoHeight || 1080)) - Math.abs(b.height - (video?.videoHeight || 1080)))
      .map(t => ({ label: t.qualityLabel, url: t.url }));
    if (audio && variants.length) return { duration, url: audio.url, variants: [...new Map(variants.map(t => [t.label, t])).values()] };
    const file = data?.formats?.find(t => direct(t) && t.audioQuality && /^video\/mp4/.test(t.mimeType));
    if (file) return { url: file.url, duration };
  },
  title: () => document.querySelector('ytd-watch-metadata h1, ytm-slim-video-metadata-renderer h1')?.textContent?.trim() ||
    document.title.replace(/\s*[-–]\s*YouTube\s*$/i, '').trim(),
  route() {
    if (!/^\/(?:watch\/?$|shorts\/|live\/|embed\/)/.test(location.pathname)) return '';
    return location.pathname + ':' + (new URLSearchParams(location.search).get('v') || '');
  },
  players: location.hostname === 'm.youtube.com'
    ? '#player-container-id, #shorts-player' : '#movie_player, #shorts-player, .html5-video-player',
  interaction,
  ignore: node => node.closest('ytd-reel-video-renderer:not([is-active]), ytm-shorts-lockup-view-model, .ytp-videowall-still'),
  live: player => player.classList.contains('ytp-live') && !player.classList.contains('ytp-live-dvr-enabled'),
  interrupted(player) {
    return !!player.closest('.ad-showing, .ad-interrupting') || !!player.querySelector('.ad-showing, .ad-interrupting') ||
      list(document, interaction).some(displayed);
  },
  commentLabel: 'Captions',
  heatmap: 'path.ytp-modern-heat-map, path.ytp-heat-map-path',
  heatmapSection(path) {
    const chapter = path.closest('.ytp-heat-map-chapter');
    const bar = chapter?.closest('.ytp-heat-map-container')?.getBoundingClientRect();
    if (!bar) return;
    const box = chapter.getBoundingClientRect();
    if (!bar.width || !box.width) return null;
    return { left: (box.left - bar.left) / bar.width, width: box.width / bar.width };
  },
  commentLayers: '.ytp-caption-window-container, .player-caption-window-container',
  captionLayers: '.ytp-caption-window-container, .player-caption-window-container',
  captions(player) {
    const target = player.querySelector(subtitles);
    if (target) return { target, selected: target.getAttribute('aria-pressed') === 'true' };
  },
  episodes: () => choices(list(document, queue)),
  native: (player, section) => player.querySelector(section === 'quality' ? settings : subtitles),
  async quality(player, active) {
    // Use the site's current list, including any membership restrictions.
    // The site retains control of rendition changes and adaptive streaming.
    const button = player.querySelector(settings);
    if (!button) return [];
    const panel = () => player.querySelector('.ytp-settings-menu');
    const opened = button.getAttribute('aria-expanded') === 'true';
    if (!opened) button.click();
    try {
      const row = () => list(player, '.ytp-settings-menu .ytp-menuitem').filter(item => {
        const name = text(item.querySelector('.ytp-menuitem-label') || item);
        return /^(quality|画质|畫質|清晰度|画質|품질|qualität|qualité|calidad|qualità|qualidade|качество|الجودة)$/iu.test(name) ||
          /\b(?:\d{3,4}p|[48]K)\b/i.test(item.querySelector('.ytp-menuitem-content')?.textContent || '');
      });
      const [quality] = await awaitItems(row, active);
      if (!quality || !active()) return [];
      quality.click();
      const levels = await awaitItems(() => choices(list(player,
        '.ytp-settings-menu [role=menuitemradio], .ytp-quality-menu .ytp-menuitem')), active);
      // The settings menu may be rebuilt when closed. Re-resolve the
      // selected label against the new live menu before applying it.
      return levels.map(level => ({ ...level, target: undefined, select: async () => {
        if (!player.isConnected) return;
        if (button.getAttribute('aria-expanded') !== 'true') button.click();
        const direct = () => list(player, '.ytp-settings-menu [role=menuitemradio], .ytp-quality-menu .ytp-menuitem')
          .filter(item => text(item) === level.text);
        const guard = () => player.isConnected && !player.closest('.ad-showing, .ad-interrupting');
        const [item] = await awaitItems(() => [...direct(), ...row()], guard);
        if (!item || !guard()) return;
        if (text(item) === level.text) item.click();
        else {
          item.click();
          const [current] = await awaitItems(direct, guard);
          current?.click();
        }
      } }));
    } finally {
      if (!opened && (button.getAttribute('aria-expanded') === 'true' || panel()?.getAttribute('aria-hidden') === 'false')) button.click();
    }
  },
});
