import { message as localText } from '@mediamanager/i18n';
import { mapSourceTracks } from '@mediamanager/host-core/decoder-tracks';
import { manifestSubtitle, resolveManifestSubtitle, type ManifestSubtitle } from '@mediamanager/app-state/subtitle-layout';
import { PlayerPanels } from './player-panels';
import { confirmedPlaybackClock, playbackProgress } from './playback-progress';
import { rewindSubtitles, useRewindTrack, type RewindSubtitles } from '@mediamanager/app-state/rewind-subtitles';
import { applySoundCommand, type PlaybackLevels } from '@mediamanager/app-state/playback-levels';
import { canSeekMedia, canTogglePlayback } from '@mediamanager/app-state/player-controls';
import { skipSteps } from '@mediamanager/host-core/player-osd';
import type { ReceivedVideo } from './library-receiver';
import { hostSafeArea, useWindowAppearance } from './window-appearance';
import { EpisodeScreen, useVideoDirection, useVideoFullscreen } from './video-fullscreen';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { PlaybackRecovery, serverFallbackUrl, type LocalRecovery } from '@mediamanager/app-state/playback-recovery';
import { watchStreamLease } from '@mediamanager/app-state/stream-lease';
import { acceptsVideoChoices, audioTrackLabels, diagnosticId, editionFor, episodeHeading, initialVideoTracks, playbackFailure, playbackLogo, retryTranscode, subtitleTrackLabels, type TrackLabel } from '@mediamanager/app-state/video';
import { SkipSegment } from './skip-segment';
import { useSegmentSkip } from '@mediamanager/app-state/timeline';
import { useForegroundPlayback, type QueueMusic } from '@mediamanager/app-state/music-playback';
import type { GroupPlayback } from '@mediamanager/app-state/sync-play';
import type { QualityOption } from '@mediamanager/plugin-sdk';
import { qualityLabel, resumeRendition, retainVideoQuality, selectedRendition } from '@mediamanager/app-state/renditions';
import { attachGroupPlayer, groupTransport } from './library-sync-player';
import { useMessages } from '@mediamanager/i18n/react';
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { browserDecoderAvailable, probeBrowserPlaybackTypes } from './playback-probe';
import { playNetworkMovie, type FilePlayback, type NetworkMovie } from './file-player';
import { preparePlaybackAudio } from './browser-levels';
import type { NativePlaybackStatus } from './native-library-playback';
import { HeadsetOptions } from './headset-options';
import type { SavedHeadsetLayout } from './headset-layout';
import type { SourceDirectVideoProfile, SourceSpatialVideo, SourceVideoLimits } from '@mediamanager/plugin-sdk';
import type { openLibrarySource, LibraryMovie, LibraryStream } from './library-source';
import { StatisticsPanel, type PlaybackStatistics } from './playback-statistics';
import { DevicePanel, DevicePlayback } from './device-playback';
import { LibraryHeading } from './library-heading';
import { PlaybackErrorCard, playbackErrorText, type PlaybackProblem } from './playback-error';
import { AudioTracks, SubtitleTracks, usePictureInPictureAvailable } from './playback-tracks';
import { PlaybackQuality } from './playback-quality';
import { useDanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { VideoShaderControls } from './video-shader-controls';
import { Icon, PlaybackPending, PlaybackOutput, useIdleControls, type TransportState } from './transport';

export type LibraryPlayer = Omit<FilePlayback, 'statistics' | 'state'> & {
  statistics(): PlaybackStatistics | Promise<PlaybackStatistics>;
  state(): TransportState;
  nativeDisplay?: NativePlaybackStatus;
  renewHeadsetStream?(next: LibraryStream, previous: number): Promise<boolean>;
  nativePreview?: import('@mediamanager/app-state/timeline').NativePreviewSource;
  sampleMusicClock?(): Promise<void>;
  queueMusic?: QueueMusic;
  headset?: { title: string; packing?: SourceSpatialVideo['packing']; enter(options: Record<string, unknown>): Promise<boolean>; save(layout: SavedHeadsetLayout | null): Promise<boolean> };
  onClock?(sample: () => void): void;
};
export interface LibraryPlaybackBackend {
  open(surface: HTMLDivElement, frame: HTMLElement, movie: NetworkMovie, signal: AbortSignal,
    onError: (message: string) => void, onTrackError?: (message: string) => void): Promise<LibraryPlayer>;
  supportedTypes(): readonly string[];
  decoderAvailable(): boolean;
  supportsMatroskaWindows?: boolean;
  directVideoProfiles?: readonly SourceDirectVideoProfile[];
  videoLimits?(): Promise<SourceVideoLimits | undefined>;
  nativeSurface?: boolean;
  presentInline?(bounds: { x: number; y: number; width: number; height: number } | null): void;
  openOffline?(item: import('./offline-media').OpenedDownload, signal: AbortSignal, onError: (message: string) => void): Promise<LibraryPlayer>;
}
const browserPlayback: LibraryPlaybackBackend = {
  supportsMatroskaWindows: true,
  open: playNetworkMovie, supportedTypes: probeBrowserPlaybackTypes, decoderAvailable: browserDecoderAvailable,
};
interface Attempt {
  recovery: PlaybackRecovery;
  reported?: boolean;
  quality?: QualityOption;
  lastClock?: TransportState;
  rewind?: RewindSubtitles;
  controller: AbortController;
  stream?: LibraryStream;
  videoLimits?: SourceVideoLimits;
  opening?: Promise<LibraryPlayer>;
  player?: LibraryPlayer;
  sample?: () => void;
  progress?: ReturnType<typeof playbackProgress>;
  stoppedSessionId?: string;
  retiring?: Promise<void>;
  resume?: NonNullable<StartOptions['restore']> & { clock: TransportState };
  restoreFileOnFailure?: Attempt['resume'];
}
interface StartOptions {
  previous?: LibraryStream;
  localRecovery?: LocalRecovery;
  position?: number; paused?: boolean; quality?: QualityOption; audioStreamIndex?: number;
  restore?: { mediaSourceId?: string; tracks: LocalTracks; levels?: PlaybackLevels; rendition?: QualityOption };
}
interface FailedAttempt {
  position: number;
  audioStreamIndex?: number;
  transcode?: QualityOption;
  mediaSourceId?: string;
  selectedQualityId?: string;
  playMethod?: LibraryStream['playMethod'];
}
const idle = { time: 0, duration: 0, paused: true, ended: false };

function playbackClock(active: Attempt, player: LibraryPlayer, fallback: number) {
  const reading = player.state();
  return confirmedPlaybackClock(player, reading) ? reading
    : active.lastClock ?? active.resume?.clock ?? { ...reading, time: fallback, ended: false };
}

// Only the two edges of the inline player are scroll targets. Keep small wheel steps free elsewhere.
function alignInlinePlayer(frame: HTMLElement, present?: LibraryPlaybackBackend['presentInline']) {
  const scroll = frame.closest<HTMLElement>('.detail-scroll');
  const article = frame.closest<HTMLElement>('.library-detail');
  const toolbar = article?.querySelector<HTMLElement>('.library-detail-actions');
  if (!scroll || !article || !toolbar) return;
  let start = 0, end = 0, origin = 0, glidePos = 0, first = true;
  let transportStart = 0, transportEnd = 0;
  let timer: number | undefined;
  let anim = 0;
  let expectedTop: number | null = null;
  let holding = false;
  let previous = '';
  const placeVideo = () => {
    // Keep the sticky shortcut available when the transport has scrolled out of reach.
    const here = scroll.scrollTop;
    toolbar.toggleAttribute('data-transport-visible', here >= transportStart && here < transportEnd);
    if (!present) return;
    const box = frame.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const viewport = window.visualViewport;
    const scale = devicePixelRatio * (viewport?.scale ?? 1);
    // Keep the entire picture's aspect ratio when scrolled partially out of view.
    // The sheet clips it. Resizing the decoder at the scroll edge would stretch it.
    const bounds = {
      x: Math.round((box.left - (viewport?.offsetLeft ?? 0)) * scale),
      y: Math.round((box.top - (viewport?.offsetTop ?? 0)) * scale),
      width: Math.round(box.width * scale), height: Math.round(box.height * scale),
    };
    const key = JSON.stringify(bounds);
    if (previous !== key) { previous = key; present(bounds); }
  };

  const setProgrammaticTop = (value: number) => {
    expectedTop = value;
    glidePos = value;
    scroll.scrollTop = value;
  };

  const cancelGlide = () => {
    if (!anim) return;
    cancelAnimationFrame(anim);
    anim = 0;
    expectedTop = null;
    origin = glidePos;
  };

  const snapImmediate = (target: number) => {
    cancelGlide();
    if (Math.abs(scroll.scrollTop - target) > 0.5) {
      setProgrammaticTop(target);
    }
    origin = target;
  };

  const glide = (target: number) => {
    cancelGlide();
    const from = scroll.scrollTop;
    const diff = target - from;
    if (Math.abs(diff) <= 1) {
      snapImmediate(target);
      return;
    }
    if (document.documentElement.hasAttribute('data-reduced-motion') || Math.abs(diff) <= 3) {
      snapImmediate(target);
      return;
    }
    const t0 = performance.now();
    const duration = Math.min(200, Math.max(120, Math.abs(diff) * 1.1));
    glidePos = from;
    const step = (now: number) => {
      if (Math.abs(scroll.scrollTop - glidePos) > 1) {
        anim = 0;
        expectedTop = null;
        origin = glidePos;
        clearTimeout(timer);
        if (!holding) timer = window.setTimeout(settle, 150);
        return;
      }
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - (1 - p) * (1 - p) * (1 - p);
      if (p < 1) {
        setProgrammaticTop(Math.round(from + diff * eased));
        anim = requestAnimationFrame(step);
      } else {
        setProgrammaticTop(target);
        origin = target;
        anim = 0;
      }
    };
    anim = requestAnimationFrame(step);
  };

  const measure = () => {
    const box = frame.getBoundingClientRect();
    if (!box.height) return;
    const here = scroll.scrollTop;
    const atStart = first || Math.abs(here - start) < 2;
    const atEnd = !first && Math.abs(here - end) < 2;
    const top = here + box.top - scroll.getBoundingClientRect().top;
    start = Math.max(0, Math.round(top - parseFloat(getComputedStyle(scroll).scrollPaddingBlockStart)));
    end = Math.ceil(top + box.height - toolbar.offsetHeight);
    transportStart = Math.floor(top + box.height - scroll.clientHeight);
    transportEnd = end - (parseFloat(getComputedStyle(toolbar).getPropertyValue('--tap-target')) || 44);
    // Short descriptions still need enough room for the video to clear the sticky toolbar.
    article.style.minHeight = 'calc(var(--detail-height) + ' + end + 'px)';
    if (atStart || atEnd) snapImmediate(atStart ? start : end);
    else if (first) origin = here;
    first = false;
    placeVideo();
  };

  const pickTarget = (here: number): number | undefined => {
    const span = Math.max(1, end - start);
    const delta = here - origin;
    if (Math.abs(delta) <= 1) return undefined;
    const approach = Math.min(160, Math.floor(span * 0.36));
    const overshoot = Math.min(130, Math.floor(span * 0.32));
    const microLeave = Math.min(34, Math.floor(span * 0.14));

    // Below the bottom anchor (Synopsis / Cast / Technical info): free-scroll downward,
    // only catch a slight downward overshoot past `end` or an upward return close to `end`.
    if (here > end) {
      if (origin >= end - 6 && delta > 0) return undefined;
      if (delta > 0 && origin < end - 6 && here - end <= overshoot) return end;
      if (delta < 0 && here - end <= Math.min(112, approach)) return end;
      return undefined;
    }

    // Above the top anchor (Title / Metadata peek area):
    if (here < start) {
      if (delta > 0 && start - here <= Math.max(approach, Math.round(start * 0.65))) return start;
      if (delta < 0) {
        // Coming up from inside/below the player: catch slight upward overshoot onto `start`.
        if (origin > start + 24 && here > 12 && start - here <= Math.max(overshoot, Math.min(130, Math.round(start * 0.65)))) {
          return start;
        }
        // Nudging slightly upward while already at `start`:
        if (origin <= start + 24 && start - here < microLeave) return start;
        if (here > 1 && here < 24) return 0;
      }
      return undefined;
    }

    // Inside the player span `[start, end]`:
    const distStart = here - start;
    const distEnd = end - here;
    if (delta > 0) {
      if (origin <= start + 8 && distStart < microLeave) return start;
      if (distEnd <= approach) return end;
      return undefined;
    }
    if (origin >= end - 8 && distEnd < microLeave) return end;
    if (distStart <= approach) return start;
    return undefined;
  };

  const settle = () => {
    clearTimeout(timer);
    if (anim || holding) return;
    const here = scroll.scrollTop;
    const target = pickTarget(here);
    if (target !== undefined && Math.abs(here - target) > 1) glide(target);
    else origin = here;
  };

  const delayed = () => {
    placeVideo();
    if (expectedTop !== null && Math.abs(scroll.scrollTop - expectedTop) <= 1) {
      if (!anim) expectedTop = null;
      return;
    }
    expectedTop = null;
    if (anim) cancelGlide();
    clearTimeout(timer);
    if (!holding) timer = window.setTimeout(settle, 150);
  };

  const onUserInterrupt = () => {
    clearTimeout(timer);
    if (anim) cancelGlide();
  };

  const onTouchStart = () => {
    holding = true;
    onUserInterrupt();
  };
  const onTouchEnd = () => {
    if (!holding) return;
    holding = false;
    delayed();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.target === scroll) {
      holding = true;
      onUserInterrupt();
    } else if (anim) {
      cancelGlide();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
      onUserInterrupt();
    }
  };

  const observer = new ResizeObserver(measure);
  observer.observe(frame);
  observer.observe(scroll);
  observer.observe(toolbar);
  const title = article.querySelector('.detail-title');
  if (title) observer.observe(title);
  window.visualViewport?.addEventListener('resize', placeVideo);
  window.visualViewport?.addEventListener('scroll', placeVideo);
  frame.addEventListener('sheet-position', placeVideo);
  window.addEventListener('resize', placeVideo);
  measure();
  scroll.addEventListener('wheel', onUserInterrupt, { passive: true });
  scroll.addEventListener('touchstart', onTouchStart, { passive: true });
  scroll.addEventListener('touchend', onTouchEnd, { passive: true });
  scroll.addEventListener('touchcancel', onTouchEnd, { passive: true });
  scroll.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointerup', onTouchEnd);
  window.addEventListener('pointercancel', onTouchEnd);
  scroll.addEventListener('keydown', onKeyDown);
  scroll.addEventListener('scroll', delayed, { passive: true });
  if ('onscrollend' in window) scroll.addEventListener('scrollend', settle);
  return () => {
    observer.disconnect();
    toolbar.removeAttribute('data-transport-visible');
    window.visualViewport?.removeEventListener('resize', placeVideo);
    window.visualViewport?.removeEventListener('scroll', placeVideo);
    frame.removeEventListener('sheet-position', placeVideo);
    window.removeEventListener('resize', placeVideo);
    present?.(null);
    clearTimeout(timer);
    cancelGlide();
    scroll.removeEventListener('wheel', onUserInterrupt);
    scroll.removeEventListener('touchstart', onTouchStart);
    scroll.removeEventListener('touchend', onTouchEnd);
    scroll.removeEventListener('touchcancel', onTouchEnd);
    scroll.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointerup', onTouchEnd);
    window.removeEventListener('pointercancel', onTouchEnd);
    scroll.removeEventListener('keydown', onKeyDown);
    scroll.removeEventListener('scroll', delayed);
    scroll.removeEventListener('scrollend', settle);
    article.style.removeProperty('min-height');
  };
}

function audioIds(audio: NonNullable<LibraryPlayer['audio']>, stream: LibraryStream) {
  const indices = stream.externalAudio?.length ? stream.audioTracks.map(track => track.index) : stream.audioIndices;
  return mapSourceTracks(audio.tracks, stream.decoderTracks ? undefined : indices,
    track => stream.isHls ? undefined : track.index);
}

function captionIds(menu: NonNullable<LibraryPlayer['captions']>, stream: LibraryStream) {
  const sidecars = new Set(stream.externalSubtitles.map(entry => entry.index));
  const embedded = stream.subtitleIndices.filter(index => !sidecars.has(index));
  const byIndex = mapSourceTracks(menu.tracks.filter(track => !track.external && !track.captionService), stream.decoderTracks ? undefined : embedded,
    track => stream.playMethod === 'DirectPlay' && !stream.isHls ? track.index : undefined);
  for (const track of menu.tracks) {
    if (track.external && track.index !== undefined && sidecars.has(track.index)) byIndex.set(track.index, track.id);
  }
  return byIndex;
}

function captionMenu(player: LibraryPlayer, stream: LibraryStream) {
  const menu = player.captions;
  if (!menu) return;
  const byIndex = captionIds(menu, stream);
  const id = menu.selected();
  return { menu, byIndex, selected: id === -1 ? -1 : [...byIndex].find(([, candidate]) => candidate === id)?.[0] };
}

function trackSelection(player: LibraryPlayer, stream: LibraryStream, rewind?: RewindSubtitles) {
  const subtitle = captionMenu(player, stream)?.selected ?? (player.captions ? undefined : -1);
  const audio = player.audio;
  const selected = audio?.selected();
  return {
    audio: stream.playMethod !== 'DirectPlay' || stream.separateVideo || player.switchAudioRequiresNewSession
      ? stream.audioIndex
      : stream.decoderTracks && selected === -1 ? -1
      : audio ? [...audioIds(audio, stream)].find(([, id]) => id === selected)?.[0]
      : stream.audioIndices.length === 1 ? stream.audioIndices[0] : undefined,
    subtitle: rewind ? rewind.persistent(subtitle) : subtitle,
  };
}

type SamiChannel = NonNullable<LibraryPlayer['captions']>['tracks'][number]['sami'];
type LocalTracks = ReturnType<typeof trackSelection> & {
  samiPrimary?: SamiChannel; samiSecondary?: SamiChannel;
  manifestPrimary?: ManifestSubtitle; manifestSecondary?: ManifestSubtitle;
  secondary?: number; primaryDelay?: number; secondaryDelay?: number;
  layout?: import('@mediamanager/app-state/subtitle-layout').SubtitleLayout;
};

// Only the player uses these extra fields. Providers and session reports
// continue to describe only the primary subtitle track.
function localTracks(player: LibraryPlayer, stream: LibraryStream, rewind?: RewindSubtitles): LocalTracks {
  const menu = captionMenu(player, stream), secondaryId = menu?.menu.secondary?.selected();
  const secondary = secondaryId === -1 ? -1 : menu && [...menu.byIndex].find(([, id]) => id === secondaryId)?.[0];
  const selection = trackSelection(player, stream, rewind);
  const channel = (id?: number) => menu?.menu.tracks.find(track => track.id === id)?.sami;
  const rendition = (id?: number) => menu && manifestSubtitle(stream, menu.menu.tracks, id);
  return { ...selection, secondary, layout: menu?.menu.layout?.(),
    samiPrimary: selection.subtitle === undefined ? channel(menu?.menu.selected()) : undefined,
    samiSecondary: secondary === undefined ? channel(secondaryId) : undefined,
    manifestPrimary: selection.subtitle === undefined ? rendition(menu?.menu.selected()) : undefined,
    manifestSecondary: secondary === undefined ? rendition(secondaryId) : undefined,
    primaryDelay: menu?.menu.delayMs?.(0), secondaryDelay: menu?.menu.delayMs?.(1) };
}

async function restoreTracks(player: LibraryPlayer, stream: LibraryStream, tracks: LocalTracks,
  delays: { audio: number; subtitle: number }, signal: AbortSignal) {
  const audio = player.audio;
  if (!signal.aborted && stream.playMethod === 'DirectPlay' && !stream.separateVideo && !player.switchAudioRequiresNewSession
    && audio && tracks.audio !== undefined) {
    const id = tracks.audio === -1 ? -1 : audioIds(audio, stream).get(tracks.audio);
    if (id !== undefined && audio.selected() !== id) await audio.select(id);
  }
  let unavailable = false;
  async function restoreCaption(index: number | undefined, sami: SamiChannel, manifest: ManifestSubtitle | undefined, second = false) {
    const captions = captionMenu(player, stream);
    if (signal.aborted) return;
    const slot = second ? captions?.menu.secondary : captions?.menu;
    if (!captions || !slot) { unavailable ||= !!manifest; return; }
    let id = index === undefined ? undefined : index === -1 ? -1 : captions.byIndex.get(index);
    if (manifest) {
      id = resolveManifestSubtitle(stream, captions.menu.tracks, manifest);
      if (id === undefined || second && captions.menu.selected() === id) {
        unavailable = true;
        id = -1;
      }
    }
    if (sami) {
      if (!stream.externalSubtitles.some(file => file.index === sami.index && file.format === 'sami'))
        throw Error(localText('player:subtitleUnavailable'));
      // Selecting the granted file discovers its channels. Read the fresh
      // menu after attachment because native IDs belong to one load only.
      const channel = () => player.captions?.tracks.find(track => track.sami?.index === sami.index && track.sami.channel === sami.channel);
      const owner = captions.byIndex.get(sami.index);
      if (!channel() && owner !== undefined && (!second || captions.menu.selected() !== owner)) await slot.select(owner);
      if (signal.aborted) return;
      id = channel()?.id;
      if (id === undefined) {
        if (slot.selected() === owner) await slot.select(-1);
        throw Error(localText('player:subtitleUnavailable'));
      }
    }
    if (id !== undefined && id !== slot.selected() && (!second || id === -1 || captions.menu.selected() !== id))
      await slot.select(id);
  }
  await restoreCaption(tracks.subtitle, tracks.samiPrimary, tracks.manifestPrimary);
  if (!signal.aborted && delays.audio) await player.audio?.delay?.(delays.audio);
  const primaryDelay = tracks.primaryDelay ?? delays.subtitle;
  if (!signal.aborted && (primaryDelay || tracks.primaryDelay !== undefined)) await player.captions?.delay(primaryDelay);
  if (!signal.aborted && (tracks.secondary !== undefined || tracks.samiSecondary || tracks.manifestSecondary)) {
    await restoreCaption(tracks.secondary, tracks.samiSecondary, tracks.manifestSecondary, true);
    if (!signal.aborted && tracks.secondaryDelay !== undefined) await player.captions?.secondary?.delay(tracks.secondaryDelay);
    if (!signal.aborted && tracks.layout) await player.captions?.setLayout?.(tracks.layout);
  }
  if (unavailable && !signal.aborted) throw Error(localText('player:subtitleUnavailable'));
}

export function LibraryMoviePlayer({ movie, autoplay, fromGuide, source, release, disabled, onStopped, playback = browserPlayback, group,
  groupControls, selection, versionRecovery, onNext, nextLabel, renderEpisodes, receiverServer, receiverVideo, seriesLogo, onSyncPlay }: {
  movie: LibraryMovie | (Omit<LibraryMovie, 'type'> & { type: 'recording'; inProgress: boolean }) | { type: 'channel'; id: string; title: string; slotId: string };
  source: ReturnType<typeof openLibrarySource>;
  release: RefObject<((continueEpisode?: boolean) => Promise<boolean>) | null>;
  disabled: boolean;
  autoplay?: boolean;
  fromGuide?: boolean;
  onStopped(completed: boolean): void;
  onNext?(): void;
  nextLabel?: string;
  renderEpisodes?(close: (resumeCurrent: boolean) => void): ReactNode;
  onSyncPlay?(): void;
  receiverServer?: string;
  receiverVideo?: ReceivedVideo;
  seriesLogo?: string;
  selection?: import('@mediamanager/app-state/video').Preselection;
  playback?: LibraryPlaybackBackend;
  group?: GroupPlayback;
  groupControls?: { setPanel(active: boolean): void; name: string; notice: ReactNode; body: ReactNode };
  versionRecovery?: ReactNode;
}) {
  const t = useMessages(), surface = useRef<HTMLDivElement>(null);
  const attempt = useRef<Attempt | null>(null);
  const resolvedEdition = useRef<{ slot?: string; item: string; id: string } | undefined>(undefined);
  const mounted = useRef(false);
  const [round, newRound] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'playing' | 'stopping'>('idle');
  useForegroundPlayback(phase !== 'idle');
  const [state, setState] = useState<TransportState>(idle);
  const [localFull, setLocalFull] = useState(false);
  const screen = useContext(EpisodeScreen);
  const immersive = screen?.active ?? localFull, setImmersive = screen?.setActive ?? setLocalFull;
  const sharedScreen = screen?.host;
  const [audioDelay, setAudioDelay] = useState(0), [subtitleDelay, setSubtitleDelay] = useState(0);
  const delays = useRef({ audio: 0, subtitle: 0 });
  delays.current = { audio: audioDelay, subtitle: subtitleDelay };
  const [error, setError] = useState<PlaybackProblem>();
  const [failure, setFailure] = useState<FailedAttempt>();
  const channel = movie.type === 'channel';
  const position = channel ? 0 : movie.position;
  const version = channel ? undefined : movie.versionId;
  const { stage, inactive, wake, hide, toggle } = useIdleControls(phase === 'playing' && !error && !state.paused && !state.ended && !attempt.current?.player?.nativeDisplay?.buffering && !attempt.current?.player?.nativeDisplay?.keepControlsVisible ? movie.title : null);

  function stop(finalPosition?: number, completed = false) {
    const active = attempt.current;
    attempt.current = null;
    if (!active) return Promise.resolve(false);
    const snapshot = active.player ? playbackClock(active, active.player, position) : active.resume?.clock;
    const output = receiverVideo && { ...(active.player?.levels?.saved() ?? active.resume?.levels), queue: receiverVideo.reportQueue };
    // Both the media element and the decoder release their clocks during teardown.
    const tracks = active.stream && active.player ? trackSelection(active.player, active.stream, active.rewind) : active.resume && {
      audio: active.resume.tracks.audio, subtitle: active.resume.tracks.subtitle,
    };
    const progress = active.progress?.finish();
    active.controller.abort();
    const shouldReport = active.stream && active.stoppedSessionId !== active.stream.id;
    if (shouldReport && active.stream) active.stoppedSessionId = active.stream.id;
    const cleanup = () => active.retiring ?? active.player?.destroy() ?? active.opening?.then(player => player.destroy(), () => {});
    const stream = active.stream;
    const report = async (clock = snapshot) => {
      if (!shouldReport || !stream) return;
      if (progress) await progress;
      await source.call('update', stream.id, 'stop', finalPosition ?? clock?.time ?? position, clock?.paused ?? true, tracks,
        !stream.isLive && (completed || finalPosition === undefined && clock?.ended === true),
        channel || stream.isLive ? undefined : clock?.duration, output);
    };
    if (active.retiring && active.resume) {
      // Stop may arrive during a handover, before the old decoder has
      // delivered a final system seek or pause back to the WebView.
      const resume = active.resume;
      const done = active.retiring.then(() => report(resume.clock), async error => { await report(); throw error; });
      source.retainPlaybackStop(done);
      return done.then(() => true);
    }
    if (active.player && (active.player.headset || active.player.nativeDisplay)) {
      const player = active.player;
      const done = Promise.resolve().then(cleanup).then(() => report(player.state()), async error => { await report(); throw error; });
      source.retainPlaybackStop(done);
      return done.then(() => true);
    }
    // Closing a decoder and delivering Stopped run concurrently. Keep the
    // worker alive until both have settled, even if one of them rejects.
    const done = Promise.allSettled([report(), Promise.resolve().then(cleanup)]).then(results => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
    source.retainPlaybackStop(done);
    return done.then(() => true);
  }
  useBackAction('stage', !group && (phase !== 'idle' || failure) ? input => {
    if (phase === 'stopping') return;
    if (input === 'system' && screen) return screen.dismiss();
    return finish();
  } : undefined);
  useBackAction(group ? 'modal' : 'immersive', immersive ? () => {
    attempt.current?.player?.setImmersive(false);
    setImmersive(false);
  } : undefined);
  useLayoutEffect(() => {
    mounted.current = true;
    release.current = async (continueEpisode = false) => {
      setPhase('idle');
      if (!continueEpisode) setImmersive(false);
      try { return await stop(); }
      catch (error) { setImmersive(false); throw error; }
    };
    const leaving = () => {
      void stop().catch(() => {});
      setPhase('idle'); setImmersive(false);
    };
    window.addEventListener('pagehide', leaving);
    let active = true;
    if (autoplay || channel || group || movie.type === 'recording') queueMicrotask(() => { if (active) void start(); });
    return () => {
      active = false;
      mounted.current = false;
      release.current = null;
      window.removeEventListener('pagehide', leaving);
      void stop().catch(() => {});
    };
  }, [movie.id, movie.slotId, version, channel, source, release, group]);

  async function finish(completedAt?: number) {
    setPhase('stopping'); setImmersive(false);
    try { await stop(completedAt, completedAt !== undefined); if (mounted.current) onStopped(completedAt !== undefined); }
    catch { if (mounted.current) setError('library:reportError'); }
    finally { if (mounted.current) setPhase('idle'); }
  }
  // Renewing URLs and switching an unindexed companion both keep the original
  // source session. A failed companion open gets one return to the last file.
  function replaceDecoder(active: Attempt, stream: LibraryStream, resume: NonNullable<Attempt['resume']>,
    options: StartOptions, fallback?: Attempt['resume']) {
    const previous = active.player;
    const replacement: Attempt = { controller: new AbortController(), recovery: active.recovery, reported: active.reported,
      stream, videoLimits: active.videoLimits, resume, restoreFileOnFailure: fallback };
    attempt.current = replacement;
    active.controller.abort();
    replacement.retiring = Promise.resolve().then(async () => {
      if (!previous) return;
      const native = previous.nativeDisplay;
      await previous.destroy();
      if (native) resume.clock = previous.state();
    });
    setImmersive(false);
    return start({ ...options, position: channel || stream.isLive ? 0 : resume.clock.time, paused: resume.clock.paused }, true);
  }
  async function start(options: StartOptions = {}, allowBusy = false): Promise<void> {
    const container = surface.current, frame = stage.current;
    if (!container || !frame || (!allowBusy && phase !== 'idle')) return;
    preparePlaybackAudio();
    const active: Attempt = attempt.current ?? { controller: new AbortController(), recovery: new PlaybackRecovery() };
    attempt.current = active;
    const signal = active.controller.signal;
    active.quality = options.quality;
    if (!active.resume && !allowBusy) newRound(value => value + 1);
    let startPosition = options.position ?? group?.position ?? failure?.position ?? position;
    let restore = active.resume ?? options.restore;
    const sound = restore?.levels ?? receiverVideo?.receiver.savedSound();
    const listed = !channel && !movie.versionIdIsPlaceholder ? movie.versionId : undefined;
    const resolved = resolvedEdition.current;
    const requested = active.stream?.mediaSourceId ?? options.previous?.mediaSourceId ?? restore?.mediaSourceId ?? listed
      ?? (resolved?.item === movie.id && resolved.slot === movie.slotId ? resolved.id : undefined);
    let explicit = acceptsVideoChoices(listed, requested) ? selection : undefined;
    let audioChoice = options.audioStreamIndex ?? (failure?.mediaSourceId === requested ? failure?.audioStreamIndex : undefined);
    setPhase('opening'); setError(undefined); setFailure(undefined);
    async function fail(reason: unknown, recover = true): Promise<void> {
      if (signal.aborted || attempt.current !== active) return;
      const stream = active.stream ?? options.previous;
      const clock = active.player && playbackClock(active, active.player, startPosition);
      const time = channel || stream?.isLive ? 0 : clock && Number.isFinite(clock.time) && (clock.time > 0 || clock.time === 0 && active.player?.nativeDisplay)
        ? clock.time : active.lastClock?.time ?? startPosition;
      const canRetry = !group && !channel && !stream?.isLive && !movie.protectedContent &&
        !(movie.type === 'recording' ? movie.inProgress : movie.growingRecording);
      const retry = recover && active.stream && stream && canRetry && !active.player?.nativeDisplay?.immersiveActive
        ? active.recovery.next(stream, reason, !!playback.nativeSurface) : undefined;
      const decoder = !channel && !stream?.isLive && active.player?.nativeDisplay ? active.player : undefined;
      if (retry && stream) {
        const previous = active.lastClock;
        const tracks = active.player && previous ? localTracks(active.player, stream, active.rewind)
          : restore?.tracks ?? { audio: audioChoice ?? explicit?.audio ?? stream.audioIndex, subtitle: explicit?.subtitle ?? stream.subtitleIndex };
        const levels = active.player?.levels?.saved() ?? restore?.levels;
        const rendition = selectedRendition(active.player?.renditions) ?? restore?.rendition;
        const replacement: Attempt = { controller: new AbortController(), recovery: active.recovery, videoLimits: active.videoLimits };
        if (retry.kind === 'local') {
          // Retire only the decoder. Keep the existing watch binding and PlaySession.
          replacement.stream = stream;
          replacement.reported = active.reported;
          active.controller.abort();
          replacement.retiring = Promise.resolve().then(() => active.player?.destroy() ?? active.opening?.then(p => p.destroy(), () => {}));
        } else {
          replacement.retiring = stop(decoder ? undefined : time).then(() => {}, () => {});
        }
        if (decoder && clock) {
          const resume = { mediaSourceId: stream.mediaSourceId, tracks, levels, rendition, clock };
          replacement.resume = resume;
          replacement.retiring = replacement.retiring.then(() => { resume.clock = decoder.state(); });
        }
        // Publish the replacement synchronously so Stop can cancel it during teardown.
        attempt.current = replacement;
        setImmersive(false);
        return start({ previous: stream, position: time, paused: previous?.paused ?? options.paused,
          quality: options.quality, audioStreamIndex: tracks.audio ?? stream.audioIndex, restore: { mediaSourceId: stream.mediaSourceId, tracks, levels, rendition },
          localRecovery: retry.kind === 'local' ? retry.mode : undefined }, true);
      }
      const problem = playbackFailure(reason, channel || !!stream?.isLive);
      // Discard the signed stream, decoder and session before allowing a retry.
      // The details sheet must survive an asynchronous error or lease expiry.
      const failed: FailedAttempt = { position: time, audioStreamIndex: stream?.isLive ? undefined : stream && active.player
        ? trackSelection(active.player, stream, active.rewind).audio : audioChoice ?? stream?.audioIndex,
        mediaSourceId: diagnosticId(stream?.mediaSourceId), selectedQualityId: diagnosticId(stream?.selectedQualityId),
        playMethod: stream?.playMethod, transcode: canRetry && stream ? retryTranscode(stream, problem) : undefined };
      setFailure(failed);
      setError(problem);
      setPhase('stopping'); setImmersive(false);
      group?.failed(problem);
      await stop(decoder ? undefined : time).catch(() => {});
      if (mounted.current && !attempt.current) {
        const last = decoder?.state().time;
        if (last !== undefined && Number.isFinite(last) && last >= 0 && last !== time) {
          setFailure(current => current === failed ? { ...failed, position: last } : current);
        }
        setPhase('idle');
      }
    }
    if (!group && !allowBusy && frame.closest('.detail-sheet')) frame.focus({ preventScroll: true });
    if (!restore) { setAudioDelay(0); setSubtitleDelay(0); }
    try {
      if (active.retiring) {
        await active.retiring;
        active.retiring = undefined;
        if (signal.aborted) return;
        if (options.previous?.accessSignal?.aborted) throw Error('forbidden');
        if (active.resume) {
          const clock = active.resume.clock;
          if (clock.ended) return finish(channel || active.stream?.isLive ? undefined : clock.duration || clock.time);
          startPosition = channel || active.stream?.isLive ? 0 : clock.time;
          options = { ...options, position: startPosition, paused: clock.paused };
        }
      }
      if (!active.stream) {
        active.videoLimits = channel ? undefined : await playback.videoLimits?.();
        if (signal.aborted) return;
        const limits = active.videoLimits;
        const decoder = playback.decoderAvailable();
        const prepared = channel
          ? await source.call('prepareLiveChannel', movie.slotId, movie.id, playback.supportedTypes(), decoder, signal)
          : await active.recovery.prepare(options.previous, recoveryId => source.call('prepare', movie.id, startPosition, playback.supportedTypes(),
          decoder, {
            ...((movie.type === 'recording' ? movie.inProgress : movie.growingRecording) && { growingRecording: true }),
            mediaSourceId: requested,
            preferSeparateSubtitles: (restore?.tracks.secondary ?? -1) >= 0 || !!restore?.tracks.manifestSecondary || !!restore?.tracks.samiSecondary || undefined,
            recoveryId, preferredTier: options.previous?.preferredTier, subtitleStreamIndex: restore?.tracks.subtitle ?? explicit?.subtitle,
            qualityId: options.quality?.id, audioStreamIndex: audioChoice ?? explicit?.audio,
            supportsExternalAudio: decoder && !movie.protectedContent && (playback.nativeSurface === true ||
              typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function' && (typeof MediaSource === 'function' || 'ManagedMediaSource' in window)),
            supportsMatroskaWindows: decoder && playback.supportsMatroskaWindows && !movie.protectedContent,
            directVideoProfiles: limits ? playback.directVideoProfiles?.map(profile => ({ ...profile,
              videoCodecs: profile.videoCodecs.filter(codec => limits.videoCodecs.includes(codec)) })) : playback.directVideoProfiles,
            videoLimits: limits,
            slotId: movie.slotId,
            watchItem: movie.type === 'recording' ? undefined : { type: movie.type, providerIds: movie.providerIds,
              duration: movie.duration, played: movie.played, seriesId: movie.seriesId, seasonId: movie.seasonId },
          }), () => signal.aborted);
        active.stream = prepared;
        // H-37: If exit/abort happened while prepare() was in flight, immediately stop the newly negotiated session once.
        if (signal.aborted) {
          if (active.stoppedSessionId !== prepared.id) {
            active.stoppedSessionId = prepared.id;
            await source.call('update', prepared.id, 'stop', startPosition, true, undefined, false, undefined,
              receiverVideo && { queue: receiverVideo.reportQueue }).catch(() => {});
          }
          return;
        }
        if (!channel && !prepared.isLive && movie.versionIdIsPlaceholder && prepared.mediaSourceId) {
          resolvedEdition.current = { slot: movie.slotId, item: movie.id, id: prepared.mediaSourceId };
        }
      }
      if (signal.aborted) return;
      let stream: LibraryStream = active.stream;
      if (!acceptsVideoChoices(requested, stream.mediaSourceId)) {
        // A provider can return a new stream for a recording or a changed
        // catalog. Keep output levels, then read the new edition's own pair.
        restore = undefined;
        active.resume = undefined;
        active.restoreFileOnFailure = undefined;
        audioChoice = undefined;
        explicit = undefined;
        delays.current = { ...delays.current, subtitle: 0 };
        setSubtitleDelay(0);
      }
      // Only a channel needs a tuner. A recording can also negotiate an
      // unbounded stream even when the item previously exposed a finite file.
      const live = channel || stream.isLive === true;
      if (live) startPosition = 0;
      let lease: ReturnType<typeof watchStreamLease> | undefined;
      if (stream.expiresAtMs !== undefined || stream.accessSignal) {
        if (stream.accessSignal?.aborted) throw Error('forbidden');
        if (stream.expiresAtMs !== undefined && stream.expiresAtMs <= Date.now()) throw Error('expired');
        const expire = () => {
          if (stream.accessSignal?.aborted) void fail('forbidden', false);
          else void fail('expired');
        };
        lease = watchStreamLease(stream, (id, deadline) => source.call('refreshStream', id, deadline), next => {
          if (signal.aborted || attempt.current !== active) return;
          const previous = active.player;
          if (!previous) return expire();
          const clock = playbackClock(active, previous, startPosition);
          if (clock.ended) return expire();
          // Keep the source session and its watch binding alive across decoder lifetimes.
          const resume = { clock, mediaSourceId: stream.mediaSourceId, tracks: localTracks(previous, stream, active.rewind), levels: previous.levels?.saved(),
            rendition: selectedRendition(previous.renditions) };
          void replaceDecoder(active, retainVideoQuality(next, previous.renditions?.selected()), resume, options);
        }, expire, async (next, deadline) => {
          const player = active.player;
          if (signal.aborted || attempt.current !== active || !player?.nativeDisplay?.immersiveActive ||
              !player.renewHeadsetStream || player.state().ended) return false;
          const retained = await player.renewHeadsetStream(next, deadline);
          if (!retained || signal.aborted || attempt.current !== active) return false;
          active.stream = stream = next;
          return true;
        });
        signal.addEventListener('abort', lease.close, { once: true });
        document.addEventListener('visibilitychange', lease.check, { signal });
        window.addEventListener('pageshow', lease.check, { signal });
      }
      if (channel && !active.resume) {
        await source.call('update', stream.id, 'opening', 0, true);
        if (signal.aborted) return;
      }
      let failed: string | undefined;
      const playbackFailed = (code = 'playback') => {
        if (signal.aborted) return;
        if (!active.player) failed = code;
        else void fail(code);
      };
      const edition = !live && stream.mediaSourceId === movie.versionId ? movie : undefined;
      const protectedContent = stream.protectedContent || (!live && movie.protectedContent);
      if (protectedContent && stream.separateVideo) throw new Error('unsupported');
      const fallbackUrl = serverFallbackUrl({ ...stream, isLive: live, protectedContent }, !!group,
        !channel && (movie.type === 'recording' ? movie.inProgress : movie.growingRecording));
      const headsetMovie = active.videoLimits && !live && !group && !stream.separateVideo && stream.slotId && !protectedContent ? {
        sessionId: stream.id, layoutKey: JSON.stringify([stream.slotId, movie.id, stream.mediaSourceId ?? movie.versionId]),
        spatialVideo: { fileName: stream.spatialVideo?.fileName ?? edition?.spatialVideo?.fileName,
          packing: stream.spatialVideo?.packing ?? edition?.spatialVideo?.packing },
      } : undefined;
      active.opening = playback.open(container, frame, { ...active.stream, fallbackUrl, localRecovery: options.localRecovery, headsetMovie, protectedContent, title: movie.title, startTime: startPosition, startPaused: options.paused || !!restore || !!sound,
        ...stream.decoderTracks && { audioIndex: restore?.tracks.audio ?? audioChoice },
        renewMatroskaWindows: stream.matroskaWindows?.expiresAtMs ? () => source.call('renewMatroskaWindows', stream.id) : undefined,
        subtitleFonts: () => source.call('subtitleFonts', stream.id),
        groupTransport: group && groupTransport(group),
        hidePreviews: live || movie.spoilerHidden },
        signal, playbackFailed, message => {
          if (!signal.aborted) setError(message === localText('player:subtitleOutputLimited') ? 'player:subtitleOutputLimited' : 'library:trackError');
        });
      const player = await active.opening;
      active.opening = undefined;
      // stop() owns the pending open promise and its decoder cleanup.
      if (signal.aborted) return;
      active.player = player;
      if (!live && movie.playbackSettings?.showSubtitlesOnSkipBack && stream.rewindSubtitles) {
        active.rewind = rewindSubtitles(stream.rewindSubtitles, async () => {
          const menu = captionMenu(player, stream);
          if (!menu || signal.aborted) return;
          return {
            selected: menu.selected,
            selectable: index => index === -1 || menu.byIndex.has(index) && menu.byIndex.get(index) !== menu.menu.secondary?.selected(),
            async select(index) {
              if (signal.aborted) return;
              await menu.menu.select(index === -1 ? -1 : menu.byIndex.get(index)!);
              if (!signal.aborted && captionMenu(player, stream)?.selected !== index) throw Error(localText('player:subtitleUnavailable'));
              active.sample?.();
            },
          };
        }, () => { if (!signal.aborted) setError('library:trackError'); });
        signal.addEventListener('abort', active.rewind.cancel, { once: true });
      }
      if (failed) throw new Error(failed);
      if (player.renditions) {
        const match = resumeRendition(player.renditions, restore?.rendition, stream.preferredTier);
        if (match) await player.renditions.select(match.id).catch(() => {});
        if (signal.aborted) return;
      }
      const initial = initialVideoTracks(stream, explicit);
      const saved = !live && !restore && !receiverVideo && !group && player.captions?.secondary
        ? await source.call('subtitlePair', stream.id).catch(() => undefined) : undefined;
      const pair = saved && (explicit?.subtitle === undefined || saved.primary === explicit.subtitle) ? saved : undefined;
      if (!restore && (pair || initial.audio !== undefined || initial.subtitle !== undefined)) {
        await restoreTracks(player, stream, { audio: initial.audio, subtitle: pair?.primary ?? initial.subtitle,
          secondary: pair?.secondary, primaryDelay: pair?.primaryDelay, secondaryDelay: pair?.secondaryDelay, layout: pair?.layout },
          delays.current, signal)
          .catch(() => { if (!signal.aborted) setError('library:trackError'); });
      }
      if (sound) await player.levels?.update(sound);
      if (restore) {
        await restoreTracks(player, stream, restore.tracks, delays.current, signal)
          .catch(() => { if (!signal.aborted) setError('library:trackError'); });
      }
      if ((restore || sound) && !signal.aborted && !options.paused && !group && player.state().paused) await player.play();
      if ((options.paused || group) && !player.state().paused) await player.pause();
      if (signal.aborted) return;
      let previous = playbackClock(active, player, startPosition);
      let settling = false;
      let previousShaderTarget = player.shaderTarget;
      let previousMaskSource = player.maskSource;
      let previousFilterTarget = player.filterTarget;
      let previousHeadsetOptions: string | undefined;
      let previousAspect: number | undefined;
      setState(previous);
      active.lastClock = previous;
      let output = player.levels?.saved();
      const reportOutput = () => receiverVideo ? { ...output, queue: receiverVideo.reportQueue } : output;
      const started = source.call('update', stream.id, active.reported ? 'progress' : 'start', previous.time, previous.paused,
        trackSelection(player, stream), false, live ? undefined : previous.duration, reportOutput());
      active.reported = true;
      const reports = active.progress = playbackProgress(signal, () => setError('library:reportError'));
      let lastCheck = performance.now();
      function progress(immediate: boolean) {
        if (signal.aborted || !immediate && reports.busy) return;
        const next = player.levels?.saved();
        const outputChanged = output?.muted !== next?.muted || output?.volume !== next?.volume;
        if (!immediate && (!outputChanged ? (!live && previous.paused) || performance.now() - lastCheck < (receiverVideo ? 3000 : 10000)
          : performance.now() - lastCheck < 500)) return;
        output = next;
        lastCheck = performance.now();
        const { time, paused, duration } = previous, id = stream.id;
        const tracks = trackSelection(player, stream), levels = reportOutput();
        reports.submit(paused, () => source.call('update', id, 'progress', time, paused, tracks, false,
          live ? undefined : duration, levels));
      }
      function complete() {
        if (signal.aborted || player.seeking?.() || player.video?.seeking) return;
        if (group) { group.observe(); return; }
        if (live) { void finish(); return; }
        // A completed stream can already have rewound its clock when WebKit dispatches ended.
        const reported = player.state().duration;
        const duration = Number.isFinite(reported) && reported > 0 ? reported : movie.duration;
        void finish(duration > 0 ? duration : undefined);
      }
      let boundVideo: HTMLVideoElement | undefined;
      let events: AbortController | undefined;
      function bindVideo() {
        const video = player.video;
        if (boundVideo === video) return;
        events?.abort();
        boundVideo = video;
        if (!video) return;
        events = new AbortController();
        const options = { signal: events.signal };
        for (const event of ['play', 'pause', 'timeupdate', 'durationchange', 'seeking', 'seeked'])
          video.addEventListener(event, () => { if (video === player.video) sample(event === 'seeked'); }, options);
        video.addEventListener('ended', () => { if (video === player.video) complete(); }, options);
        video.addEventListener('error', () => {
          if (video !== player.video) return;
          const code = video.error?.code;
          playbackFailed(code === MediaError.MEDIA_ERR_NETWORK ? 'media-open'
            : code === MediaError.MEDIA_ERR_DECODE ? 'media-decoder'
            : code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED ? 'media-format' : 'playback');
        }, options);
      }
      function sample(immediate = false) {
        if (signal.aborted) return;
        bindVideo();
        group?.observe();
        const snapshot = player.state();
        lease?.check();
        if (signal.aborted) return;
        if (!confirmedPlaybackClock(player, snapshot)) {
          settling = true;
          setState(snapshot);
          return;
        }
        if (snapshot.ended) { complete(); return; }
        immediate ||= settling;
        settling = false;
        if (!player.video?.error && (snapshot.time > 0 || !active.lastClock?.time || immediate)) active.lastClock = snapshot;
        const display = player.nativeDisplay;
        active.recovery.observe(snapshot.time, snapshot.paused || !!display?.buffering || !!player.video?.seeking,
          performance.now(), player.levels?.read().rate ?? player.video?.playbackRate);
        const headsetOptions = display?.immersiveActive ? 'active' : display?.immersiveAvailable
          ? JSON.stringify([display.documentRevision, display.stereoMode, display.projectionMode, display.displayAspect,
            display.hasSubtitles, display.spatialDepthAvailable, display.layoutPending, display.savedLayout, display.headsetViewFailed]) : undefined;
        const moved = snapshot.paused !== previous.paused || Math.abs(snapshot.time - previous.time) > 1;
        if (immediate || moved || snapshot.time !== previous.time || snapshot.duration !== previous.duration || snapshot.seekable !== previous.seekable
          || snapshot.pausable !== previous.pausable
          || previousMaskSource !== player.maskSource || previousFilterTarget !== player.filterTarget
          || previousShaderTarget !== player.shaderTarget || headsetOptions !== previousHeadsetOptions
          || previousAspect !== display?.displayAspect) setState(snapshot);
        previousAspect = display?.displayAspect;
        previousHeadsetOptions = headsetOptions;
        previousShaderTarget = player.shaderTarget;
        previousMaskSource = player.maskSource;
        previousFilterTarget = player.filterTarget;
        previous = snapshot; progress(immediate || moved);
      }
      player.onClock?.(sample);
      active.sample = () => sample(true);
      bindVideo();
      signal.addEventListener('abort', () => events?.abort(), { once: true });
      // The decoder can render to a canvas without a media element or DOM playback events.
      const timer = window.setInterval(sample, 250);
      signal.addEventListener('abort', () => window.clearInterval(timer), { once: true });
      await started;
      if (group && !signal.aborted) attachGroupPlayer(group, player, signal);
      if (!signal.aborted) { active.restoreFileOnFailure = undefined; sample(); if (!signal.aborted) setPhase('playing'); }
    } catch (reason) {
      if (signal.aborted) return;
      if (active.restoreFileOnFailure && active.stream && !active.retiring && attempt.current === active) {
        const returning = replaceDecoder(active, active.stream, active.restoreFileOnFailure, { quality: active.quality });
        const restored = attempt.current;
        await returning;
        if (restored === attempt.current && attempt.current?.player) setError('library:trackError');
        return;
      }
      // Some mobile browsers require another gesture after asynchronous server negotiation.
      if (reason instanceof DOMException && reason.name === 'NotAllowedError') {
        const realtime = channel || active.stream?.isLive;
        setError(realtime ? 'library:liveTapToPlay' : 'library:tapToPlay');
        if (realtime || active.resume || active.stream?.expiresAtMs !== undefined) await stop().catch(() => {});
      }
      else {
        const code = typeof MediaError !== 'undefined' && reason instanceof MediaError ? reason.code : undefined;
        return fail(code === 2 ? 'media-open' : code === 3 ? 'media-decoder' :
          code === 4 || reason instanceof DOMException && reason.name === 'NotSupportedError' ? 'media-format' : reason,
          !!active.opening || !!active.player && !active.lastClock);
      }
      if (mounted.current) setPhase('idle');
    }
  }
  async function switchStream(next: Pick<StartOptions, 'quality' | 'audioStreamIndex'>) {
    const active = attempt.current;
    const currentPlayer = active?.player;
    const currentStream = active?.stream;
    if (!currentPlayer || !currentStream || phase !== 'playing') return;
    const snapshot = playbackClock(active, currentPlayer, position);
    if (group) {
      try { await group.reopening(snapshot.time, !snapshot.paused); } catch { return; }
      if (!group.active || attempt.current !== active) return;
    }
    const tracks = localTracks(currentPlayer, currentStream, active.rewind);
    const audioIndex = next.audioStreamIndex ?? tracks.audio;
    const restore = { mediaSourceId: currentStream.mediaSourceId, tracks: { ...tracks, audio: audioIndex }, levels: currentPlayer.levels?.saved(),
      rendition: next.audioStreamIndex === undefined ? undefined : selectedRendition(currentPlayer.renditions) };
    setImmersive(false);
    // Reserve the next attempt before waiting for Stopped. Back, an access
    // revocation or a new selection must still be able to cancel the handover.
    const native = !group && !currentStream.isLive && currentPlayer.nativeDisplay;
    const resume = native ? { ...restore, clock: snapshot } : undefined;
    const retiring = stop(native ? undefined : snapshot.time).catch(() => {}).then(() => {
      if (currentStream.accessSignal?.aborted) throw Error('forbidden');
      if (resume) resume.clock = currentPlayer.state();
    });
    attempt.current = { controller: new AbortController(), recovery: new PlaybackRecovery(), retiring, resume };
    await start({ position: snapshot.time, paused: snapshot.paused, quality: next.quality,
      audioStreamIndex: audioIndex, restore }, true);
  }
  const active = attempt.current, player = active?.player, stream = active?.stream;
  const live = channel || stream?.isLive === true;
  const inHeadset = !!player?.nativeDisplay?.immersiveActive;
  const controlsPinned = !!player?.nativeDisplay?.keepControlsVisible;
  const inPicture = !!player?.nativeDisplay?.pictureInPictureActive;
  const { toggle: full, togglePresentation } = useVideoFullscreen(stage, player, immersive, setImmersive, screen?.system);
  const statisticsToggle = useRef<(() => void) | null>(null);
  const pipAvailable = usePictureInPictureAvailable(player);
  const controls = group && groupTransport(group);
  const stopFromControls = () => group ? control(group.request({ type: 'stop' })) : void finish();
  const markStopping = !group && screen?.setStopping;
  useLayoutEffect(() => {
    if (!markStopping || phase !== 'stopping') return;
    markStopping(true);
    return () => markStopping(false);
  }, [markStopping, phase]);
  useLayoutEffect(() => {
    if (!screen || group) return;
    screen.stop.current = () => { if (phase !== 'stopping') stopFromControls(); };
    return () => { screen.stop.current = null; };
  });
  const matchingVersion = !live && stream?.mediaSourceId === movie.versionId;
  const subtitleLabels = useMemo(() => !live && stream ? subtitleTrackLabels(movie, stream) : undefined, [movie, stream, live, t]);
  const captionLabels = new Map<number, TrackLabel>();
  if (stream && player?.captions && subtitleLabels?.size) {
    for (const [index, id] of captionIds(player.captions, stream)) {
      const row = subtitleLabels.get(index);
      if (row) captionLabels.set(id, row);
    }
  }
  const sessionKey = JSON.stringify([movie.slotId, movie.id, version, round, group?.revision]);
  const prompt = useSegmentSkip(sessionKey,
    matchingVersion && phase === 'playing' && !player?.nativeDisplay?.immersiveActive && (!group || group.active)
      ? movie.segments : undefined, state, live ? undefined : movie.playbackSettings,
    seek);
  function seek(seconds: number) {
    if (live || !active || active !== attempt.current || !player) return;
    const done = active.recovery.beginSeek();
    control((async () => {
      try { await (controls ?? player).seek(seconds); }
      finally { done(); }
    })());
  }
  function control(operation: Promise<void>) {
    void operation.then(() => active?.sample?.()).catch(() => { if (active === attempt.current) setError('library:playError'); });
  }
  function trackError() { if (active === attempt.current) setError('library:trackError'); }
  function rememberPair() {
    if (!player?.captions?.secondary || !stream || active !== attempt.current || live || receiverVideo || group) return;
    const { subtitle, secondary, primaryDelay, secondaryDelay, layout } = localTracks(player, stream, active?.rewind);
    if (subtitle === undefined || secondary === undefined || !layout) return;
    void source.call('subtitlePair', stream.id, secondary === -1 ? null : {
      primary: subtitle, secondary, primaryDelay: primaryDelay ?? 0, secondaryDelay: secondaryDelay ?? 0, layout,
    }).catch(() => {});
  }
  function changeTrack(change: () => Promise<void>) {
    if (!player) return;
    setError(undefined);
    void change().then(() => {
      if (active !== attempt.current) return;
      setState(player.state());
      active?.sample?.();
    }).catch(trackError);
  }
  const serverAudio = stream && (stream.playMethod !== 'DirectPlay' || stream.serverAudioSelection || player?.switchAudioRequiresNewSession) && stream.audioTracks.length > 1 ? {
    tracks: stream.audioTracks.map(track => ({ id: track.index, index: track.index, title: track.title, language: track.language })),
    selected: () => stream.audioIndex ?? stream.audioTracks[0]!.index,
    delay: player?.audio?.delay,
    select: (index: number) => {
      const currentQuality = stream.qualities.find(entry => entry.id === stream.selectedQualityId);
      // A server-selected original is not an explicit user quality lock.
      return switchStream({ quality: currentQuality?.original ? active?.quality : currentQuality, audioStreamIndex: index });
    },
  } : undefined;
  const playingAudio = player?.audio;
  const audio = serverAudio ?? (playingAudio && player?.changeAudioFile ? {
    ...playingAudio,
    async select(index: number) {
      if (!active || active !== attempt.current || !stream || phase !== 'playing') return;
      if (!player.changeAudioFile!(index)) return playingAudio.select(index);
      const current = { mediaSourceId: stream.mediaSourceId, clock: playbackClock(active, player, position), tracks: localTracks(player, stream, active.rewind), levels: player.levels?.saved(),
        rendition: selectedRendition(player.renditions) };
      return replaceDecoder(active, stream, { ...current, tracks: { ...current.tracks, audio: index } },
        { quality: active.quality }, current);
    },
  } : playingAudio);
  useLayoutEffect(() => {
    if (!receiverVideo || !active || !player || !stream || phase !== 'playing' || group || live) return;
    const sounds = serverAudio ? new Map(serverAudio.tracks.map(track => [track.index, track.id] as const))
      : audio ? audioIds(audio, stream) : new Map<number, number>();
    const captions = captionMenu(player, stream);
    const { back, forward } = skipSteps(movie.playbackSettings);
    const current = () => attempt.current === active && !active.controller.signal.aborted;
    const report = () => { if (current()) active.sample?.(); };
    const detach = receiverVideo.attach({
      report,
      async apply(command) {
        if (!current()) return;
        const clock = player.state();
        if (command.type === 'pause' || command.type === 'resume' || command.type === 'toggle') {
          const paused = command.type === 'toggle' ? !clock.paused : command.type === 'pause';
          if (paused !== clock.paused) {
            if (!canTogglePlayback(clock)) throw Error('unavailable');
            if (paused) await player.pause();
            else await player.play();
          }
        } else if (command.type === 'seek' || command.type === 'seek-relative' || command.type === 'rewind' || command.type === 'fast-forward') {
          if (!canSeekMedia(clock)) throw Error('unavailable');
          const delta = command.type === 'seek-relative' ? command.offset : command.type === 'rewind' ? -back : forward;
          if (!Number.isFinite(delta)) throw Error('position');
          const time = command.type === 'seek' ? command.position : Math.max(0, Math.min(clock.duration, clock.time + delta));
          if (!Number.isFinite(time) || time < 0 || time > clock.duration) throw Error('position');
          const done = active.recovery.beginSeek();
          try {
            await player.seek(time);
            if (current() && command.type !== 'seek' && time < clock.time) void active.rewind?.skip(clock.time - time);
          } finally { done(); }
        } else if (command.type === 'audio-track') {
          const id = sounds.get(command.index);
          if (id === undefined || !audio) throw Error('unavailable');
          if (audio.selected() !== id) await audio.select(id);
          if (current() && audio.selected() !== id) throw Error('unavailable');
        } else if (command.type === 'subtitle-track') {
          const id = command.index === -1 ? -1 : captions?.byIndex.get(command.index);
          if (id === undefined || !captions) throw Error('unavailable');
          active.rewind?.cancel();
          await captions.menu.select(id);
          if (current() && captions.menu.selected() !== id) throw Error('unavailable');
        } else {
          if (!player.levels) throw Error('unavailable');
          await applySoundCommand(player.levels, command);
        }
        if (current()) { setState(player.state()); report(); }
      },
    });
    const selection = { audio: [...sounds.keys()], subtitle: [...(captions?.byIndex.keys() ?? [])] };
    const video = player.video as (HTMLVideoElement & { webkitPresentationMode?: string }) | undefined;
    const visible = () => current() && !document.hidden && !stage.current?.hidden && !document.querySelector('dialog[open]');
    const available = () => {
      if (inHeadset || inPicture || video && (document.pictureInPictureElement === video || document.fullscreenElement === video ||
          video.webkitPresentationMode && video.webkitPresentationMode !== 'inline')) return selection;
      return {
        ...selection,
        toggleStatistics() { if (visible()) statisticsToggle.current?.(); },
        toggleFullscreen() { if (visible()) togglePresentation(); },
        ...!controlsPinned && { toggleControls() { if (visible()) toggle(); } },
      };
    };
    let tracks = available();
    const publish = () => { if (current()) receiverVideo.receiver.output(player.levels?.saved(), tracks); };
    // A native video window does not render this stage. Retire the old
    // handlers even if the same decoder comes back to the page later.
    const presentation = () => { tracks = available(); publish(); };
    const changes = new AbortController();
    if (video) {
      for (const name of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged', 'fullscreenchange']) {
        video.addEventListener(name, presentation, { signal: changes.signal });
      }
    }
    const unsubscribe = player.levels?.subscribe(publish);
    publish();
    return () => { changes.abort(); unsubscribe?.(); detach(); };
  }, [receiverVideo, active, player, player?.video, stream, phase, group, live, inHeadset, inPicture, controlsPinned, toggle, togglePresentation, stage]);
  const sourceLabels = useMemo(() => stream && audioTrackLabels(stream.audioTracks,
    matchingVersion ? editionFor(movie) : undefined), [stream, movie, matchingVersion, t]);
  const audioLabels = new Map<number, TrackLabel>();
  if (stream && audio && sourceLabels?.size) {
    const ids = serverAudio ? serverAudio.tracks.map(track => [track.index, track.id] as const) : audioIds(audio, stream);
    for (const [index, id] of ids) {
      const row = sourceLabels.get(index);
      if (row) audioLabels.set(id, row);
    }
  }
  const headset = player?.headset;
  function headsetAction(action: () => Promise<boolean>) {
    return action().catch(() => {
      if (active === attempt.current) setError('library:playError');
      return false;
    });
  }
  const temporary = useRewindTrack(active?.rewind);
  const captionName = temporary !== undefined && player?.captions?.tracks.find(track => track.id === player.captions?.selected())?.label;
  const nativeActive = playback.nativeSurface && phase !== 'idle';
  const inline = nativeActive && sharedScreen && !immersive && !inHeadset && !group ? playback.presentInline : undefined;
  const windowSurface = nativeActive && !inline;
  const setRoomPanel = groupControls?.setPanel;
  useLayoutEffect(() => {
    if (!setRoomPanel || !nativeActive && !immersive) return;
    setRoomPanel(true);
    return () => setRoomPanel(false);
  }, [setRoomPanel, nativeActive, immersive]);
  const recovering = !!failure && !group;
  const recovery = recovering && phase === 'idle';
  const safeArea = hostSafeArea(player?.nativeDisplay?.safeAreaPixels);
  useWindowAppearance(nativeActive || immersive ? 'video' : undefined, immersive, useVideoDirection(player?.nativeDisplay?.displayAspect));
  useLayoutEffect(() => {
    if (sharedScreen && player) player.setImmersive(immersive);
  }, [player, immersive, sharedScreen]);
  useLayoutEffect(() => {
    const frame = stage.current;
    if (!recovering && !immersive && !windowSurface && !group && frame) return alignInlinePlayer(frame, inline);
  }, [immersive, windowSurface, group, stage, inline, recovering]);
  useLayoutEffect(() => {
    if (phase === 'opening' && !group && document.activeElement === document.body) stage.current?.focus({ preventScroll: true });
  }, [phase, group, stage]);
  const aspect = player?.nativeDisplay?.displayAspect;
  useLayoutEffect(() => {
    const frame = stage.current;
    if (!inline || !frame || !aspect || !Number.isFinite(aspect) || aspect < 0) return;
    frame.style.setProperty('--video-aspect', String(Math.max(9 / 16, Math.min(16 / 9, aspect))));
    return () => { frame.style.removeProperty('--video-aspect'); };
  }, [stage, inline, aspect]);
  const rendition = player?.renditions;
  const negotiated = rendition?.videoQualityIds ? rendition.current() : stream?.qualities.find(entry => entry.id === stream.selectedQualityId);
  const statistics = phase === 'playing' && player && <StatisticsPanel read={player.statistics} source={t('library:library')}
    toggleRef={receiverVideo ? statisticsToggle : undefined}
    live={channel && stream?.isLive ? { id: stream.id, read: id => source.call('liveMedia', id) } : undefined}
    stream={{ slotId: stream?.slotId ?? movie.slotId, mediaSourceId: stream?.mediaSourceId,
      audioTrack: audio && audioLabels.get(audio.selected())?.label,
      quality: negotiated ? qualityLabel(negotiated, t) : undefined, rendition: rendition?.current().label }} />;
  const danmaku = useDanmakuPanel(phase === 'idle' ? undefined : sessionKey, !live && phase === 'playing' && player ? {
    stage, preferences: source, host: source.host, scope: movie.slotId, maskSource: player.maskSource,
    fingerprint: { title: movie.seriesName || movie.title, seasonNumber: movie.seasonNumber, episodeNumber: movie.episodeNumber,
      durationSeconds: state.duration || movie.duration },
    clock: nativeActive ? state : () => player.state(), levels: player.levels,
    serverFiles: movie.danmakuSidecars,
    readSidecar: movie.canReadDanmakuSidecar && movie.slotId
      ? reference => source.call('readDanmakuSidecar', movie.slotId!, reference ?? movie.id) : undefined,
  } : undefined);
  const chapters = live || movie.spoilerHidden ? undefined : matchingVersion && movie.chapters.length ? movie.chapters : player?.chapters;
  const episode = movie.type === 'episode' ? episodeHeading(movie) : undefined;
  const episodePanel = useMemo(() => renderEpisodes && player ? (close: () => void) => renderEpisodes(resume => {
    close();
    if (resume && player.state().paused) control(Promise.resolve(player.play()));
  }) : undefined, [player, renderEpisodes]);
  const receiver = receiverServer && movie.slotId && (movie.type === 'movie' || movie.type === 'episode')
    ? { movie, controller: source.devices, server: receiverServer, disabled } : undefined;
  const panels = phase === 'playing' && player && !inHeadset && <PlayerPanels stage={stage} wake={wake}
    exitImmersive={immersive && !sharedScreen ? full : undefined}
    exitPlayback={sharedScreen && !group && !windowSurface && !immersive ? undefined : stopFromControls}
    title={episode?.heading ?? movie.title} chapters={chapters}
    playback={{
      hide: player.nativeDisplay?.keepControlsVisible ? wake : hide, settings: live ? undefined : movie.playbackSettings,
      levels: player.levels, state: live ? { ...state, seekable: false } : state, video: player.video,
      liveLabel: live ? t('library:programLive') : undefined,
      onSkipBack: active?.rewind?.skip, cuePreview: player.cuePreview, nativePreview: player.nativePreview,
      hidePreviews: live || !!stream?.protectedContent || movie.protectedContent || movie.spoilerHidden,
      mediaId: stream && JSON.stringify([stream.slotId, stream.id, stream.mediaSourceId]),
      timelinePreview: matchingVersion ? movie.timelinePreview : undefined, immersive,
      onToggle: () => control(Promise.resolve(player.state().paused ? (controls ?? player).play() : (controls ?? player).pause())),
      onSeek: seek,
      pipActive: player.nativeDisplay?.pictureInPictureActive,
      onPip: !group && pipAvailable ? () => void player.pictureInPicture?.().catch(() => {
        if (active === attempt.current) setError('library:outputError');
      }) : undefined,
      onFull: full, onStop: stopFromControls, onNext, nextLabel,
    }}
    episode={episode?.subtitle}
    logo={playbackLogo(movie, seriesLogo)}
    onSyncPlay={onSyncPlay} renderEpisodes={episodePanel}
    cast={receiver &&
      <div className="playback-devices"><DevicePanel {...receiver}
        resume={state.time} tracks={stream ? trackSelection(player, stream, active?.rewind) : selection ?? {}} /></div>}
    headset={headset && player.nativeDisplay?.immersiveAvailable && <HeadsetOptions host={source.host} scope={movie.slotId} key={player.nativeDisplay.documentRevision}
        title={headset.title} sourcePacking={headset.packing}
        stereoMode={player.nativeDisplay.stereoMode} projectionMode={player.nativeDisplay.projectionMode}
        displayAspect={player.nativeDisplay.displayAspect} hasSubtitles={player.nativeDisplay.hasSubtitles}
        spatialDepthAvailable={player.nativeDisplay.spatialDepthAvailable} saved={player.nativeDisplay.savedLayout}
        loading={player.nativeDisplay.layoutPending} enter={options => headsetAction(() => headset.enter(options))}
        save={layout => headsetAction(() => headset.save(layout))} />}
    comments={danmaku}
    effects={<>
      <PlaybackFilterControls target={player.filterTarget} host={source.host} />
      <VideoShaderControls host={source.host} target={player.shaderTarget} scope={movie.slotId} />
    </>}
    settings={<>
      {statistics}
      {!group && <PlaybackOutput player={player} onError={() => { if (active === attempt.current) setError('library:outputError'); }} />}
    </>}
    room={(nativeActive || immersive) && groupControls?.body} roomName={groupControls?.name}
    notices={groupControls && { room: groupControls.notice }}
    quality={stream && <PlaybackQuality options={stream.qualities} selected={stream.selectedQualityId} renditions={rendition}
        disabled={disabled} select={quality => void switchStream({ quality })}
        selectLocal={id => { if (rendition) changeTrack(() => rendition.select(id)); }} />}
    tracks={<>
      <AudioTracks audio={audio} labels={audioLabels} select={changeTrack} delay={audioDelay} onDelay={setAudioDelay}
        single={player.captions && stream?.audioTracks.length === 1 ? stream.audioTracks[0] : undefined} />
      {stream?.subtitlePairLimit === 'burned' ? <p role="status">{t('player:subtitleBurned')}</p> :
        (stream?.subtitlePairLimit === 'delivery' || (stream?.subtitleIndices.length ?? 0) > 1 && !player.captions?.secondary)
          && <p role="status">{t('player:subtitlePairUnavailable')}</p>}
      {player.captions && <SubtitleTracks captions={player.captions} labels={captionLabels} temporary={temporary !== undefined}
        select={change => { active?.rewind?.cancel(); changeTrack(async () => { await change(); rememberPair(); }); }}
        onPairChange={rememberPair} delay={subtitleDelay}
        onDelay={setSubtitleDelay} />}
    </>} />;
  const message = error ?? (player?.nativeDisplay?.headsetViewFailed ? 'diagnostics:immersiveFailed' : undefined);
  const method = stream?.playMethod ?? failure?.playMethod;
  const diagnosticRows = message && [
    [t('player:slot'), diagnosticId(stream?.slotId ?? movie.slotId)],
    [t('catalog:parentId'), diagnosticId(movie.id)],
    [t('player:mediaSourceId'), diagnosticId(stream?.mediaSourceId ?? failure?.mediaSourceId ?? version)],
    [t('library:quality'), diagnosticId(stream?.selectedQualityId ?? failure?.selectedQualityId)],
    [t('diagnostics:playMethod'), method === 'DirectPlay' || method === 'DirectStream' || method === 'Transcode' ? method : undefined],
  ].filter((row): row is [string, string] => !!row[1]);
  return <>
    {phase === 'idle' && !windowSurface && (live || fromGuide || movie.type === 'recording') &&
      <LibraryHeading title={movie.title} action={{ label: t('library:guideBack'), run: stopFromControls }} />}
    <section className={(windowSurface ? 'native-stage native-library-playback' : 'stage') + (inactive ? ' inactive' : '')}
      hidden={recovering && !windowSurface}
      data-native-inline={inline ? true : undefined}
      ref={stage} data-immersive={immersive || undefined} tabIndex={-1} style={safeArea} aria-label={t('player:mediaPlayer')} aria-busy={phase === 'opening' || phase === 'stopping'}>
      <div className="surface" ref={surface} />
      {panels}
      {inHeadset && <header className="native-header">
        <button className="secondary" aria-label={t('player:stop')} onClick={stopFromControls}><Icon name="back" /></button>
      </header>}
      {(phase === 'opening' || phase === 'stopping' && !error) && <PlaybackPending backdrop={screen?.setOpening}
        closing={phase === 'stopping'} cancel={group || phase === 'stopping' ? undefined : stopFromControls} />}
      {phase === 'idle' && !recovering && (!group || error === 'library:tapToPlay') && <button className="start play-disc" disabled={disabled} onClick={() => void start()}
        aria-label={t(position > 0 ? 'library:resume' : 'player:start')}><Icon name="play" /></button>}
      {captionName && !inactive && <output className="rewind-caption" dir="auto">{t('player:rewoundSubtitle', { track: captionName })}</output>}
      {prompt && <SkipSegment prompt={prompt} />}
      {windowSurface && message && <p role="alert" className="native-error">{playbackErrorText(t, message)}</p>}
    </section>
    {!windowSurface && message && <PlaybackErrorCard stage={stage} code={message}
      details={diagnosticRows} disabled={disabled} onRetry={recovery ? () => void start() : undefined}>
      {failure?.transcode && <button type="button" className="secondary" disabled={disabled}
        onClick={() => void start({ quality: failure.transcode })}>{t('library:tryTranscode')}</button>}
      {versionRecovery}
      {failure && message === 'library:unsupported' && receiver && <DevicePlayback {...receiver} showLabel
        resume={failure.position} tracks={selection ?? {}} />}
    </PlaybackErrorCard>}
  </>;
}
