import type { QueuedTrack } from '@mediamanager/app-state/music';
import type { MusicClock, MusicOutput } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { createPlaybackPresentation } from '@mediamanager/libmedia-custom/playback-presentation';
import { useEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';

const idle: MusicClock = { time: 0, duration: 0, paused: true, ended: false };
type Controls = { play(): Promise<void>; pause(): Promise<void>; seek(time: number): Promise<void> };

export function LibraryMusicPlayer({ entry, output, playback, previous, next, stop, failed, reportError, retry }: {
  entry: QueuedTrack; output?: MusicOutput; playback?: LibraryPlaybackBackend;
  previous?: () => void; next?: () => void; stop(): void; failed?: boolean; reportError?: boolean; retry(): void;
}) {
  const t = useMessages();
  const audio = useRef<HTMLAudioElement>(null), surface = useRef<HTMLDivElement>(null), frame = useRef<HTMLElement>(null);
  const controls = useRef<Controls | undefined>(undefined), nativeCleanup = useRef(Promise.resolve());
  const actions = useRef({ previous, next, stop });
  actions.current = { previous, next, stop };
  const [clock, setClock] = useState(idle), [ready, setReady] = useState(false);
  useEffect(() => {
    setClock(idle); setReady(false);
    if (!output) return;
    const { stream, observe, failed } = output;
    const controller = new AbortController(), { signal } = controller;
    const element = audio.current;
    function sample(state: MusicClock, seeked = false) {
      if (signal.aborted) return;
      setClock(state);
      observe(state, seeked);
    }

    if (playback && surface.current && frame.current) {
      const container = surface.current, stage = frame.current;
      const opening = nativeCleanup.current.then(async () => {
        if (signal.aborted) return;
        return playback.open(container, stage, { ...stream, title: entry.track.title, startTime: 0 }, signal,
          () => { if (!signal.aborted) failed(); });
      });
      let timer: number | undefined;
      void opening.then(player => {
        if (!player || signal.aborted) return;
        controls.current = player;
        setReady(true); sample(player.state());
        timer = window.setInterval(() => sample(player.state()), 250);
      }, () => { if (!signal.aborted) failed(); });
      return () => {
        controller.abort();
        window.clearInterval(timer);
        controls.current = undefined;
        nativeCleanup.current = opening.then(player => player?.destroy()).catch(() => undefined);
      };
    }
    if (!element || !frame.current) return;
    let playing = false, usedFallback = false;
    const recover = () => {
      if (!playing && !usedFallback && stream.fallbackUrl) {
        usedFallback = true;
        element.src = stream.fallbackUrl;
        void play();
      } else failed();
    };
    const play = () => {
      const requested = element.src;
      return element.play().catch(error => {
        // After network negotiation, browsers may require a fresh press on Play.
        if (!signal.aborted && requested === element.src && error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') recover();
      });
    };
    const transport: Controls = { play, async pause() { element.pause(); }, async seek(time) { element.currentTime = time; } };
    controls.current = transport;
    const presentation = createPlaybackPresentation(frame.current, { ...transport,
      position: () => element.currentTime, duration: () => element.duration, playbackRate: () => element.playbackRate,
      previousTrack: () => actions.current.previous?.(), nextTrack: () => actions.current.next?.(), stop: () => actions.current.stop(),
    }, { title: entry.track.title, artist: entry.track.artist, album: entry.track.albumTitle });
    presentation.activate();
    const read = (seeked = false) => {
      if (!playing) return;
      presentation.setPlaying(!element.paused && !element.ended);
      sample({ time: element.currentTime, duration: element.duration, paused: element.paused, ended: element.ended }, seeked);
    };
    element.addEventListener('playing', () => { playing = true; read(); }, { signal });
    for (const event of ['timeupdate', 'pause', 'ended', 'durationchange']) element.addEventListener(event, () => read(), { signal });
    element.addEventListener('seeked', () => read(true), { signal });
    element.addEventListener('error', recover, { signal });
    element.src = stream.url;
    setReady(true);
    void play();
    return () => {
      controller.abort();
      presentation.destroy();
      controls.current = undefined;
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [output, entry, playback]);

  useEffect(() => {
    const leave = () => actions.current.stop();
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);

  const duration = Number.isFinite(clock.duration) && clock.duration > 0 ? clock.duration : entry.track.duration;
  function command(run: (player: Controls) => Promise<void>) {
    if (controls.current && output) void run(controls.current).catch(output.failed);
  }
  return <section className="music-player" aria-label={t('player:mediaPlayer')} ref={frame}>
    {playback ? <div ref={surface} /> : <audio ref={audio} preload="metadata" />}
    <strong dir="auto">{entry.track.title}</strong>{entry.track.artist && <span dir="auto"> · {entry.track.artist}</span>}
    {failed ? <p role="alert">{t('player:playbackFailed')} <button className="secondary" onClick={retry}>{t('common:retry')}</button></p>
      : !output && <p role="status">{t('library:loading')}</p>}
    <div className="library-nav">
      <button className="secondary" disabled={!previous} onClick={previous}>{t('library:previousTrack')}</button>
      <button className="primary" disabled={!ready || !output} onClick={() => command(player => clock.paused ? player.play() : player.pause())}>
        {t(clock.paused ? 'common:play' : 'common:pause')}
      </button>
      <button className="secondary" disabled={!next} onClick={next}>{t('library:nextTrack')}</button>
      <button className="secondary" onClick={stop}>{t('player:stop')}</button>
    </div>
    {ready && duration > 0 && <label>{t('player:seekPosition', { position: formatPlaybackTime(clock.time), duration: formatPlaybackTime(duration) })}
      <input type="range" min={0} max={duration} step="any" value={Math.min(duration, clock.time)} aria-label={t('player:seek')}
        onChange={event => command(player => player.seek(Number(event.target.value)))} />
    </label>}
    {reportError && <p role="alert">{t('library:reportError')}</p>}
  </section>;
}
