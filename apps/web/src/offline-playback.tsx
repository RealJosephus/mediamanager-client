import { PlayerPanels } from './player-panels';
import { hostSafeArea, useWindowAppearance } from './window-appearance';
import { useVideoDirection, useVideoFullscreen } from './video-fullscreen';
import { useDevicePreferences } from './device-preferences';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { SkipSegment } from './skip-segment';
import { useSegmentSkip } from '@mediamanager/app-state/timeline';
import { useMessages } from '@mediamanager/i18n/react';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { playFile } from './file-player';
import { preparePlaybackAudio } from './browser-levels';
import type { LibraryPlayer, LibraryPlaybackBackend } from './library-movie-player';
import type { openLibrarySource } from './library-source';
import type { DownloadItem } from './offline-media';
import { StatisticsPanel } from './playback-statistics';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { VideoShaderControls } from './video-shader-controls';
import { AudioTracks, SubtitleTracks } from './playback-tracks';
import { Icon, PlaybackOpening, PlaybackOutput, Transport, useIdleControls } from './transport';

export function OfflinePlayback({ file, item, source, playback, back }: {
  file?: File; playback?: LibraryPlaybackBackend; item: DownloadItem; source: ReturnType<typeof openLibrarySource>; back(): void;
}) {
  const t = useMessages();
  const surface = useRef<HTMLDivElement>(null);
  const active = useRef<{ controller: AbortController; player?: LibraryPlayer } | null>(null);
  const position = useRef(item.position);
  const [prepared, setPrepared] = useState<{ file: File; probe: Awaited<ReturnType<typeof inspectLocalMedia>> }>();
  const [state, setState] = useState<import('./transport').TransportState>({ time: item.position, duration: item.duration, paused: true, ended: false });
  const [opening, setOpening] = useState(false), [error, setError] = useState('');
  const [immersive, setImmersive] = useState(false);
  const [audioDelay, setAudioDelay] = useState(0), [subtitleDelay, setSubtitleDelay] = useState(0);
  const player = active.current?.player;
  const { stage, inactive, wake, hide } = useIdleControls(!state.paused && !state.ended && !error &&
    !player?.nativeDisplay?.buffering && !player?.nativeDisplay?.keepControlsVisible ? item.title : null);
  const prompt = useSegmentSkip(player, player ? item.segments : undefined, state, item.playbackSettings,
    seconds => { if (player && player === active.current?.player) void control(() => player.seek(seconds)); });
  useForegroundPlayback(opening || !!player);
  useBackAction('stage', back);
  useBackAction('immersive', immersive ? () => { active.current?.player?.setImmersive(false); setImmersive(false); } : undefined);

  useEffect(() => {
    if (!file) return;
    let current = true;
    // Finish disk reads before the playback gesture, including on mobile Safari.
    void inspectLocalMedia(file).catch(() => undefined).then(probe => {
      if (current) setPrepared({ file, probe });
    });
    return () => { current = false; };
  }, [file]);

  function save(current: ReturnType<LibraryPlayer['state']>) {
    const duration = Number.isFinite(current.duration) ? current.duration : item.duration;
    return source.call('saveOfflinePosition', item, current.time, duration, current.ended);
  }
  function stop(snapshot?: ReturnType<LibraryPlayer['state']>) {
    const attempt = active.current;
    active.current = null;
    const last = snapshot ?? attempt?.player?.state();
    attempt?.controller.abort();
    if (last) {
      position.current = last.ended ? 0 : last.time;
      void save(last).catch(() => undefined);
    }
    void attempt?.player?.destroy().catch(() => undefined);
  }
  useLayoutEffect(() => {
    const leaving = () => { stop(); setOpening(false); setImmersive(false); setState(s => ({ ...s, paused: true })); };
    window.addEventListener('pagehide', leaving);
    return () => { window.removeEventListener('pagehide', leaving); stop(); };
  }, [source, file]);
  useEffect(() => {
    if (!player) return;
    let lastSaved = performance.now(), wasPaused = player.state().paused;
    const timer = window.setInterval(() => {
      const current = player.state();
      setState(current);
      if (current.ended) {
        stop(current);
        setImmersive(false);
        return;
      }
      if ((!current.paused && performance.now() - lastSaved >= 10000) || wasPaused !== current.paused) {
        lastSaved = performance.now();
        void save(current).catch(() => setError(t('library:offlinePositionError')));
      }
      wasPaused = current.paused;
    }, 250);
    return () => clearInterval(timer);
  }, [player]);

  const { automatic } = useDevicePreferences();
  async function start() {
    if (active.current || !surface.current || !stage.current) return;
    preparePlaybackAudio();
    const attempt = { controller: new AbortController(), player: undefined as LibraryPlayer | undefined };
    active.current = attempt;
    const { signal } = attempt.controller;
    setOpening(true); setError('');
    if (automatic.value === 'true') enterOnPlay();
    try {
      let player: LibraryPlayer;
      if (file && prepared?.file === file) {
        player = await playFile(surface.current, stage.current, file, prepared.probe, signal,
          message => { if (!signal.aborted) setError(message); });
      } else if (!file && playback?.openOffline) {
        player = await playback.openOffline(item, signal, () => {
          if (!signal.aborted) { setError(t('library:playError')); stop(); setImmersive(false); }
        });
      } else throw new Error('missing');
      if (signal.aborted) { await player.destroy(); return; }
      attempt.player = player;
      if (file && position.current > 0) await player.seek(position.current);
      if (!signal.aborted) setState(player.state());
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof DOMException && reason.name === 'NotAllowedError' ? t('library:tapToPlay') : t('library:playError'));
        setImmersive(false);
        stop();
      }
    } finally { if (!signal.aborted || !active.current) setOpening(false); }
  }
  async function control(work: () => void | Promise<void>) {
    try { await work(); if (player && player === active.current?.player) setState(player.state()); }
    catch { setError(t('library:playError')); }
  }
  const native = !file && playback?.nativeSurface && (opening || !!player);
  const safeArea = hostSafeArea(player?.nativeDisplay?.safeAreaPixels);
  useWindowAppearance(native || immersive ? 'video' : undefined, immersive, useVideoDirection(player?.nativeDisplay?.displayAspect));
  const { toggle: full, enterOnPlay } = useVideoFullscreen(stage, player, immersive, setImmersive);
  const chapters = item.spoilerHidden ? undefined : item.chapters.length ? item.chapters : player?.chapters;
  const panels = player && <PlayerPanels stage={stage} wake={wake} title={item.title} chapters={chapters}
    exitImmersive={immersive ? full : undefined}
    exitPlayback={back} time={state.time} seek={state.seekable !== false && state.duration > 0
      ? seconds => void control(() => player.seek(seconds)) : undefined}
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
  return <section className="server-library">
    {!native && !player && <><button className="secondary" onClick={back}>{t('library:backToDownloads')}</button>
      <h1 dir="auto">{item.title}</h1></>}
    <section className={(native ? 'native-stage native-library-playback' : 'stage') + (inactive ? ' inactive' : '')}
      ref={stage} data-immersive={immersive || undefined} tabIndex={-1} aria-label={t('player:mediaPlayer')} style={safeArea}>
      <div className="surface" ref={surface} />
      {panels}
      {native && !player && <header className="native-header"><h1 dir="auto">{item.title}</h1>
        {opening && <button className="secondary" onClick={back}>{t('player:stop')}</button>}</header>}
      {opening && !player && !native && <PlaybackOpening cancel={back} />}
      {!opening && !player && !native && <button className="start play-disc" disabled={file ? prepared?.file !== file : !playback?.openOffline}
        aria-label={t(position.current > 0 ? 'library:resume' : 'player:start')} onClick={() => void start()}><Icon name="play" /></button>}
      {prompt && <SkipSegment prompt={prompt} />}
      {player && <Transport wake={wake} hide={player.nativeDisplay?.keepControlsVisible ? wake : hide} settings={item.playbackSettings} state={state} levels={player.levels} video={player.video} hidePreviews={item.spoilerHidden} chapters={chapters}
        onPip={player.pictureInPicture ? () => void player.pictureInPicture?.().catch(() => setError(t('library:outputError'))) : undefined}
        immersive={immersive} onToggle={() => void control(() => state.paused ? player.play() : player.pause())}
        onSeek={seconds => void control(() => player.seek(seconds))} onFull={full} onStop={back} />}
      {native && error && <p className="native-error" role="alert">{error}</p>}
    </section>
    {!native && error && <p className="error" role="alert">{error}</p>}
  </section>;
}
