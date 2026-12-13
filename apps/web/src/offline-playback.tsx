import { activeMediaSegment, skipSegmentLabel } from '@mediamanager/app-state/timeline';
import { useMessages } from '@mediamanager/i18n/react';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { playFile } from './file-player';
import type { LibraryPlayer, LibraryPlaybackBackend } from './library-movie-player';
import type { openLibrarySource } from './library-source';
import type { DownloadItem } from './offline-media';
import { StatisticsPanel } from './playback-statistics';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { VideoShaderControls } from './video-shader-controls';
import { AudioTracks, SubtitleTracks } from './playback-tracks';
import { Icon, PlaybackOutput, Transport, useIdleControls } from './transport';

export function OfflinePlayback({ file, item, source, playback, back }: {
  file?: File; playback?: LibraryPlaybackBackend; item: DownloadItem; source: ReturnType<typeof openLibrarySource>; back(): void;
}) {
  const t = useMessages();
  const surface = useRef<HTMLDivElement>(null);
  const active = useRef<{ controller: AbortController; player?: LibraryPlayer } | null>(null);
  const position = useRef(item.position);
  const [prepared, setPrepared] = useState<{ file: File; probe: Awaited<ReturnType<typeof inspectLocalMedia>> }>();
  const [state, setState] = useState({ time: item.position, duration: item.duration, paused: true, ended: false });
  const [opening, setOpening] = useState(false), [error, setError] = useState('');
  const [immersive, setImmersive] = useState(false);
  const [audioDelay, setAudioDelay] = useState(0), [subtitleDelay, setSubtitleDelay] = useState(0);
  const { stage, inactive, wake } = useIdleControls(!state.paused && !state.ended ? item.title : null);
  const player = active.current?.player;
  const segment = activeMediaSegment(item.segments, state.time, state.duration);
  useForegroundPlayback(opening || !!player);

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
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { active.current?.player?.setImmersive(false); setImmersive(false); }
    };
    window.addEventListener('pagehide', leaving);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pagehide', leaving); window.removeEventListener('keydown', escape); stop(); };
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

  async function start() {
    if (active.current || !surface.current || !stage.current) return;
    const attempt = { controller: new AbortController(), player: undefined as LibraryPlayer | undefined };
    active.current = attempt;
    const { signal } = attempt.controller;
    setOpening(true); setError('');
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
        stop();
      }
    } finally { if (!signal.aborted || !active.current) setOpening(false); }
  }
  async function control(work: () => void | Promise<void>) {
    try { await work(); if (player && player === active.current?.player) setState(player.state()); }
    catch { setError(t('library:playError')); }
  }
  const native = !file && playback?.nativeSurface && (opening || !!player);
  const scale = window.devicePixelRatio || 1, insets = player?.nativeDisplay?.safeAreaPixels;
  const safeArea = insets && {
    '--host-top': (insets.top / scale) + 'px', '--host-right': (insets.right / scale) + 'px',
    '--host-bottom': (insets.bottom / scale) + 'px', '--host-left': (insets.left / scale) + 'px',
  } as CSSProperties;
  const options = <>
    {player && <PlaybackOutput player={player} onError={() => setError(t('library:outputError'))} />}
    {player && <PlaybackFilterControls target={player.filterTarget} />}
    {player && <VideoShaderControls host={source.host} target={player.shaderTarget} scope={item.slotId} />}
    {player?.captions && <SubtitleTracks captions={player.captions} select={control} delay={subtitleDelay}
      onDelay={setSubtitleDelay} onError={() => setError(t('library:trackError'))} />}
    <AudioTracks audio={player?.audio} select={control} delay={audioDelay} onDelay={setAudioDelay} />
  </>;
  const panels = player && <>
    <StatisticsPanel read={player.statistics} source={t('library:downloads')} />
    <DanmakuPanel stage={stage} host={source.host} scope={item.slotId} media={file} maskSource={player.maskSource}
      fingerprint={{ title: item.title, fileName: file?.name, durationSeconds: state.duration }} clock={native ? state : () => player.state().time} />
  </>;
  return <section className="server-library">
    {!native && <><button className="secondary" onClick={back}>{t('library:backToDownloads')}</button>
      <h1 dir="auto">{item.title}</h1></>}
    <section className={(native ? 'native-stage native-library-playback' : 'stage') + (inactive ? ' inactive' : '')}
      ref={stage} tabIndex={-1} aria-label={t('player:mediaPlayer')} style={safeArea}>
      <div className="surface" ref={surface} />
      {native && <header className="native-header"><h1 dir="auto">{item.title}</h1>
        {opening && <button className="secondary" onClick={back}>{t('player:stop')}</button>}</header>}
      {!player && !native && <button className="start" disabled={opening || (file ? prepared?.file !== file : !playback?.openOffline)}
        aria-label={t(position.current > 0 ? 'library:resume' : 'player:start')} onClick={() => void start()}><Icon name="play" /></button>}
      {player && segment && <button className="skip-media-segment" type="button" onClick={event => {
        if (!event.detail) stage.current?.querySelector<HTMLInputElement>('.controls input[type="range"]')?.focus();
        void control(() => player.seek(Math.min(state.duration, segment.end)));
      }}>{segment.label || t(skipSegmentLabel[segment.kind])}</button>}
      {player && <Transport wake={wake} state={state} video={player.video} chapters={item.chapters.length ? item.chapters : player.chapters}
        immersive={immersive} onToggle={() => void control(() => state.paused ? player.play() : player.pause())}
        onSeek={seconds => void control(() => player.seek(seconds))} onFull={() => {
          player.setImmersive(!immersive); setImmersive(!immersive);
        }} onStop={back} />}
      {native ? <div className="native-statistics">{panels}{options}</div> : panels}
      {native && error && <p className="native-error" role="alert">{error}</p>}
    </section>
    {!native && options}
    {!native && error && <p className="error" role="alert">{error}</p>}
  </section>;
}
