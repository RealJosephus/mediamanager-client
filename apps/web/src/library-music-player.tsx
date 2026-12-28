import { sleepLabel, sleepPresets, type SleepPreset, type QueuedTrack, type useMusicLibrary } from '@mediamanager/app-state/music';
import { musicGainDb, musicTrackClock, type MusicClock, type useMusicListening, type useReceiverListening } from '@mediamanager/app-state/music-playback';
import { applySoundCommand, type LevelController } from '@mediamanager/app-state/playback-levels';
import { formatWallClockTime } from '@mediamanager/i18n';
import { chapterIndexAt, chapterName, chapterOption, useSegmentSkip } from '@mediamanager/app-state/timeline';
import { useMessages } from '@mediamanager/i18n/react';
import { boundedBody, discardMedia, fetchMediaResponse } from '@mediamanager/libmedia-custom/media-range';
import { inspectBookChapters } from '@mediamanager/libmedia-custom/local-media';
import { createPlaybackPresentation } from '@mediamanager/libmedia-custom/playback-presentation';
import { useEffect, useRef, useState } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { canSchedule, scheduledMusic } from './scheduled-music';
import { musicLevels } from './music-levels';
import { browserLevels } from './browser-levels';
import { PlaybackQuality } from './playback-quality';
import { MusicLyrics } from './library-music-lyrics';
import { PlaybackFilterControls } from './playback-filter-controls';
import { browserPlaybackFilters } from './playback-filter-target';
import { shaderLifetime } from './video-shader-target';
import type { FilterTarget } from '@mediamanager/host-core/playback-filters';
import { AnchoredPopover, ChoiceMenu, rangeFillStyle } from './selection-controls';
import { IconButton } from './library-heading';
import { MediaImage } from './media-image';
import { useMusicSeek } from './music-seek';
import { MiniPlayer } from './music-mini-player';
import { SkipSegment } from './skip-segment';
import { Icon } from './transport';
import { InlineTransport } from './playback-buttons';
import { audioPanels } from '@mediamanager/app-state/player-controls';

const idle: MusicClock = { time: 0, duration: 0, paused: true, ended: false, seekable: false };
type Controls = { levels?: LevelController; beforeStop?(): Promise<void>; play(): Promise<void>; pause(): Promise<void>; seek(time: number): Promise<void> };

function MusicSeek({ time, duration, seek, chapters }: {
  time: number; duration: number; seek(time: number): void; chapters: NonNullable<QueuedTrack['track']['chapters']>;
}) {
  const { position, range, elapsed, total } = useMusicSeek(time, duration, seek, chapters);
  return <label className="mm-music-seek-row">
    <bdi>{elapsed}</bdi>
    <input type="range" {...range} style={rangeFillStyle(position, 0, duration)} />
    <bdi>{total}</bdi>
  </label>;
}

type LocalListening = ReturnType<typeof useMusicListening>;
type RemoteListening = ReturnType<typeof useReceiverListening>;
export function LibraryMusicPlayer({ entry, library, remote, listening, playback, host, compact, restore, formatTime }: {
  host?: import('./library-host-port').LibraryHost;
  entry: QueuedTrack; playback?: LibraryPlaybackBackend; formatTime?(value: Date | number): string;
} & ({ library: ReturnType<typeof useMusicLibrary>; listening: LocalListening; compact: boolean; restore(): void; remote?: undefined }
  | { remote: RemoteListening; listening: RemoteListening; library?: undefined; compact?: false; restore?: undefined })) {
  const t = useMessages();
  const { output, failed, reportError, retry } = listening.player;
  const queue = library?.controls;
  const clip = remote?.clip;
  const attached = library?.attached ?? true;
  const stop = library ? library.stop : remote.stop;
  const previous = library?.previous ? () => library.controls.step(entry.key, -1) : remote?.previous;
  const next = library?.next ? () => library.controls.step(entry.key, 1) : remote?.next;
  const audio = useRef<HTMLAudioElement>(null), surface = useRef<HTMLDivElement>(null), frame = useRef<HTMLElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null), wasCompact = useRef(compact);
  const settings = useRef<HTMLButtonElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    if (compact) setSettingsOpen(false);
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
    void inspectBookChapters(output.stream.url, controller.signal, output.stream.rangeHeaders).then(chapters => {
      if (!controller.signal.aborted && chapters?.length) setBook({ stream: output.stream.id, chapters });
    }).catch(() => undefined).finally(() => window.clearTimeout(timer));
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [entry, output, playback]);
  const [streaming, setStreaming] = useState<string>();
  const [filterTarget, setFilterTarget] = useState<FilterTarget>();
  const [clock, setClock] = useState<MusicClock & { streamId?: string }>(idle), [ready, setReady] = useState(false);
  const lastClock = useRef<MusicClock>(idle);
  useEffect(() => {
    lastClock.current = idle;
    setClock(idle); setReady(false); setFilterTarget(undefined);
    if (!output) return;
    const { stream, startTime, failed, paused: startPaused } = output;
    const restore = clip?.receiver.savedSound();
    const controller = new AbortController(), { signal } = controller;
    const element = audio.current;
    function sample(state: MusicClock, seeked = false) {
      if (signal.aborted) return;
      const current = audible.current;
      if (!current.output || current.output.decoderId !== output?.decoderId) return;
      const trackClock = musicTrackClock(state, current.output.stream, current.entry.track.duration);
      lastClock.current = trackClock;
      setClock({ ...trackClock, streamId: current.output.stream.id });
      current.output.observe(trackClock, seeked);
    }

    if (playback && surface.current && frame.current) {
      const container = surface.current, stage = frame.current;
      const opening = nativeCleanup.current.then(async () => {
        if (signal.aborted) return;
        return playback.open(container, stage, { ...stream, title: entry.track.title, startTime, startPaused: startPaused || !!restore, musicGainDb: musicGainDb(entry.track) }, signal,
          reason => { if (!signal.aborted) audible.current.output?.failed(reason); });
      });
      let timer: number | undefined;
      void opening.then(async player => {
        if (!player || signal.aborted) return;
        if (restore) {
          await player.levels?.update(restore);
          if (signal.aborted) return;
          if (!startPaused && player.state().paused) await player.play();
          if (signal.aborted) return;
        }
        clip?.updateLevels(player.levels?.saved());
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
          levels: player.levels,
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
      }).catch(reason => { if (!signal.aborted) failed(reason); });
      return () => {
        controller.abort();
        window.clearInterval(timer);
        controls.current = undefined;
        nativeCleanup.current = opening.then(player => player?.destroy()).catch(() => undefined);
      };
    }
    if (!element || !frame.current) return;
    if (library?.next && streaming !== output.decoderId && canSchedule(entry, output)) {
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
    // The ReplayGain graph owns the media element. A second source node
    // would disconnect its output on browsers without independent volume.
    const sound = clip && browserLevels({ element, hasAudio: true, canChangeSpeed: false, signal, allowGain: false });
    const transport: Controls = { play, levels: sound, async pause() {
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
      if (restore) await sound?.update(restore);
      if (signal.aborted) return;
      clip?.updateLevels(sound?.saved());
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
          const response = await fetchMediaResponse(fetch, stream.url, { credentials: 'omit', signal: window.signal, redirect: 'error' });
          if (response.status >= 400) {
            discardMedia(response);
            if (!signal.aborted) failed({ status: response.status });
            return;
          }
          if (response.status !== 200 || !response.headers.get('Content-Type')?.startsWith('audio/')) {
            discardMedia(response);
          } else {
            const bytes = await boundedBody(response, 2 * 1024 * 1024, undefined, window.signal);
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
  }, [output?.decoderId, playback, streaming, clip]);

  useEffect(() => {
    if (!clip || !output || !ready || !controls.current) return;
    const player = controls.current;
    const current = () => player === controls.current && output === audible.current.output;
    const report = () => { if (current()) clip.updateLevels(player.levels?.saved()); };
    const unsubscribe = player.levels?.subscribe(report);
    const detach = clip.attach({
      async apply(command) {
        if (!current()) return;
        const state = lastClock.current;
        if (command.type === 'pause' || command.type === 'resume' || command.type === 'toggle') {
          if (command.type === 'pause' || command.type === 'toggle' && !state.paused) await player.pause();
          else await player.play();
        } else if (command.type === 'seek' || command.type === 'seek-relative' ||
            command.type === 'rewind' || command.type === 'fast-forward') {
          const end = state.duration > 0 && Number.isFinite(state.duration) ? state.duration : entry.track.duration;
          const delta = command.type === 'seek-relative' ? command.offset : command.type === 'rewind' ? -15 : 30;
          const target = command.type === 'seek' ? command.position : Math.max(0, Math.min(end, state.time + delta));
          if (!(end > 0) || !Number.isFinite(target) || target < 0 || target > end) throw Error('unavailable');
          if (output.reposition) output.reposition(target);
          else await player.seek(target);
        } else if (command.type === 'audio-track' || command.type === 'subtitle-track' || !player.levels) {
          throw Error('unavailable');
        } else await applySoundCommand(player.levels, command);
      },
    });
    report();
    return () => { unsubscribe?.(); detach(); };
  }, [clip, output, ready, entry]);

  useEffect(() => {
    if (!queue) return;
    window.addEventListener('pagehide', queue.suspend);
    const checkpoint = () => { if (document.hidden) queue.flush(); else queue.checkSleep(); };
    document.addEventListener('visibilitychange', checkpoint);
    return () => {
      window.removeEventListener('pagehide', queue.suspend);
      document.removeEventListener('visibilitychange', checkpoint);
    };
  }, [queue]);

  const time = ready && output ? clock.time : library ? library.position : remote.clip.position;
  const duration = ready && output && Number.isFinite(clock.duration) && clock.duration > 0 ? clock.duration : entry.track.duration;
  function command(run: (player: Controls) => Promise<void>) {
    if (controls.current && output) void run(controls.current).catch(output.failed);
  }
  const canSeek = !attached || (ready && output && (output.reposition || clock.seekable !== false));
  function seek(time: number) {
    const target = Math.max(0, duration > 0 ? Math.min(duration, time) : time);
    if (!attached) queue?.seekWhileSuspended(target);
    else if (output?.reposition) output.reposition(target);
    else command(player => player.seek(target));
  }
  // Gapless transitions retain the decoder. A final sample from the
  // predecessor must never trigger the successor's automatic skip.
  const prompts = attached && ready && canSeek && output && output.stream.id === clock.streamId
    ? output.stream.segments : undefined;
  const prompt = useSegmentSkip(entry.key, prompts, { ...clock, duration, seekable: !!canSeek },
    output?.stream.segmentSettings, seek);
  const chapters = entry.track.chapters?.length ? entry.track.chapters : book && book.stream === output?.stream.id ? book.chapters : [];
  const chapter = chapterIndexAt(chapters, time);
  const skips = entry.track.isAudiobook && canSeek && duration > 0;
  const stopButton = <IconButton icon="stop" label={t('player:stop')} onClick={stopAtClock} />;
  const hasOptions = attached || chapters.length > 0 || !!filterTarget;
  const optionsLabel = t('player:playbackSettings');
  const expandedTitle = (
    <div className="mm-listening-header">
      <span className="mm-listening-cover" aria-hidden="true">
        <MediaImage variant="micro" src={entry.track.posterUrl} fallback={<Icon name={entry.track.isAudiobook ? 'book-open' : 'music'} size={24} />} />
      </span>
      <div className="mm-listening-meta">
        <strong dir="auto" title={entry.track.title}>{entry.track.title}</strong>
        {entry.track.isAudiobook && chapter >= 0 ? <span className="mm-listening-sub" dir="auto">
          {chapterName(chapters[chapter]!, chapter, t)}
        </span> : (entry.track.artist || entry.track.albumTitle) && (
          <span className="mm-listening-sub" dir="auto">{[entry.track.artist, entry.track.albumTitle].filter(Boolean).join(' · ')}</span>
        )}
      </div>
      {skips && stopButton}
      {hasOptions && <IconButton ref={settings} icon="sliders" label={optionsLabel} aria-expanded={settingsOpen}
        aria-haspopup="dialog" onClick={() => setSettingsOpen(true)} />}
    </div>
  );
  const queueLabel = t('library:musicQueue') + ' (' + (library ? library.count : remote.clip.queue.entries.length) + ')';
  const playPaused = !attached || clock.paused;
  const toggle = attached && (!ready || !output) ? undefined : () => {
    if (!attached) queue?.select(entry.key);
    else command(player => clock.paused ? player.play() : player.pause());
  };
  const error = failed ? t(failed === 'playback-limit' ? 'library:playbackLimit' : 'player:playbackFailed')
    : reportError ? t('library:reportError') : undefined;
  return <section className={'music-player' + (compact ? ' compact' : '')} aria-label={t('player:mediaPlayer')} ref={frame}>
    {playback ? <div ref={surface} /> : <audio key={output?.decoderId} ref={audio} preload="metadata" />}
    {prompt && !settingsOpen && !error && <SkipSegment prompt={prompt} />}
    {compact && <MiniPlayer key={entry.key} track={entry.track} time={time} duration={duration} chapters={chapters} seek={canSeek ? seek : undefined}
      restoreButton={restoreButton} restore={restore} toggle={toggle} previous={previous} next={next} paused={playPaused}
      queue={{ icon: 'menu', label: queueLabel, run: listening.openQueue }} lyrics={entry.track.isAudiobook ? undefined : listening.openLyrics}
      stop={stopAtClock} error={error} retry={failed ? retry : undefined} />}
    {!compact && <div className="music-playing-title">{expandedTitle}</div>}
    {!compact && (error ? <p role="alert">{error}{failed && <> <button className="secondary" onClick={retry}>{t('common:retry')}</button></>}</p>
      : attached && (!output || !ready) && <p role="status" className="music-opening">{t('library:loading')}</p>)}
    <AnchoredPopover visible={settingsOpen && hasOptions && !compact} trigger={settings} align="end"
      title={optionsLabel} className="music-listening-options" onClose={() => setSettingsOpen(false)}>
      <div className="mm-settings-card">
        {output && <PlaybackQuality audioOnly options={output.stream.qualities} selected={output.stream.selectedQualityId}
          disabled={!ready} select={quality => output.selectQuality(quality.id)} />}
        {chapters.length > 0 && <fieldset aria-label={t('player:chapters')}>
          <ChoiceMenu<number> label={t('player:chapters')} disabled={!canSeek} value={chapter < 0 ? undefined : chapter}
            choices={chapters.map((item, index) => ({ value: index, label: chapterOption(item, index, t) }))}
            onChange={index => seek(chapters[index]!.start)} />
        </fieldset>}
        {library?.attached && queue && <fieldset aria-label={t(audioPanels.sleep.label)}>
          <ChoiceMenu<SleepPreset> label={t(audioPanels.sleep.label)} value={library.sleep?.preset ?? 0}
            valueSuffix={library.sleep?.until && <> · <time dateTime={new Date(library.sleep.until).toISOString()}>
              {(formatTime ?? formatWallClockTime)(library.sleep.until)}</time></>}
            choices={sleepPresets.map(value => ({ value, label: sleepLabel(value, t) }))} onChange={queue.setSleep} />
        </fieldset>}
        {filterTarget && <PlaybackFilterControls target={filterTarget} host={host} />}
      </div>
    </AnchoredPopover>
    {listening.readingLyrics && <MusicLyrics lyrics={listening.lyrics} time={time} seek={canSeek ? seek : undefined} />}
    {!compact && canSeek && duration > 0 && <MusicSeek key={entry.key} time={time} duration={duration} chapters={chapters} seek={seek} />}
    {!compact && <InlineTransport className="music-transport" state={{ time, duration, paused: playPaused, ended: false, seekable: !!skips }}
      back={15} forward={30} skip={seconds => seek(time + seconds)} toggle={() => toggle?.()} disabled={!toggle}
      before={<>{!skips && stopButton}
        <IconButton icon="previous" size={21} disabled={!previous} onClick={previous} label={t('library:previousTrack')} /></>}>
      <IconButton icon="next" size={21} disabled={!next} onClick={next} label={t('library:nextTrack')} />
      {listening.readingLyrics && (remote
        ? <IconButton icon="close" onClick={remote.closeLyrics} label={t('common:close')} />
        : <IconButton icon="menu" onClick={listening.openQueue} label={queueLabel} />)}
      {!entry.track.isAudiobook && !listening.readingLyrics && <IconButton icon="subtitles" onClick={listening.openLyrics} label={t('library:lyrics')} />}
    </InlineTransport>}
  </section>;
}
