import { invoke } from '@tauri-apps/api/core';
import { mediaTrackLabel } from '@mediamanager/i18n';
import type { PlaybackTracks, TrackKind } from '../../tauri/playback/tracks';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type { PlaybackStatistics } from './playback-statistics';
import type { TransportState } from './transport';

export interface NativePlaybackStatus extends TransportState {
  title: string | null;
  trackRevision?: number;
  pictureInPictureAvailable?: boolean;
  keepControlsVisible?: boolean;
  safeAreaPixels?: { top: number; right: number; bottom: number; left: number };
}

export async function readNativeStatistics(): Promise<PlaybackStatistics> {
  const { output, ...details } = await invoke<Omit<PlaybackStatistics, 'pipeline'> & { output: string | null }>('playback_statistics');
  return { ...details, pipeline: output ? 'libmpv · ' + output : 'libmpv' };
}

function delay(signal: AbortSignal, milliseconds: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
    function abort() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', abort, { once: true });
  });
}

let nativeCommands = Promise.resolve();
// The native builds ship the FFmpeg demuxers and software decoders even when a title can use hardware decode.
const videoCodecs = 'h264 hevc av1 mpeg4 mpeg1video mpeg2video vp8 vp9 theora vc1 wmv1 wmv2 wmv3 msmpeg4v3 ffv1 huffyuv mjpeg prores dnxhd dvvideo h263 flv1'.split(' ');
const audioCodecs = 'aac ac3 eac3 ac4 dts truehd mlp alac flac mp2 mp3 opus vorbis wmav1 wmav2 wmapro wavpack ape pcm_s16le pcm_s16be pcm_s24le pcm_s24be pcm_s32le pcm_f32le pcm_bluray'.split(' ');
function runNative<T>(operation: () => Promise<T>): Promise<T> {
  const result = nativeCommands.then(operation);
  nativeCommands = result.then(() => undefined, () => undefined);
  return result;
}

export function stopNativePlayback() {
  return runNative(() => invoke<void>('stop'));
}

export const nativeLibraryPlayback: LibraryPlaybackBackend = {
  nativeSurface: true,
  supportedTypes: () => [],
  decoderAvailable: () => true,
  directVideoProfiles: [
    { extension: 'mkv', containers: ['mkv', 'matroska', 'webm'] },
    { extension: 'mp4', containers: ['mp4', 'm4v', 'mov', '3gp', 'mj2'] },
    { extension: 'ts', containers: ['ts', 'mpegts', 'm2ts', 'mts'] },
    { extension: 'mpg', containers: ['mpeg', 'mpg', 'vob'] },
    { extension: 'avi', containers: ['avi'] },
    { extension: 'wmv', containers: ['asf', 'wmv'] },
    { extension: 'flv', containers: ['flv'] },
    { extension: 'ogv', containers: ['ogg', 'ogv'] },
  ].map(profile => ({ ...profile, videoCodecs, audioCodecs })),
  async open(_surface, _stage, movie, signal, onError, onTrackError) {
    let status: NativePlaybackStatus = { title: movie.title, time: movie.startTime, duration: 0, paused: true, ended: false };
    let tracks: PlaybackTracks = { revision: 0, tracks: [] };
    let streamStripStats = movie.streamStripStats;
    let timer: number | undefined;
    let closed = false, fullscreen = false;
    const external = movie.externalSubtitles ?? [];
    const externalByNativeId = new Map<number, number>();
    let externalSelection: number | undefined;

    async function readStatus() {
      status = await invoke<NativePlaybackStatus>('playback_status');
      if (status.trackRevision && status.trackRevision !== tracks.revision) {
        tracks = await invoke<PlaybackTracks>('playback_tracks');
        externalByNativeId.clear();
        const subtitle = external.find(item => item.index === externalSelection);
        if (subtitle) await addSubtitle(subtitle).catch(() => onTrackError?.('subtitle'));
      }
    }
    async function open(url: string) {
      await invoke('open_network', { media: { url, title: movie.title, seconds: movie.startTime, paused: true } });
      const deadline = performance.now() + 20000;
      do {
        signal.throwIfAborted();
        await readStatus();
        if (status.trackRevision && status.trackRevision === tracks.revision) return;
        await delay(signal, 100);
      } while (performance.now() < deadline);
      throw new Error('Playback did not open');
    }
    function selected(kind: TrackKind) {
      return tracks.tracks.find(track => track.kind === kind && track.selected)?.id ?? -1;
    }
    async function setTrack(kind: TrackKind, id: number) {
      await invoke('select_playback_track', { revision: tracks.revision, kind, id });
      tracks = await invoke<PlaybackTracks>('playback_tracks');
    }
    async function addSubtitle(subtitle: (typeof external)[number]) {
      const id = await invoke<number>('load_remote_subtitle', { subtitle: {
        revision: tracks.revision, url: subtitle.url, title: subtitle.title ?? '', language: subtitle.language ?? '',
      } });
      externalByNativeId.set(id, subtitle.index);
      tracks = await invoke<PlaybackTracks>('playback_tracks');
    }
    function command(operation: () => Promise<void>) {
      return runNative(async () => {
        if (!closed && !signal.aborted) { await operation(); await readStatus(); }
      });
    }
    function poll() {
      timer = window.setTimeout(() => {
        void command(async () => {}).then(() => { if (!closed && !signal.aborted) poll(); }, () => {
          if (!closed && !signal.aborted) onError('playback');
        });
      }, 200);
    }
    try {
      await runNative(async () => {
        try { await open(movie.url); }
        catch (error) {
          if (!movie.fallbackUrl || signal.aborted) throw error;
          await invoke('stop');
          await open(movie.fallbackUrl);
          streamStripStats = { deliveryMode: 'server' };
        }
        if (movie.playMethod === 'DirectPlay' && movie.audioIndex !== undefined) {
          const audio = tracks.tracks.filter(track => track.kind === 'audio');
          const track = audio.find(track => track.sourceIndex === movie.audioIndex)
            ?? (audio.length === movie.audioIndices.length ? audio[movie.audioIndices.indexOf(movie.audioIndex)] : undefined);
          if (track && !track.selected) await setTrack('audio', track.id);
        }
        signal.throwIfAborted();
        await invoke('set_paused', { paused: false });
        await readStatus();
      });
    } catch (error) {
      await stopNativePlayback().catch(() => {});
      throw error;
    }

    const delayTrack = (kind: TrackKind, milliseconds: number) => command(() => invoke('playback_track_delay', { revision: tracks.revision, kind, milliseconds }));
    poll();
    return {
      get chapters() { return tracks.chapters; },
      get pictureInPicture() { return status.pictureInPictureAvailable ? async () => { await command(() => invoke('picture_in_picture')); return true; } : undefined; },
      get nativeDisplay() { return status; },
      async statistics() { return { ...await readNativeStatistics(), streamStripStats }; },
      get audio() {
        const entries = tracks.tracks.filter(track => track.kind === 'audio');
        if (!entries.length) return undefined;
        return {
          tracks: entries.map(track => ({ id: track.id, index: track.sourceIndex, title: track.title ?? undefined, language: track.language ?? undefined })),
          selected: () => selected('audio'),
          select: (id: number) => command(() => setTrack('audio', id)),
          delay: (milliseconds: number) => delayTrack('audio', milliseconds),
        };
      },
      get captions() {
        const embedded = tracks.tracks.filter(track => track.kind === 'subtitle' && !externalByNativeId.has(track.id));
        if (!embedded.length && !external.length) return undefined;
        return {
          tracks: [...embedded.map((track, ordinal) => ({ id: track.id, index: track.sourceIndex, label: mediaTrackLabel(track, ordinal + 1) })),
            ...external.map((track, ordinal) => ({ id: -2 - ordinal, index: track.index, label: mediaTrackLabel(track, embedded.length + ordinal + 1) }))],
          selected() {
            const id = selected('subtitle');
            const index = externalByNativeId.get(id);
            const ordinal = index === undefined ? -1 : external.findIndex(track => track.index === index);
            return ordinal < 0 ? id : -2 - ordinal;
          },
          select: (id: number) => command(async () => {
            if (id >= -1) { await setTrack('subtitle', id === -1 ? 0 : id); externalSelection = undefined; }
            else {
              const track = external[-2 - id];
              if (!track) throw new Error('Invalid subtitle track');
              await addSubtitle(track);
              externalSelection = track.index;
            }
          }),
          delay: (milliseconds: number) => delayTrack('subtitle', milliseconds),
        };
      },
      play: () => command(() => invoke('set_paused', { paused: false })),
      pause: () => command(() => invoke('set_paused', { paused: true })),
      seek: seconds => command(() => invoke('seek', { seconds })),
      setImmersive(enabled) {
        void command(async () => {
          await invoke('fullscreen', { enabled });
          fullscreen = enabled;
        }).catch(() => onTrackError?.('fullscreen'));
      },
      state: () => status,
      destroy() {
        if (closed) return Promise.resolve();
        closed = true;
        clearTimeout(timer);
        return runNative(async () => {
          try { if (fullscreen) await invoke('fullscreen', { enabled: false }); }
          finally { await invoke('stop'); }
        });
      },
    };
  },
};
