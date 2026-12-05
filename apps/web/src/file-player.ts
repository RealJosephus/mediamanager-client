import { message as t } from '@mediamanager/i18n';
import { attachVideoTextTracks, openWebPlayback } from '@mediamanager/libmedia-custom/native-playback';
import type { LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import { createPlaybackPresentation } from '@mediamanager/libmedia-custom/playback-presentation';
import type { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import type { AssociatedAudioFile } from '@mediamanager/libmedia-custom/companion-audio';
import { openHybridPlayback } from '@mediamanager/libmedia-custom/hybrid-playback';

type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;
type HybridFactory = Parameters<typeof openHybridPlayback<File>>[0]['createPlayer'];
interface EnginePlayer extends ReturnType<HybridFactory> {
  load(file: File, options?: { externalSubtitles: { source: File; title: string; lang: string }[] }): Promise<void>;
  play(options?: { audio: boolean; video: boolean; subtitle: boolean; audioStreamId?: number }): Promise<void>;
  pause(): Promise<void>;
  seek(time: bigint): Promise<void>;
  destroy(): Promise<void>;
  getDuration(): bigint;
  readonly currentTime: bigint;
  on(event: string, handler: () => void): void;
  getSelectedSubtitleStreamId(): number;
  selectSubtitle(id: number): Promise<unknown>;
  setSubtitleEnable(enabled: boolean): Promise<void>;
  setSubtitleDelay(milliseconds: number): void;
  getSubtitleDelay(): number;
}
interface EngineConstructor {
  new(options: { container: HTMLElement; wasmBaseUrl: string } & Partial<Omit<Parameters<HybridFactory>[0], 'container'>>): EnginePlayer;
  Events: { ENDED: string; ERROR: string; PLAYED: string; PAUSED: string };
}
declare global { interface Window { AVPlayer?: EngineConstructor } }

declare const __MM_ENGINE_PATH__: string;
const engineBase = new URL(__MM_ENGINE_PATH__, document.baseURI);
let loading: Promise<EngineConstructor> | undefined;
function engine() {
  if (window.AVPlayer) return Promise.resolve(window.AVPlayer);
  return loading ??= new Promise<EngineConstructor>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL('avplayer/avplayer.js', engineBase).href;
    const failed = () => { loading = undefined; script.remove(); reject(Error(t('player:decoderUnavailable'))); };
    script.onload = () => window.AVPlayer ? resolve(window.AVPlayer) : failed();
    script.onerror = failed;
    document.head.append(script);
  });
}

export interface FilePlayback {
  captions?: { tracks: { id: number; label: string }[]; selected(): number; select(id: number): Promise<void>; delay(milliseconds: number): void | Promise<void> };
  systemFullscreen?(): Promise<boolean>;
  pictureInPicture?(): Promise<boolean>;
  audio?: {
    tracks: Awaited<ReturnType<typeof openHybridPlayback<File>>>['tracks'];
    selected(): number;
    select(id: number): Promise<void>;
    delay(milliseconds: number): void;
  };
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number): Promise<void>;
  setImmersive(value: boolean): void;
  state(): { time: number; duration: number; paused: boolean; ended: boolean };
  destroy(): Promise<void>;
}

function videoCaptions(video: HTMLVideoElement, signal: AbortSignal): FilePlayback['captions'] {
  const list = Array.from(video.textTracks).filter(t => t.kind === 'captions' || t.kind === 'subtitles');
  if (!list.length) return;
  const original = new WeakMap<TextTrackCue, [number, number]>();
  let seconds = 0;
  function apply(track: TextTrack) {
    for (const cue of Array.from(track.cues ?? [])) {
      let source = original.get(cue);
      if (!source) { source = [cue.startTime, cue.endTime]; original.set(cue, source); }
      const start = source[0] + seconds, end = source[1] + seconds;
      if (cue.endTime !== end) cue.endTime = end;
      if (cue.startTime !== start) cue.startTime = start;
    }
  }
  for (const element of video.querySelectorAll('track')) {
    element.addEventListener('load', () => { if (seconds) apply(element.track); }, { signal });
  }
  return { tracks: list.map((track, id) => ({ id, label: track.label || track.language || t('player:numberedTrack', { number: id + 1 }) })),
    selected: () => list.findIndex(track => track.mode === 'showing'),
    async select(id) { list.forEach((track, index) => {
      track.mode = index === id ? 'showing' : 'disabled';
      if (index === id) apply(track);
    }); },
    delay(milliseconds) {
      if (!Number.isFinite(milliseconds)) throw new RangeError(t('player:invalidSubtitleDelay'));
      if (milliseconds / 1000 === seconds) return;
      seconds = milliseconds / 1000;
      list.forEach(apply);
    } };
}

export async function playFile(surface: HTMLDivElement, stage: HTMLElement, file: File, probe: Probe, signal: AbortSignal,
  onError: (message: string) => void, companion?: AssociatedAudioFile<File>, captions: readonly LocalCaption[] = []): Promise<FilePlayback> {
  const textTracks = captions.map(c => ({ url: c.input.slice(0, c.input.size, 'text/vtt'), label: c.label, language: c.language }));
  if (companion) {
    const Engine = await engine();
    signal.throwIfAborted();
    const hybrid = await openHybridPlayback({ container: surface, presentationContainer: stage, video: file, audio: companion,
      metadata: { title: file.name }, createPlayer: options => new Engine({ ...options, wasmBaseUrl: engineBase.href.replace(/\/$/, '') }) });
    const abort = () => { void destroy().catch(onError); };
    signal.addEventListener('abort', abort, { once: true });
    let releaseText: (() => void) | undefined;
    const destroy = async () => { signal.removeEventListener('abort', abort); releaseText?.(); await hybrid.destroy(); };
    try {
      signal.throwIfAborted();
      let selected = hybrid.tracks[0]!.id;
      await hybrid.play(selected);
      signal.throwIfAborted();
      const video = surface.querySelector('video')!;
      releaseText = attachVideoTextTracks(video, textTracks);
      return { destroy, captions: videoCaptions(video, signal), audio: { tracks: hybrid.tracks, selected: () => selected,
        async select(id) { await hybrid.selectAudio(id); selected = id; }, delay: hybrid.setAudioDelay },
        play: () => hybrid.play(selected), pause: hybrid.pause, seek: hybrid.seek, setImmersive: hybrid.setImmersive,
        state: () => ({ time: video.currentTime, duration: video.duration, paused: video.paused, ended: video.ended }) };
    } catch (error) { await destroy(); throw error; }
  }
  const url = URL.createObjectURL(file);
  try {
    const selected = await openWebPlayback({ container: surface, presentationContainer: stage, signal,
      native: probe && { ...probe, url, metadata: { title: file.name }, textTracks },
      openEngine: async () => {
        const Engine = await engine();
        signal.throwIfAborted();
        const host = document.createElement('div');
        host.className = 'engine-surface';
        surface.append(host);
        const player = new Engine({ container: host, wasmBaseUrl: engineBase.href.replace(/\/$/, '') });
        let paused = true, ended = false, closing: Promise<void> | undefined;
        const presentation = createPlaybackPresentation(stage, {
          play: () => player.play(), pause: () => player.pause(), seek: t => player.seek(BigInt(Math.round(t * 1000))),
          position: () => Number(player.currentTime) / 1000, duration: () => Number(player.getDuration()) / 1000,
        }, { title: file.name });
        const destroy = () => closing ??= (async () => {
          presentation.destroy();
          try { await player.destroy(); } finally { host.remove(); }
        })();
        try {
          player.on(Engine.Events.PLAYED, () => { ended = false; paused = false; presentation.setPlaying(true); });
          player.on(Engine.Events.PAUSED, () => { paused = true; presentation.setPlaying(false); });
          player.on(Engine.Events.ENDED, () => { ended = true; paused = true; presentation.setPlaying(false); });
          player.on(Engine.Events.ERROR, () => { if (!signal.aborted) onError(t('player:decoderFailed')); });
          await player.load(file, { externalSubtitles: captions.map(c => ({ source: c.input, title: c.label, lang: c.language })) });
          signal.throwIfAborted();
          presentation.activate();
          await player.play();
          signal.throwIfAborted();
          const subtitles = player.getStreams().filter(s => s.mediaType === 'Subtitle');
          let enabled = true;
          const choices: FilePlayback['captions'] = !subtitles.length ? undefined : {
            tracks: subtitles.map(s => ({ id: s.id, label: String(s.metadata.title ?? s.metadata.language ?? (t('player:numberedTrack', { number: s.id + 1 }))) })),
            selected: () => enabled ? player.getSelectedSubtitleStreamId() : -1,
            async delay(milliseconds) {
              if (!Number.isFinite(milliseconds)) throw new RangeError(t('player:invalidSubtitleDelay'));
              const next = Math.round(milliseconds);
              if (next === player.getSubtitleDelay()) return;
              player.setSubtitleDelay(next);
              if (enabled) await player.setSubtitleEnable(true);
            },
            async select(id) {
              if (id !== -1 && player.getSelectedSubtitleStreamId() !== id) await player.selectSubtitle(id);
              enabled = id !== -1; await player.setSubtitleEnable(enabled);
            } };
          return { destroy, captions: choices, play: () => player.play(), pause: () => player.pause(), setImmersive: presentation.setImmersive,
            seek: (t: number) => player.seek(BigInt(Math.round(t * 1000))),
            state: () => ({ time: Number(player.currentTime) / 1000, duration: Number(player.getDuration()) / 1000, paused, ended }) };
        } catch (error) { await destroy(); throw error; }
      } });
    const session: FilePlayback = selected.route === 'engine' ? selected.session : {
      captions: videoCaptions(selected.video, signal),
      play: () => selected.video.play(), pause: async () => selected.video.pause(), seek: async t => { selected.video.currentTime = t; },
      state: () => ({ time: selected.video.currentTime, duration: selected.video.duration, paused: selected.video.paused, ended: selected.video.ended }),
      setImmersive: selected.setImmersive, destroy: async () => selected.destroy(),
      systemFullscreen: selected.supportsSystemFullscreen ? selected.systemFullscreen : undefined,
      pictureInPicture: selected.supportsPictureInPicture ? selected.pictureInPicture : undefined,
    };
    if (signal.aborted) { await session.destroy(); signal.throwIfAborted(); }
    return { ...session, async destroy() { try { await session.destroy(); } finally { URL.revokeObjectURL(url); } } };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}
