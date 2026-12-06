import { useMessages } from '@mediamanager/i18n/react';
import { openWebPlayback } from '@mediamanager/libmedia-custom/native-playback';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { playbackTypes } from '../../../packages/plugins/source-mediamanager/catalog.mjs';
import type { openLibrarySource, LibraryMovie, LibraryStream } from './library-source';
import { Icon, Transport, useIdleControls } from './transport';

type Direct = Extract<Awaited<ReturnType<typeof openWebPlayback<never>>>, { route: 'native' }>;
interface Attempt { controller: AbortController; stream?: LibraryStream; direct?: Direct }
type PlayerError = 'library:unsupported' | 'library:playError' | 'library:reportError' | 'library:tapToPlay';
const idle = { time: 0, duration: 0, paused: true, ended: false };

export function LibraryMoviePlayer({ movie, source, release, disabled, onStopped }: {
  movie: LibraryMovie;
  source: ReturnType<typeof openLibrarySource>;
  release: RefObject<(() => Promise<void>) | null>;
  disabled: boolean;
  onStopped(): void;
}) {
  const t = useMessages(), surface = useRef<HTMLDivElement>(null);
  const attempt = useRef<Attempt | null>(null);
  const mounted = useRef(false);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'playing' | 'stopping'>('idle');
  const [state, setState] = useState(idle), [immersive, setImmersive] = useState(false);
  const [error, setError] = useState<PlayerError>();
  const { stage, inactive } = useIdleControls(phase === 'playing' && !state.paused ? movie.title : null);

  function stop(completedAt?: number) {
    const active = attempt.current;
    attempt.current = null;
    const video = active?.direct?.video;
    // Aborting releases the media element and resets its clock. Take the final sample first.
    const position = completedAt ?? video?.currentTime ?? movie.position, paused = video?.paused ?? true;
    active?.controller.abort();
    return active?.stream ? source.call('update', active.stream.id, 'stop', position, paused) : Promise.resolve();
  }
  useLayoutEffect(() => {
    mounted.current = true;
    release.current = () => { setPhase('idle'); setImmersive(false); return stop(); };
    const leaving = () => {
      void stop().catch(() => {});
      setPhase('idle'); setImmersive(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setImmersive(false); };
    window.addEventListener('pagehide', leaving);
    window.addEventListener('keydown', escape);
    return () => {
      mounted.current = false;
      release.current = null;
      window.removeEventListener('pagehide', leaving);
      window.removeEventListener('keydown', escape);
      void stop().catch(() => {});
    };
  }, [movie.id, source, release]);

  async function finish(completedAt?: number) {
    setPhase('stopping'); setImmersive(false);
    try { await stop(completedAt); if (mounted.current) onStopped(); }
    catch { if (mounted.current) setError('library:reportError'); }
    finally { if (mounted.current) setPhase('idle'); }
  }
  async function start() {
    const container = surface.current, frame = stage.current;
    if (!container || !frame || phase !== 'idle') return;
    const active: Attempt = attempt.current ?? { controller: new AbortController() };
    attempt.current = active;
    const signal = active.controller.signal;
    setPhase('opening'); setError(undefined);
    try {
      if (!active.stream) {
        const probe = document.createElement('video');
        active.stream = await source.call('prepare', movie.id, movie.position, playbackTypes.filter(type => probe.canPlayType(type) !== ''));
      }
      if (signal.aborted) return;
      const { id, url, contentType, hasAudio } = active.stream;
      const direct = await openWebPlayback({ container, presentationContainer: frame, signal,
        native: { url, contentType, hasAudio, startTime: movie.position, crossOrigin: 'anonymous', metadata: { title: movie.title } },
        openEngine: () => { throw new Error('unsupported'); },
      });
      if (signal.aborted || direct.route !== 'native') return;
      active.direct = direct;
      const { video } = direct;
      const options = { signal };
      const update = () => setState({ time: video.currentTime, duration: video.duration, paused: video.paused, ended: video.ended });
      const started = source.call('update', id, 'start', video.currentTime, video.paused);
      let lastCheck = performance.now(), sending = false, changed = false;
      function progress(immediate: boolean) {
        if (signal.aborted || video.ended) return;
        if (sending) { changed ||= immediate; return; }
        if (!immediate && performance.now() - lastCheck < 10000) return;
        sending = true; changed = false; lastCheck = performance.now();
        void source.call('update', id, 'progress', video.currentTime, video.paused)
          .catch(() => { if (!signal.aborted) setError('library:reportError'); })
          .finally(() => { sending = false; if (changed) progress(true); });
      }
      for (const event of ['timeupdate', 'durationchange', 'play', 'pause', 'seeked']) {
        video.addEventListener(event, () => { update(); progress(event === 'pause' || event === 'play' || event === 'seeked'); }, options);
      }
      video.addEventListener('ended', () => {
        // A completed stream can already have rewound its clock when WebKit dispatches ended.
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : movie.duration;
        void finish(duration > 0 ? duration : undefined);
      }, options);
      video.addEventListener('error', () => { setError('library:playError'); void finish(); }, options);
      await started;
      if (!signal.aborted) { update(); setPhase('playing'); }
    } catch (reason) {
      if (signal.aborted) return;
      // Some mobile browsers require another gesture after asynchronous server negotiation.
      if (reason instanceof DOMException && reason.name === 'NotAllowedError') setError('library:tapToPlay');
      else {
        setError(reason instanceof Error && reason.message === 'unsupported' ? 'library:unsupported' : 'library:playError');
        await stop().catch(() => {});
      }
      if (mounted.current) setPhase('idle');
    }
  }
  const direct = attempt.current?.direct;
  return <>
    <section className={'stage' + (inactive ? ' inactive' : '')} ref={stage} aria-label={t('player:mediaPlayer')}>
      <div className="surface" ref={surface} />
      {phase !== 'playing' ? <button className="start" disabled={disabled || phase !== 'idle'} onClick={() => void start()}
        aria-label={t(movie.position > 0 ? 'library:resume' : 'player:start')}><Icon name="play" /></button> :
        direct && <Transport state={state} video={direct.video} chapters={movie.chapters} immersive={immersive}
          onToggle={() => {
            if (direct.video.paused) void direct.video.play().catch(() => setError('library:playError'));
            else direct.video.pause();
          }} onSeek={seconds => { direct.video.currentTime = seconds; }}
          onFull={() => { direct.setImmersive(!immersive); setImmersive(!immersive); }} onStop={() => void finish()} />}
    </section>
    {error && <p role="alert" className="error">{t(error)}</p>}
  </>;
}
