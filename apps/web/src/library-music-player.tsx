import { sleepPresets, type SleepPreset, type QueuedTrack, type useMusicLibrary } from '@mediamanager/app-state/music';
import { musicGainDb, musicTrackClock, type MusicClock, type useMusicListening } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime, formatWallClockTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { boundedBody } from '@mediamanager/libmedia-custom/media-range';
import { inspectBookChapters } from '@mediamanager/libmedia-custom/local-media';
import { createPlaybackPresentation } from '@mediamanager/libmedia-custom/playback-presentation';
import { useEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { canSchedule, scheduledMusic } from './scheduled-music';
import { musicLevels } from './music-levels';
import { PlaybackQuality } from './playback-quality';
import { MusicLyrics } from './library-music-lyrics';
import { PlaybackFilterControls } from './playback-filter-controls';
import { browserPlaybackFilters } from './playback-filter-target';
import { shaderLifetime } from './video-shader-target';
import type { FilterTarget } from '@mediamanager/host-core/playback-filters';
import { ChoiceMenu, rangeFillStyle } from './selection-controls';
import { computeMiniPlayerArchPath } from './mini-player-arc';
import { Icon } from './transport';

const idle: MusicClock = { time: 0, duration: 0, paused: true, ended: false, seekable: false };
type Controls = { beforeStop?(): Promise<void>; play(): Promise<void>; pause(): Promise<void>; seek(time: number): Promise<void> };

export function LibraryMusicPlayer({ entry, library, listening, playback, host, compact, restore, formatTime }: {
  host?: import('./library-host-port').LibraryHost;
  entry: QueuedTrack; library: ReturnType<typeof useMusicLibrary>; listening: ReturnType<typeof useMusicListening>;
  playback?: LibraryPlaybackBackend; compact: boolean; restore(): void; formatTime?(value: Date | number): string;
}) {
  const t = useMessages();
  const { output, failed, reportError, retry } = listening.player;
  const { stop, controls: queue } = library;
  const previous = library.previous ? () => queue.step(entry.key, -1) : undefined;
  const next = library.next ? () => queue.step(entry.key, 1) : undefined;
  const audio = useRef<HTMLAudioElement>(null), surface = useRef<HTMLDivElement>(null), frame = useRef<HTMLElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null), wasCompact = useRef(compact);
  useEffect(() => {
    if (compact && !wasCompact.current) restoreButton.current?.focus({ preventScroll: true });
    wasCompact.current = compact;
  }, [compact]);
  const controls = useRef<Controls | undefined>(undefined), nativeCleanup = useRef(Promise.resolve());
  const audible = useRef({ entry, output });
  audible.current = { entry, output };
  function stopAtClock() {
    const player = controls.current;
    if (!player || !output) { stop(); return; }
    // A paused audio sink can report a different delay. Read the running
    // native clock before teardown instead of sampling a newly paused sink.
    const done = () => { if (audible.current.output === output && controls.current === player) stop(); };
    void (player.beforeStop?.() ?? player.pause()).then(done, done);
  }
  const actions = useRef({ previous, next, stop: stopAtClock });
  actions.current = { previous, next, stop: stopAtClock };
  const [book, setBook] = useState<{ stream: string; chapters: NonNullable<QueuedTrack['track']['chapters']> }>();
  useEffect(() => {
    if (playback || !entry.track.isAudiobook || entry.track.chapters?.length || !output
      || output.stream.playMethod !== 'DirectPlay' || output.stream.protectedContent) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);
    void inspectBookChapters(output.stream.url, controller.signal).then(chapters => {
      if (!controller.signal.aborted && chapters?.length) setBook({ stream: output.stream.id, chapters });
    }).catch(() => undefined).finally(() => window.clearTimeout(timer));
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [entry, output, playback]);
  const [streaming, setStreaming] = useState<string>();
  const [filterTarget, setFilterTarget] = useState<FilterTarget>();
  const [clock, setClock] = useState(idle), [ready, setReady] = useState(false);
  useEffect(() => {
    setClock(idle); setReady(false); setFilterTarget(undefined);
    if (!output) return;
    const { stream, startTime, failed, paused: startPaused } = output;
    const controller = new AbortController(), { signal } = controller;
    const element = audio.current;
    function sample(state: MusicClock, seeked = false) {
      if (signal.aborted) return;
      const current = audible.current;
      if (!current.output || current.output.decoderId !== output?.decoderId) return;
      const trackClock = musicTrackClock(state, current.output.stream, current.entry.track.duration);
      setClock(trackClock);
      current.output.observe(trackClock, seeked);
    }

    if (playback && surface.current && frame.current) {
      const container = surface.current, stage = frame.current;
      const opening = nativeCleanup.current.then(async () => {
        if (signal.aborted) return;
        return playback.open(container, stage, { ...stream, title: entry.track.title, startTime, startPaused, musicGainDb: musicGainDb(entry.track) }, signal,
          () => { if (!signal.aborted) audible.current.output?.failed(); });
      });
      let timer: number | undefined;
      void opening.then(player => {
        if (!player || signal.aborted) return;
        if (entry.track.isAudiobook && player.chapters?.length) setBook({ stream: stream.id, chapters: player.chapters });
        let pausedSeek: number | undefined;
        const refresh = (seeked = false) => {
          if (signal.aborted) return;
          setFilterTarget(audible.current.output?.stream.protectedContent ? undefined : player.filterTarget);
          const state = player.nativeDisplay ?? player.state();
          if (player.queueMusic && audible.current.output?.advance(state, player.queueMusic)) return;
          if (!state.paused || state.ended) pausedSeek = undefined;
          // A paused native audio clock can still include the output queue's delay.
          sample(pausedSeek === undefined ? state : { ...state, time: pausedSeek }, seeked);
        };
        controls.current = {
          beforeStop: player.sampleMusicClock && (async () => { await player.sampleMusicClock!(); refresh(); }),
          async play() { await player.play(); refresh(); },
          async pause() { await player.pause(); refresh(); },
          async seek(time) {
            await player.seek(time);
            if (player.state().paused) pausedSeek = time;
            refresh(true);
          },
        };
        setReady(true);
        refresh();
        if ('onClock' in player && typeof player.onClock === 'function') player.onClock(() => refresh());
        else timer = window.setInterval(refresh, 250);
      }, () => { if (!signal.aborted) failed(); });
      return () => {
        controller.abort();
        window.clearInterval(timer);
        controls.current = undefined;
        nativeCleanup.current = opening.then(player => player?.destroy()).catch(() => undefined);
      };
    }
    if (!element || !frame.current) return;
    if (library.next && streaming !== output.decoderId && canSchedule(entry, output)) {
      const stage = frame.current;
      let presentation: ReturnType<typeof createPlaybackPresentation> | undefined;
      let route: AbortController | undefined;
      void scheduledMusic(entry, output, signal).then(player => {
        if (signal.aborted) return;
        controls.current = player;
        setReady(true);
        let active: number | undefined;
        player.listen((state, seeked) => {
          const current = audible.current;
          if (!current.output || signal.aborted || current.output.decoderId !== output.decoderId
            || current.output.advance(state, player.enqueue)) return;
          if (active !== state.trackRevision) {
            active = state.trackRevision;
            presentation?.destroy();
            const { title, artist, albumTitle } = current.entry.track;
            presentation = createPlaybackPresentation(stage, { ...player,
              previousTrack: () => actions.current.previous?.(), nextTrack: () => actions.current.next?.(), stop: () => actions.current.stop(),
            }, { title, artist, album: albumTitle });
            presentation.activate();
            route?.abort();
            route = new AbortController();
            setFilterTarget(browserPlaybackFilters({ pcm: () => player.pcm, lifetime: route.signal }));
          }
          presentation?.setPlaying(!state.paused && !state.ended);
          sample(state, seeked);
        });
      }, () => { if (!signal.aborted) setStreaming(output.decoderId); });
      return () => {
        route?.abort();
        controller.abort();
        presentation?.destroy();
        controls.current = undefined;
      };
    }
    const gainDb = stream.protectedContent ? 0 : musicGainDb(entry.track);
    let levels: Awaited<ReturnType<typeof musicLevels>>;
    let tail: string | undefined;
    let playing = false, usedFallback = false, aligning = false, resume = !startPaused;
    let alignmentTimer: number | undefined;
    const recover = () => {
      if (!playing && levels && !levels.pcm && element.crossOrigin) {
        // A server can allow ordinary element playback while disallowing
        // origin-readable samples. Retire the graph before retrying.
        levels.close();
        levels = undefined;
        element.removeAttribute('crossorigin');
        load(element.src);
      } else if (!playing && !usedFallback && stream.fallbackUrl) {
        usedFallback = true;
        load(stream.fallbackUrl);
      } else failed();
    };
    const play = () => {
      if (aligning) { resume = true; return Promise.resolve(); }
      levels?.resume();
      const requested = element.src;
      return element.play().catch(error => {
        // After network negotiation, browsers may require a fresh press on Play.
        if (!signal.aborted && requested === element.src && error?.name !== 'NotAllowedError' && error?.name !== 'AbortError' && !element.error) recover();
      });
    };
    const offset = (stream.timelineStartMs ?? 0) / 1000;
    const transport: Controls = { play, async pause() {
      resume = false;
      element.pause();
      // The DOM pause event is queued. A quality change or close in the
      // same turn must already see the final clock and paused state.
      read();
    }, async seek(time) {
      if (output?.reposition) output.reposition(time);
      else element.currentTime = time;
    } };
    controls.current = transport;
    const presentation = createPlaybackPresentation(frame.current, { ...transport,
      position: () => element.currentTime + offset,
      duration: () => stream.playMethod === 'Transcode' && entry.track.duration > 0 ? entry.track.duration : element.duration + offset,
      playbackRate: () => element.playbackRate,
      previousTrack: () => actions.current.previous?.(), nextTrack: () => actions.current.next?.(), stop: () => actions.current.stop(),
    }, { title: entry.track.title, artist: entry.track.artist, album: entry.track.albumTitle });
    presentation.activate();
    const read = (seeked = false) => {
      if (aligning || element.readyState < HTMLMediaElement.HAVE_METADATA) return;
      const paused = !playing || element.paused;
      presentation.setPlaying(!paused && !element.ended);
      sample({ time: element.currentTime, duration: element.duration, paused, ended: element.ended, seekable: element.seekable.length > 0 }, seeked);
    };
    const updateFilters = () => setFilterTarget(browserPlaybackFilters({
      elementAudio: levels?.pcm ? undefined : element, pcm: levels?.pcm ? () => levels?.pcm : undefined,
      lifetime: shaderLifetime(frame.current!, signal, stream.protectedContent),
    }));
    element.addEventListener('loadedmetadata', () => { levels?.attach(); updateFilters(); }, { signal });
    element.addEventListener('playing', () => { playing = true; read(); }, { signal });
    for (const event of ['loadedmetadata', 'canplay', 'progress', 'timeupdate', 'pause', 'ended', 'durationchange']) {
      element.addEventListener(event, () => read(), { signal });
    }
    element.addEventListener('seeked', () => read(true), { signal });
    element.addEventListener('error', recover, { signal });
    function load(url: string) {
      if (!element) return;
      const media = element;
      window.clearTimeout(alignmentTimer);
      aligning = stream.playMethod === 'Transcode' && startTime > 0;
      media.preload = aligning ? 'auto' : 'metadata';
      media.src = url;
      if (!aligning) {
        if (startTime > 0) media.currentTime = startTime;
        setReady(true);
        if (resume) void play();
        return;
      }
      // A progressive MP3 has no range support. Setting currentTime before
      // its seekable range is known can silently reset it to zero.
      setReady(false);
      const deadline = performance.now() + 20000;
      function align() {
        if (signal.aborted) return;
        if (performance.now() >= deadline) { recover(); return; }
        if (!media.seeking && media.readyState >= HTMLMediaElement.HAVE_METADATA) {
          if (Math.abs(media.currentTime - startTime) < 0.01 && media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            aligning = false;
            read(true);
            setReady(true);
            if (resume) void play();
            return;
          }
          for (let i = 0; i < media.seekable.length; i++) {
            if (media.seekable.start(i) <= startTime && startTime <= media.seekable.end(i)) {
              if (Math.abs(media.currentTime - startTime) >= 0.01) media.currentTime = startTime;
              break;
            }
          }
        }
        alignmentTimer = window.setTimeout(align, 50);
      }
      alignmentTimer = window.setTimeout(align, 0);
    }
    async function start() {
      if (gainDb) {
        levels = await musicLevels(element!, gainDb, signal).catch(() => undefined);
        if (signal.aborted) return;
        if (levels) element!.crossOrigin = 'anonymous';
      }
      // A progressive encoder can return the final seconds without a
      // seekable range. Buffer only that short, bounded residual window.
      const duration = entry.track.duration - offset;
      if (!stream.protectedContent && stream.playMethod === 'Transcode' && startTime > 0
        && duration >= startTime && duration <= 20 && stream.contentType?.startsWith('audio/')) {
        const window = new AbortController();
        const abort = () => window.abort();
        signal.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 10000);
        try {
          const response = await fetch(stream.url, { credentials: 'omit', signal: window.signal, redirect: 'error' });
          if (response.status !== 200 || !response.headers.get('Content-Type')?.startsWith('audio/')) {
            await response.body?.cancel();
          } else {
            const bytes = await boundedBody(response, 2 * 1024 * 1024);
            signal.throwIfAborted();
            if (bytes.length) tail = URL.createObjectURL(new Blob([bytes], { type: stream.contentType }));
          }
        } catch { /* Retain native element delivery for origins without CORS. */ }
        finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
      }
      if (!signal.aborted) load(tail ?? stream.url);
    }
    void start().catch(() => { if (!signal.aborted) failed(); });
    return () => {
      controller.abort();
      window.clearTimeout(alignmentTimer);
      presentation.destroy();
      controls.current = undefined;
      element.pause();
      element.removeAttribute('src');
      element.load();
      if (tail) URL.revokeObjectURL(tail);
    };
  }, [output?.decoderId, playback, streaming]);

  useEffect(() => {
    window.addEventListener('pagehide', queue.suspend);
    const checkpoint = () => { if (document.hidden) queue.flush(); else queue.checkSleep(); };
    document.addEventListener('visibilitychange', checkpoint);
    return () => {
      window.removeEventListener('pagehide', queue.suspend);
      document.removeEventListener('visibilitychange', checkpoint);
    };
  }, [queue]);

  const time = ready && output ? clock.time : library.position;
  const duration = ready && output && Number.isFinite(clock.duration) && clock.duration > 0 ? clock.duration : entry.track.duration;
  function command(run: (player: Controls) => Promise<void>) {
    if (controls.current && output) void run(controls.current).catch(output.failed);
  }
  const canSeek = !library.attached || (ready && output && (output.reposition || clock.seekable !== false));
  function seek(time: number) {
    const target = Math.max(0, duration > 0 ? Math.min(duration, time) : time);
    if (!library.attached) queue.seekWhileSuspended(target);
    else if (output?.reposition) output.reposition(target);
    else command(player => player.seek(target));
  }
  const chapters = entry.track.chapters?.length ? entry.track.chapters : book && book.stream === output?.stream.id ? book.chapters : [];
  const chapter = chapters.reduce((chosen, item, index) => item.start <= time ? index : chosen, -1);
  const [pillWidth, setPillWidth] = useState(504);
  const [isRtl, setIsRtl] = useState(() => document.documentElement.dir === 'rtl');
  useEffect(() => {
    if (!compact || !frame.current) return;
    const pill = frame.current;
    const sync = () => {
      const measured = Math.round(pill.getBoundingClientRect().width) || pill.offsetWidth;
      if (measured > 0) setPillWidth(measured);
      setIsRtl(document.documentElement.dir === 'rtl');
    };
    sync();
    const resize = new ResizeObserver(sync);
    resize.observe(pill);
    const dirObserver = new MutationObserver(sync);
    dirObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dir'] });
    return () => { resize.disconnect(); dirObserver.disconnect(); };
  }, [compact]);
  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;
  const archPath = compact ? computeMiniPlayerArchPath(pillWidth, isRtl) : '';
  const compactSubtitle = [
    entry.track.artist,
    duration > 0 ? formatPlaybackTime(time) + ' / ' + formatPlaybackTime(duration) : formatPlaybackTime(time),
  ].filter(Boolean).join(' · ');
  const expandedTitle = (
    <div className="mm-listening-header">
      <span className="mm-listening-cover" aria-hidden="true">
        {entry.track.posterUrl ? <img src={entry.track.posterUrl} alt="" referrerPolicy="no-referrer" /> : <Icon name="music" size={24} />}
      </span>
      <div className="mm-listening-meta">
        <strong dir="auto">{entry.track.title}</strong>
        {(entry.track.artist || entry.track.albumTitle) && (
          <span className="mm-listening-sub" dir="auto">{[entry.track.artist, entry.track.albumTitle].filter(Boolean).join(' · ')}</span>
        )}
      </div>
    </div>
  );
  const queueLabel = t('library:musicQueue') + ' (' + library.count + ')';
  const playPaused = !library.attached || clock.paused;
  return <section className={'music-player' + (compact ? ' compact' : '')} aria-label={t('player:mediaPlayer')} ref={frame}
    onKeyDown={event => event.stopPropagation()}>
    {playback ? <div ref={surface} /> : <audio key={output?.decoderId} ref={audio} preload="metadata" />}
    {compact && <div className="mm-mini-player-progress" aria-hidden="true">
      <svg className="mm-mini-player-progress-svg" viewBox={`0 0 ${pillWidth} 58`}>
        <path className="mm-mini-player-arc-track" d={archPath} />
        <path className="mm-mini-player-arc-fill" d={archPath} pathLength={100} strokeDasharray={100}
          strokeDashoffset={(100 - progressPct).toFixed(2)} style={{ opacity: progressPct <= 0.2 ? 0 : 1 }} />
      </svg>
    </div>}
    {compact && canSeek && duration > 0 && <div className="mm-mini-player-scrub-hit" aria-hidden="true" onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const raw = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      seek((isRtl ? 1 - raw : raw) * duration);
    }} />}
    {compact ? <button className="music-playing-title mm-mini-player-lead" ref={restoreButton} onClick={restore} title={t('library:nowPlaying')}>
      <span className="mm-mini-player-cover" aria-hidden="true">
        {entry.track.posterUrl ? <img src={entry.track.posterUrl} alt="" referrerPolicy="no-referrer" /> : <Icon name="music" size={18} />}
      </span>
      <span className="mm-mini-player-meta">
        <strong className="mm-mini-player-title" dir="auto">{entry.track.title}</strong>
        {compactSubtitle && <span className="mm-mini-player-sub" dir="auto">{compactSubtitle}</span>}
      </span>
    </button>
      : <div className="music-playing-title">{expandedTitle}</div>}
    {failed ? <p role="alert">{t(failed === 'playback-limit' ? 'library:playbackLimit' : 'player:playbackFailed')}{' '}
      <button className="secondary" onClick={retry}>{t('common:retry')}</button></p>
      : library.attached && !output && !compact && <p role="status">{t('library:loading')}</p>}
    {filterTarget && <div hidden={compact}><PlaybackFilterControls target={filterTarget} host={host} /></div>}
    {!compact && <div className="music-listening-options">
      {output && <PlaybackQuality options={output.stream.qualities} selected={output.stream.selectedQualityId}
        disabled={!ready} select={quality => output.selectQuality(quality.id)} />}
      {chapters.length > 0 && <fieldset className="audio-options">
        <legend>{t('player:chapters')}</legend>
        <ChoiceMenu<number> label={t('player:chapters')} hideLabel disabled={!canSeek} value={chapter < 0 ? undefined : chapter}
          choices={chapters.map(({ start, title }, index) => ({ value: index,
            label: formatPlaybackTime(start) + ' · ' + (title || t('player:numberedChapter', { number: index + 1 })) }))}
          onChange={index => seek(chapters[index]!.start)} />
      </fieldset>}
      {library.attached && <fieldset className="audio-options">
        <legend>{t('library:sleepTimer')}</legend>
        <ChoiceMenu<SleepPreset> label={t('library:sleepTimer')} hideLabel value={library.sleep?.preset ?? 0}
          choices={sleepPresets.map(value => ({ value, label: value === 'track' ? t('library:sleepEndOfTrack')
            : value ? t('library:sleepMinutes', { minutes: value }) : t('common:off') }))} onChange={queue.setSleep} />
        {library.sleep?.until && <time dateTime={new Date(library.sleep.until).toISOString()}>
          {(formatTime ?? formatWallClockTime)(library.sleep.until)}</time>}
      </fieldset>}
    </div>}
    {listening.readingLyrics && <MusicLyrics lyrics={listening.lyrics} time={time} seek={canSeek ? seek : undefined} />}
    {!compact && canSeek && duration > 0 && <label className="mm-music-seek-row">
      <span>{t('player:seekPosition', { position: formatPlaybackTime(time), duration: formatPlaybackTime(duration) })}</span>
      <input type="range" min={0} max={duration} step="any" value={Math.min(duration, time)}
        style={rangeFillStyle(Math.min(duration, time), 0, duration)} aria-label={t('player:seek')}
        onChange={event => seek(Number(event.target.value))} />
    </label>}
    <div className={'library-nav' + (compact ? ' mm-mini-player-controls' : '')}>
      <button className={compact ? 'mm-mini-player-btn' : 'secondary'} disabled={!previous} onClick={previous} aria-label={t('library:previousTrack')}>
        {compact ? <Icon name="previous" size={16} /> : t('library:previousTrack')}</button>
      {!compact && entry.track.isAudiobook && canSeek && duration > 0 && (
        <button className="secondary" onClick={() => seek(time - 15)} aria-label={t('player:backSeconds', { value: 15 })}><bdi>−15s</bdi></button>
      )}
      <button className={compact ? 'primary mm-mini-player-btn mm-mini-player-btn--play' : 'primary'} disabled={library.attached && (!ready || !output)} onClick={() => {
        if (!library.attached) queue.select(entry.key);
        else command(player => clock.paused ? player.play() : player.pause());
      }} aria-label={t(playPaused ? 'common:play' : 'common:pause')}>
        {compact ? <Icon name={playPaused ? 'play' : 'pause'} size={17} /> : t(playPaused ? 'common:play' : 'common:pause')}
      </button>
      {!compact && entry.track.isAudiobook && canSeek && duration > 0 && (
        <button className="secondary" onClick={() => seek(time + 30)} aria-label={t('player:forwardSeconds', { value: 30 })}><bdi>+30s</bdi></button>
      )}
      <button className={compact ? 'mm-mini-player-btn' : 'secondary'} disabled={!next} onClick={next} aria-label={t('library:nextTrack')}>
        {compact ? <Icon name="next" size={16} /> : t('library:nextTrack')}</button>
      {!compact && <button className="secondary" onClick={stopAtClock}>{t('player:stop')}</button>}
      {(compact || listening.readingLyrics) && <button className={compact ? 'mm-mini-player-btn mm-mini-player-btn--pill' : 'secondary'}
        onClick={listening.openQueue} aria-label={queueLabel} title={queueLabel}>
        {compact ? <><Icon name="menu" size={15} /><span>{library.count}</span></> : queueLabel}</button>}
      {!entry.track.isAudiobook && !listening.readingLyrics && <button className={compact ? 'mm-mini-player-btn' : 'secondary'}
        onClick={listening.openLyrics} aria-label={t('library:lyrics')} title={t('library:lyrics')}>
        {compact ? <Icon name="subtitles" size={16} /> : t('library:lyrics')}</button>}
    </div>
    {reportError && <p role="alert">{t('library:reportError')}</p>}
  </section>;
}
