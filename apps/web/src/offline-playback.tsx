import { PlayerPanels } from './player-panels';
import { hostSafeArea, useWindowAppearance } from './window-appearance';
import { useVideoDirection, useVideoFullscreen } from './video-fullscreen';
import { useDevicePreferences } from './device-preferences';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { directPlaybackFailure, mediaFailureCode } from '@mediamanager/app-state/video';
import { SkipSegment } from './skip-segment';
import { useSegmentSkip } from '@mediamanager/app-state/timeline';
import { useMessages } from '@mediamanager/i18n/react';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { playFile } from './file-player';
import { preparePlaybackAudio } from './browser-levels';
import type { LibraryPlayer, LibraryPlaybackBackend } from './library-movie-player';
import type { openLibrarySource } from './library-source';
import type { DownloadEntry, OpenedDownload } from './offline-media';
import { matchesDownload, useDownloadEntries } from './download-entries';
import { followsDownload } from '@mediamanager/app-state/offline-editions';
import { LibraryHeading } from './library-heading';
import { StatisticsPanel } from './playback-statistics';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { VideoShaderControls } from './video-shader-controls';
import { AudioTracks, SubtitleTracks, usePictureInPictureAvailable } from './playback-tracks';
import { PlaybackPending, PlaybackOutput, useIdleControls } from './transport';
import { PlaybackStart } from './playback-buttons';
import { PlaybackErrorCard } from './playback-error';
import { EmptyState, RetryNotice } from './empty-state';
import './offline-playback.css';

export function openOfflineFile(source: ReturnType<typeof openLibrarySource>, { item, revision }: DownloadEntry) {
  preparePlaybackAudio();
  return source.call('openDownloadedFile', item, revision);
}

type OfflineProps = {
  file?: File; playback?: LibraryPlaybackBackend; item: OpenedDownload; source: ReturnType<typeof openLibrarySource>; back(): void; backLabel?: string;
};

type Clock = ReturnType<LibraryPlayer['state']>;
type Attempt = { controller: AbortController; player?: LibraryPlayer; confirmed?: Clock };

function confirmed(player: LibraryPlayer, state: Clock) {
  return Number.isFinite(state.time) && state.time >= 0 && !player.seeking?.() && !player.video?.seeking;
}

export function OfflinePlayback(props: OfflineProps) {
  const { source, back, backLabel } = props;
  const t = useMessages();
  const [following, setFollowing] = useState<Awaited<ReturnType<typeof openOfflineFile>>>();
  const [transition, setTransition] = useState<'opening' | 'missing'>();
  const generation = useRef(0);
  useLayoutEffect(() => () => { ++generation.current; }, [source]);
  useBackAction('stage', back);
  const current = following ?? props;
  const item = current.item;
  async function advance(released?: Promise<void>) {
    const next = item.part?.next;
    if (!next) return;
    const turn = ++generation.current;
    setTransition('opening');
    try {
      await released;
      if (turn !== generation.current) return;
      const file = await source.call('openDownloadedFile',
        { slotId: item.slotId, itemId: next.itemId, versionId: next.versionId });
      if (turn !== generation.current) return;
      if (!followsDownload(item, file.item)) throw Error('missing');
      setFollowing(file);
      setTransition(undefined);
    } catch { if (turn === generation.current) setTransition('missing'); }
  }
  if (transition) return <section className="server-library offline-playback">
    <LibraryHeading title={item.title} subtitle={t('library:nextPart')} action={{ run: back, label: backLabel }} />
    {transition === 'opening' ? <p role="status">{t('library:loading')}</p>
      : <RetryNotice emptyIcon="download" message={t('library:offlinePartMissing')} retry={() => void advance()} />}
  </section>;
  return <OfflineFilePlayback {...props} key={JSON.stringify([item.slotId, item.itemId, item.versionId])}
    file={current.file} item={{ ...item, playbackSettings: props.item.playbackSettings ?? item.playbackSettings }}
    onNext={item.part?.next ? advance : undefined} />;
}

function OfflineFilePlayback({ file, item, source, playback, back, backLabel, onNext }: OfflineProps & {
  onNext?(released: Promise<void>): void;
}) {
  const t = useMessages();
  // Follow the file actually on screen. The first file may already have
  // been removed by another tab while a subsequent part is playing.
  const { entries } = useDownloadEntries(source, [item.slotId], { interrupt: back });
  useLayoutEffect(() => {
    if (entries && !entries.some(entry => entry.state === 'ready' && entry.revision === item.playbackRevision
      && matchesDownload(entry.item, item))) back();
  }, [entries, item, back]);
  const surface = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const active = useRef<Attempt | null>(null);
  const position = useRef(item.position);
  const [prepared, setPrepared] = useState<{ file: File; probe: Awaited<ReturnType<typeof inspectLocalMedia>> }>();
  const [state, setState] = useState<import('./transport').TransportState>({ time: item.position, duration: item.duration, paused: true, ended: false });
  const [opening, setOpening] = useState(true), [error, setError] = useState('');
  const [failure, setFailure] = useState<ReturnType<typeof directPlaybackFailure>>();
  const [needsGesture, setNeedsGesture] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [audioDelay, setAudioDelay] = useState(0), [subtitleDelay, setSubtitleDelay] = useState(0);
  const player = active.current?.player;
  const pipAvailable = usePictureInPictureAvailable(player);
  const { stage, inactive, wake, hide } = useIdleControls(!state.paused && !state.ended && !error &&
    !player?.nativeDisplay?.buffering && !player?.nativeDisplay?.keepControlsVisible ? item.title : null);
  const prompt = useSegmentSkip(player, player ? item.segments : undefined, state, item.playbackSettings,
    seconds => { if (player && player === active.current?.player) void control(() => player.seek(seconds)); });
  useForegroundPlayback(opening || !!player);
  useBackAction('immersive', immersive ? () => { active.current?.player?.setImmersive(false); setImmersive(false); } : undefined);

  useEffect(() => {
    if (!file) return;
    let current = true;
    void inspectLocalMedia(file).catch(() => undefined).then(probe => {
      if (current) setPrepared({ file, probe });
    });
    return () => { current = false; };
  }, [file]);

  // Both entry points are explicit play gestures. Keep a direct button for browsers
  // that require another gesture after reading the file, and for replay after the end.
  const launch = useEffectEvent(() => {
    if (opening && !document.hidden) void start();
    else setOpening(false);
  });
  useEffect(() => {
    if (file && prepared?.file !== file) return;
    let current = true;
    queueMicrotask(() => { if (current) launch(); });
    return () => { current = false; };
  }, [file, prepared]);
  useLayoutEffect(() => {
    if (opening) {
      window.scrollTo(0, 0);
      stage.current?.focus({ preventScroll: true });
    } else if (!player) playButton.current?.focus();
  }, [opening, player, stage]);

  const forwardedAt = useRef(performance.now());
  function save(current: Clock, final = false) {
    const duration = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : item.duration;
    const now = performance.now(), forward = final || current.paused || now - forwardedAt.current >= 30_000;
    if (forward) forwardedAt.current = now;
    return source.call('saveOfflinePosition', item, current.time, duration, current.ended, forward);
  }
  function stop(snapshot?: Clock) {
    const attempt = active.current;
    active.current = null;
    const reading = snapshot ?? attempt?.player?.state();
    const last = reading && attempt?.player && confirmed(attempt.player, reading) ? reading : attempt?.confirmed;
    attempt?.controller.abort();
    if (last) position.current = last.ended ? 0 : last.time;
    const progress = last && save(last, true).catch(() => undefined);
    const release = attempt?.player?.destroy().catch(() => undefined);
    return Promise.all([progress, release]).then(() => undefined);
  }
  useLayoutEffect(() => {
    const leaving = () => { stop(); setOpening(false); setImmersive(false); setState(s => ({ ...s, paused: true })); };
    window.addEventListener('pagehide', leaving);
    return () => { window.removeEventListener('pagehide', leaving); stop(); };
  }, [source, file]);
  const finished = useEffectEvent((current: Clock) => {
    const released = stop(current);
    setImmersive(false);
    onNext?.(released);
  });
  useEffect(() => {
    if (!player) return;
    let lastSaved = performance.now();
    const sample = (background = false) => {
      const attempt = active.current;
      if (player !== attempt?.player) return;
      const current = player.state();
      setState(current);
      if (!confirmed(player, current)) return;
      const prior = attempt.confirmed;
      attempt.confirmed = current;
      if (current.ended) {
        finished(current);
        return;
      }
      const pausedSeek = current.paused && current.time !== prior?.time;
      if (background || pausedSeek || current.paused !== prior?.paused || (!current.paused && performance.now() - lastSaved >= 10000)) {
        lastSaved = performance.now();
        void save(current, background).catch(() => {
          if (attempt === active.current) setError(t('library:offlinePositionError'));
        });
      }
    };
    const tick = () => sample();
    const visibility = () => { if (document.hidden) sample(true); };
    const timer = window.setInterval(tick, 250);
    player.video?.addEventListener('pause', tick);
    player.video?.addEventListener('seeked', tick);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(timer);
      player.video?.removeEventListener('pause', tick);
      player.video?.removeEventListener('seeked', tick);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [player]);

  const { automatic } = useDevicePreferences();
  async function start(restart = false) {
    if (active.current || !surface.current || !stage.current) return;
    preparePlaybackAudio();
    if (restart) position.current = 0;
    const attempt: Attempt = { controller: new AbortController() };
    active.current = attempt;
    const { signal } = attempt.controller;
    setOpening(true); setError(''); setNeedsGesture(false); setFailure(undefined);
    if (automatic.value === 'true') enterOnPlay();
    function failed(reason: unknown) {
      if (signal.aborted) return;
      if (reason instanceof DOMException && reason.name === 'NotAllowedError') setNeedsGesture(true);
      else setFailure(directPlaybackFailure(reason, false));
      setImmersive(false);
      stop();
    }
    try {
      let player: LibraryPlayer;
      if (file && prepared?.file === file) {
        player = await playFile(surface.current, stage.current, file, prepared.probe, signal, message => {
          if (mediaFailureCode(message)) failed(message);
          else if (!signal.aborted) setError(message);
        }, { startTime: position.current });
      } else if (!file && playback?.openOffline) {
        player = await playback.openOffline({ ...item, position: position.current }, signal, failed);
      } else throw new Error('missing');
      if (signal.aborted) { await player.destroy(); return; }
      attempt.player = player;
      const initial = player.state();
      if (confirmed(player, initial)) attempt.confirmed = initial;
      setState(initial);
    } catch (reason) {
      failed(reason);
    } finally { if (!signal.aborted || !active.current) setOpening(false); }
  }
  async function control(work: () => void | Promise<unknown>, failure: 'library:playError' | 'library:outputError' = 'library:playError') {
    try { await work(); if (player && player === active.current?.player) setState(player.state()); }
    catch { if (player && player === active.current?.player) setError(t(failure)); }
  }
  const native = !file && playback?.nativeSurface && (opening || !!player);
  const safeArea = hostSafeArea(player?.nativeDisplay?.safeAreaPixels);
  useWindowAppearance(native || immersive ? 'video' : undefined, immersive, useVideoDirection(player?.nativeDisplay?.displayAspect));
  const { toggle: full, enterOnPlay } = useVideoFullscreen(stage, player, immersive, setImmersive);
  const chapters = item.spoilerHidden ? undefined : item.chapters.length ? item.chapters : player?.chapters;
  const title = item.part ? item.title + ' · ' + t('library:downloadPart', { part: item.part.number, total: item.part.count }) : item.title;
  const panels = player && <PlayerPanels stage={stage} wake={wake} title={title} chapters={chapters}
    exitImmersive={immersive ? full : undefined}
    exitPlayback={back}
    playback={{
      hide: player.nativeDisplay?.keepControlsVisible ? wake : hide, settings: item.playbackSettings, state,
      levels: player.levels, video: player.video, cuePreview: player.cuePreview, nativePreview: player.nativePreview,
      hidePreviews: item.spoilerHidden, immersive,
      pipActive: player.nativeDisplay?.pictureInPictureActive,
      onPip: pipAvailable ? () => void control(() => player.pictureInPicture?.(), 'library:outputError') : undefined,
      onToggle: () => void control(() => state.paused ? player.play() : player.pause()),
      onSeek: seconds => void control(() => player.seek(seconds)), onFull: full, onStop: back,
    }}
    settings={<>
      <StatisticsPanel read={player.statistics} source={t('library:downloads')} />
      <PlaybackOutput player={player} onError={() => setError(t('library:outputError'))} />
    </>}
    effects={<>
      <PlaybackFilterControls target={player.filterTarget} host={source.host} />
      <VideoShaderControls host={source.host} target={player.shaderTarget} scope={item.slotId} />
    </>}
    tracks={<>
      <AudioTracks audio={player?.audio} select={control} delay={audioDelay} onDelay={setAudioDelay} />
      {player?.captions && <SubtitleTracks captions={player.captions} select={control} delay={subtitleDelay}
        onDelay={setSubtitleDelay} />}
    </>}
    comments={<DanmakuPanel stage={stage} preferences={source} host={source.host} scope={item.slotId} media={file} maskSource={player.maskSource}
      fingerprint={{ title: item.title, fileName: file?.name, durationSeconds: state.duration }} clock={native ? state : () => player.state()} levels={player.levels} />} />;
  return <section className="server-library offline-playback">
    {!opening && !player && <LibraryHeading title={title} subtitle={item.edition !== item.title ? item.edition : undefined}
      action={{ run: back, label: backLabel }} />}
    <section className={(native ? 'native-stage native-library-playback' : 'stage') + (inactive ? ' inactive' : '')}
      hidden={!opening && !player} aria-busy={opening}
      ref={stage} data-immersive={immersive || undefined} tabIndex={-1} aria-label={t('player:mediaPlayer')} style={safeArea}>
      <div className="surface" ref={surface} />
      {panels}
      {opening && !player && <PlaybackPending cancel={back} />}
      {prompt && <SkipSegment prompt={prompt} />}
      {native && error && <p className="native-error" role="alert">{error}</p>}
    </section>
    {!opening && !player && (failure
      ? <PlaybackErrorCard stage={stage} code={failure} onRetry={() => void start()} />
      : <EmptyState icon={state.ended ? 'check' : 'play'} title={t(state.ended ? 'library:watched' : needsGesture ? 'library:tapToPlay' : 'library:playOffline')}>
        <PlaybackStart ref={playButton} resume={position.current} replay={state.ended}
          disabled={file ? prepared?.file !== file : !playback?.openOffline} start={restart => void start(restart)} />
      </EmptyState>)}
    {!native && player && error && <p className="error" role="alert">{error}</p>}
  </section>;
}
