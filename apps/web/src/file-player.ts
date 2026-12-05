import { message as t } from '@mediamanager/i18n';
import { openWebPlayback } from '@mediamanager/libmedia-custom/native-playback';
import { createPlaybackPresentation } from '@mediamanager/libmedia-custom/playback-presentation';
import type { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import type { AssociatedAudioFile } from '@mediamanager/libmedia-custom/companion-audio';
import { openHybridPlayback } from '@mediamanager/libmedia-custom/hybrid-playback';

type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;
type HybridFactory = Parameters<typeof openHybridPlayback<File>>[0]['createPlayer'];
interface EnginePlayer extends ReturnType<HybridFactory> {
  load(file: File): Promise<void>;
  play(options?: { audio: boolean; video: boolean; subtitle: boolean; audioStreamId?: number }): Promise<void>;
  pause(): Promise<void>;
  seek(time: bigint): Promise<void>;
  destroy(): Promise<void>;
  getDuration(): bigint;
  readonly currentTime: bigint;
  on(event: string, handler: () => void): void;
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

export async function playFile(surface: HTMLDivElement, stage: HTMLElement, file: File, probe: Probe, signal: AbortSignal,
  onError: (message: string) => void, companion?: AssociatedAudioFile<File>): Promise<FilePlayback> {
  if (companion) {
    const Engine = await engine();
    signal.throwIfAborted();
    const hybrid = await openHybridPlayback({ container: surface, presentationContainer: stage, video: file, audio: companion,
      metadata: { title: file.name }, createPlayer: options => new Engine({ ...options, wasmBaseUrl: engineBase.href.replace(/\/$/, '') }) });
    const abort = () => { void hybrid.destroy().catch(onError); };
    signal.addEventListener('abort', abort, { once: true });
    const destroy = async () => { signal.removeEventListener('abort', abort); await hybrid.destroy(); };
    try {
      signal.throwIfAborted();
      let selected = hybrid.tracks[0]!.id;
      await hybrid.play(selected);
      signal.throwIfAborted();
      const video = surface.querySelector('video')!;
      return { destroy, audio: { tracks: hybrid.tracks, selected: () => selected,
        async select(id) { await hybrid.selectAudio(id); selected = id; }, delay: hybrid.setAudioDelay },
        play: () => hybrid.play(selected), pause: hybrid.pause, seek: hybrid.seek, setImmersive: hybrid.setImmersive,
        state: () => ({ time: video.currentTime, duration: video.duration, paused: video.paused, ended: video.ended }) };
    } catch (error) { await destroy(); throw error; }
  }
  const url = URL.createObjectURL(file);
  try {
    const selected = await openWebPlayback({ container: surface, presentationContainer: stage, signal,
      native: probe && { ...probe, url, metadata: { title: file.name } },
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
          await player.load(file);
          signal.throwIfAborted();
          presentation.activate();
          await player.play();
          signal.throwIfAborted();
          return { destroy, play: () => player.play(), pause: () => player.pause(), setImmersive: presentation.setImmersive,
            seek: (t: number) => player.seek(BigInt(Math.round(t * 1000))),
            state: () => ({ time: Number(player.currentTime) / 1000, duration: Number(player.getDuration()) / 1000, paused, ended }) };
        } catch (error) { await destroy(); throw error; }
      } });
    const session: FilePlayback = selected.route === 'engine' ? selected.session : {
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
