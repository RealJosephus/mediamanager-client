import { localeTables } from '../../plugin-sdk/src/locale.ts';
import enUS from '../../i18n/src/en-US/player.json' with { type: 'json' };
import enGB from '../../i18n/src/en-GB/player.json' with { type: 'json' };
import zhCN from '../../i18n/src/zh-CN/player.json' with { type: 'json' };
import zhTW from '../../i18n/src/zh-TW/player.json' with { type: 'json' };
import zhHK from '../../i18n/src/zh-HK/player.json' with { type: 'json' };
import jaJP from '../../i18n/src/ja-JP/player.json' with { type: 'json' };
import koKR from '../../i18n/src/ko-KR/player.json' with { type: 'json' };
import deDE from '../../i18n/src/de-DE/player.json' with { type: 'json' };
import frFR from '../../i18n/src/fr-FR/player.json' with { type: 'json' };
import esES from '../../i18n/src/es-ES/player.json' with { type: 'json' };
import arEG from '../../i18n/src/ar-EG/player.json' with { type: 'json' };
import heIL from '../../i18n/src/he-IL/player.json' with { type: 'json' };

const resources = {
  'en-US': enUS,
  'en-GB': enGB,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  'zh-HK': zhHK,
  'ja-JP': jaJP,
  'ko-KR': koKR,
  'de-DE': deDE,
  'fr-FR': frFR,
  'es-ES': esES,
  'ar-EG': arEG,
  'he-IL': heIL,
};

// Pass only the current locale and the labels used by the isolated renderer.
const keys = {
  'common:play': 'sitePlay',
  'common:pause': 'sitePause',
  'common:replay': 'replayVideo',
  'player:volume': 'siteVolume',
  'player:statistics': 'statistics',
  'player:playbackSettings': 'playbackSettings',
  'player:brightness': 'siteBrightness',
  'player:seek': 'sitePosition',
  'player:siteBack': 'siteBack',
  'player:enterImmersive': 'siteFullscreen',
  'player:exitImmersive': 'siteExitFullscreen',
  backSeconds: 'backSeconds',
  forwardSeconds: 'forwardSeconds',
  elapsed: 'seekPosition',
  speedBoost: 'speedBoost',
  pictureInPicture: 'pictureInPicture',
  controls: 'siteControls',
  unlockControls: 'unlockControls',
  lockControls: 'lockControls',
  seekFailed: 'siteSeekFailed',
  playHint: 'sitePlayHint',
  exitControls: 'siteExitControls',
  exitFullscreen: 'siteExitFullscreen',
  fullscreen: 'siteFullscreen',
  fullscreenFailed: 'siteFullscreenFailed',
  systemFullscreen: 'siteSystemFullscreen',
  originalControls: 'siteOriginalControls',
  position: 'sitePosition',
  play: 'sitePlay',
  mute: 'mute',
  theater: 'siteTheater',
  queue: 'siteQueue',
  options: 'siteOptions',
  statistics: 'statistics',
  closePanel: 'closePanel',
  source: 'source',
  stateUnavailable: 'stateUnavailable',
  pipeline: 'pipeline',
  fallbackReason: 'fallbackReason',
  webVideo: 'webVideo',
  siteNoStream: 'siteNoStream',
  siteNativeFailed: 'siteNativeFailed',
  sitePreparing: 'sitePreparing',
  videoCodec: 'videoCodec',
  hardwareDecoder: 'hardwareDecoder',
  codec: 'codec',
  dimensions: 'dimensions',
  renderedFrames: 'renderedFrames',
  droppedFrames: 'droppedFrames',
  pause: 'sitePause',
  unmute: 'unmute',
  live: 'siteLive',
  pageChanged: 'sitePageChanged',
  opacity: 'siteOpacity',
  subtitles: 'subtitles',
  subtitlesOff: 'siteSubtitlesOff',
  openSiteControls: 'siteOpenSiteControls',
  loadingQuality: 'siteLoadingQuality',
  siteQuality: 'siteSiteQuality',
  quality: 'siteQuality',
  speed: 'playbackSpeed',
  showPage: 'siteShowPage',
  speedUnavailable: 'siteSpeedUnavailable',
  chapter: 'siteChapter',
  emptyQueue: 'siteEmptyQueue',
  playerControls: 'sitePlayerControls',
  usePlayerControls: 'siteUsePlayerControls',
  showVideoPage: 'siteShowVideoPage',
  expandPlayer: 'siteExpandPlayer',
  brightness: 'siteBrightness',
  volume: 'siteVolume',
  systemVolume: 'siteSystemVolume',
  danmaku: 'siteDanmaku',
  captions: 'siteCaptions',
  releaseToCancel: 'releaseToCancel',
  swipeUpToCancel: 'swipeUpToCancel',
  back: 'siteBack',
};

export function playerMessages(locale) {
  const [selected] = localeTables(resources, locale);
  const messages = Object.fromEntries(Object.entries(keys).map(([key, id]) => [key, selected[id] ?? enUS[id]]));
  for (const id of ['seekPosition', 'seekChapterPosition', 'seekTimeKeys', 'seekChapterKeys', 'levelFailed', 'nextChapter',
    'playbackSpeed', 'speedBoost', 'mute', 'unmute', 'backSeconds', 'forwardSeconds', 'lockControls', 'unlockControls',
    'pictureInPicture', 'releaseToCancel', 'swipeUpToCancel']) messages['player:' + id] = selected[id] ?? enUS[id];
  return messages;
}
