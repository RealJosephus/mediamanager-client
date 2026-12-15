const { awaitItems, choices, displayed, installPlayer, list } = pluginPlayer;
const selected = node => node.classList.contains('bpx-state-active');

const interaction = '.bpx-player-dialog-wrap, .bpx-player-dialog-mask, .bpx-player-interactive-choice, ' +
  '.bpx-player-interactive-wrap .interact-choice, .bpx-player-ad-wrap, .bpx-player-ad-video, .bpx-player-paybar, ' +
  '.bpx-player-ending-related, .bili-mini-mask, .bili-dialog, [role=dialog], .bili-login-panel, .bpx-player-toast-ad';
const quality = '.bpx-player-ctrl-quality-menu-item, .bilibili-player-video-quality-menu-list, ' +
  '.quality-wrap .quality-item, .quality-btn .quality-list li, .m-player-quality-list li';
const settings = '.bpx-player-ctrl-quality, .bilibili-player-video-btn-quality, .quality-wrap .quality-btn, .m-player-quality';
const danmaku = '.bpx-player-dm-switch input, .bpx-player-dm-switch, .bilibili-player-video-danmaku-switch, ' +
  '.danmaku-switch, .bili-danmaku-switch';
const parts = '#multi_page .list-box li a, .video-pod__list .video-pod__item, .video-episode-card, ' +
  '.ep-list-wrapper .ep-item, .episode-list .episode-item, .part-list a, .bpx-player-viewpoint-list .bpx-player-viewpoint-item, ' +
  '.bpx-player-pagelist-item, .video-page-card-small .card-box a[href*="?p="]';

installPlayer({
  title: () => document.querySelector('h1.video-title, .video-info-title h1')?.textContent?.trim() ||
    document.title.replace(/(?:_哔哩哔哩(?:_bilibili)?|\s*[-–]\s*bilibili)\s*$/i, '').trim(),
  route() {
    return (/^\/(?:zh-Han[st]\/)?(?:video\/|bangumi\/play\/|festival\/|list\/|medialist\/play\/)/i.test(location.pathname)
      || (location.hostname === 'live.bilibili.com' && /^\/\d+/.test(location.pathname)))
      ? location.pathname + ':' + (new URLSearchParams(location.search).get('p') || '1') : '';
  },
  players: '.bpx-player-container, #live-player, .live-player-mounter, .m-video-player, .m-player, #bilibili-player, #bofqi, #playerWrap',
  interaction,
  live: () => location.hostname === 'live.bilibili.com',
  interrupted: player => player.classList.contains('bpx-state-ad') || list(document, interaction).some(node => {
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
    const target = player.querySelector(danmaku);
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
