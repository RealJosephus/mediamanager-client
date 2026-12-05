import { openCompanionAudio, type AssociatedAudioFile, type CompanionPlayer } from './companion-audio.ts';
import { createPlaybackPresentation } from './playback-presentation.ts';

interface AudioOutputTimestamp {
  mediaTime: number;
  performanceTime: number;
}

export interface PresentationSample {
  videoTime: number;
  audioTime: number;
  driftMs: number;
  displayTime: number;
  callbackTime: number;
  submittedTime: number;
  presentedFrames: number;
  decodeSeconds: number | undefined;
  outputMediaTime: number;
  outputPerformanceTime: number;
  playbackRate: number;
  correctionSeek: number | undefined;
}

type VideoSurface = Pick<HTMLVideoElement, 'requestVideoFrameCallback' | 'cancelVideoFrameCallback' |
  'playbackRate' | 'paused' | 'seeking' | 'currentTime' | 'buffered'>;

/** Positive delay means that audio is heard after the corresponding video frame. */
export function synchronizeHybridVideo(video: VideoSurface, readAudio: () => AudioOutputTimestamp | null,
  observe?: (sample: PresentationSample) => void) {
  const normalRate = video.playbackRate;
  let delay = 0, average = 0, previousDisplay = -Infinity, previousSeek = -Infinity;
  let active = true;
  let callback = video.requestVideoFrameCallback(frame);

  function frame(now: number, metadata: VideoFrameCallbackMetadata) {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    const { expectedDisplayTime, mediaTime } = metadata;
    const audio = readAudio();
    if (!audio || video.paused || video.seeking || Math.abs(expectedDisplayTime - audio.performanceTime) > 250) {
      previousDisplay = -Infinity;
      if (video.playbackRate !== normalRate) video.playbackRate = normalRate;
      return;
    }
    const audioTime = audio.mediaTime + (expectedDisplayTime - audio.performanceTime) / 1000;
    const target = audioTime + delay;
    const drift = mediaTime - target;
    const elapsed = Math.max(0, expectedDisplayTime - previousDisplay);
    previousDisplay = expectedDisplayTime;
    average += (drift - average) * (1 - Math.exp(-elapsed / 60));

    let correctionSeek: number | undefined;
    const previousRate = video.playbackRate;
    if (Math.abs(drift) > 0.18 && now - previousSeek >= 350) {
      const currentTarget = Math.max(0, target + (now - expectedDisplayTime) / 1000);
      for (let i = 0; i < video.buffered.length; i++) {
        if (currentTarget >= video.buffered.start(i) && currentTarget < video.buffered.end(i)) {
          video.currentTime = currentTarget;
          correctionSeek = currentTarget;
          previousSeek = now;
          previousDisplay = -Infinity;
          break;
        }
      }
    }
    // The muted video can catch up aggressively after a discontinuity without changing the audio pitch.
    const correction = Math.abs(average) < 0.003 ? 0 : Math.max(-0.35, Math.min(0.35, average * 6));
    const rate = normalRate - correction;
    if (Math.abs(video.playbackRate - rate) > 0.001) video.playbackRate = rate;
    observe?.({ videoTime: mediaTime, audioTime, driftMs: drift * 1000, displayTime: expectedDisplayTime,
      callbackTime: now, submittedTime: metadata.presentationTime, presentedFrames: metadata.presentedFrames,
      decodeSeconds: metadata.processingDuration, outputMediaTime: audio.mediaTime,
      outputPerformanceTime: audio.performanceTime, playbackRate: previousRate, correctionSeek });
  }
  return {
    setAudioDelay(milliseconds: number) {
      if (!Number.isFinite(milliseconds)) throw new RangeError('Audio delay must be finite');
      delay = milliseconds / 1000;
      previousDisplay = -Infinity;
    },
    destroy() {
      if (!active) return;
      active = false;
      video.cancelVideoFrameCallback(callback);
      video.playbackRate = normalRate;
    },
  };
}

interface HybridPlayer<T> extends CompanionPlayer<T> {
  play(options?: { audio: boolean; video: boolean; subtitle: boolean; audioStreamId?: number }): Promise<unknown>;
  pause(): Promise<unknown>;
  seek(milliseconds: bigint): Promise<unknown>;
  isMSE(): boolean;
  getAudioOutputTimestamp(): AudioOutputTimestamp | null;
}

interface HybridOptions<T> {
  container: HTMLDivElement;
  presentationContainer?: HTMLElement;
  video: T;
  audio: AssociatedAudioFile<T>;
  createPlayer(options: { container: HTMLDivElement; checkUseMSE: () => boolean;
    enableAudioOutputClock?: boolean; enableAudioWorklet?: boolean; enableWebCodecs?: boolean }): HybridPlayer<T>;
  observe?: (sample: PresentationSample) => void;
  metadata?: MediaMetadataInit;
}

async function both(first: Promise<unknown>, second: Promise<unknown>) {
  const results = await Promise.allSettled([first, second]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** Owns the video-only native pipeline and a separately selectable audio-only pipeline. */
export async function openHybridPlayback<T>({ container, presentationContainer = container, video, audio, createPlayer, observe, metadata }: HybridOptions<T>) {
  const videoHost = container.ownerDocument.createElement('div');
  videoHost.style.cssText = 'width:100%;height:100%';
  const audioHost = container.ownerDocument.createElement('div');
  audioHost.hidden = true;
  container.append(videoHost, audioHost);
  let videoPlayer: HybridPlayer<T> | undefined;
  let audioSession: Awaited<ReturnType<typeof openCompanionAudio<T>>> | undefined;
  let sync: ReturnType<typeof synchronizeHybridVideo> | undefined;
  let presentation: ReturnType<typeof createPlaybackPresentation> | undefined, selectedId: number | undefined;
  let pending = Promise.resolve(), closing: Promise<void> | undefined;
  let delayMs = 0;
  let seeking = false, lastAudioTime: number | undefined;
  let seekBoundary: { midpoint: number; forward: boolean } | undefined;
  const destroy = () => closing ??= pending.then(async () => {
    presentation?.destroy();
    sync?.destroy();
    try { await both(videoPlayer?.destroy() ?? Promise.resolve(), audioSession?.destroy() ?? Promise.resolve()); }
    finally { videoHost.remove(); audioHost.remove(); }
  });
  const enqueue = (operation: () => Promise<void>) => {
    if (closing) return Promise.reject(new Error('Hybrid playback is closed'));
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
  try {
    const native = videoPlayer = createPlayer({ container: videoHost, checkUseMSE: () => true });
    const software = createPlayer({ container: audioHost, checkUseMSE: () => false,
      enableAudioWorklet: true, enableAudioOutputClock: true, enableWebCodecs: false });
    await both(native.load(video), openCompanionAudio(audio, software).then(session => { audioSession = session; }));
    const session = audioSession!;
    const readAudio = () => {
      if (seeking) return null;
      const stamp = software.getAudioOutputTimestamp();
      if (!stamp) return null;
      // Output devices can still be playing queued PCM from before the demuxer seek.
      if (seekBoundary && (seekBoundary.forward ? stamp.mediaTime < seekBoundary.midpoint : stamp.mediaTime > seekBoundary.midpoint)) {
        return null;
      }
      seekBoundary = undefined;
      lastAudioTime = stamp.mediaTime;
      return stamp;
    };
    const playback = {
      tracks: session.tracks,
      play(id: number) {
        return enqueue(async () => {
          if (!session.tracks.some(track => track.id === id)) throw new RangeError('Unknown companion audio track');
          presentation!.activate();
          try {
            await both(native.play({ video: true, audio: false, subtitle: false }), (async () => {
              const alreadyStarted = software.getSelectedAudioStreamId() !== -1;
              await session.select(id);
              if (alreadyStarted) await software.play();
            })());
          } catch (error) {
            presentation!.setPlaying(false);
            await both(native.pause(), software.pause());
            throw error;
          }
          if (!sync) {
            const surface = videoHost.querySelector('video');
            if (!surface || !native.isMSE() || !surface.requestVideoFrameCallback) {
              await both(native.pause(), software.pause());
              throw new Error('Native video presentation timing is unavailable');
            }
            sync = synchronizeHybridVideo(surface, readAudio, observe);
            sync.setAudioDelay(delayMs);
          }
          selectedId = id;
          presentation!.setPlaying(true);
        });
      },
      pause: () => enqueue(async () => {
        await both(native.pause(), software.pause());
        presentation!.setPlaying(false);
      }),
      selectAudio(id: number) {
        return enqueue(async () => {
          if (selectedId === undefined) throw new Error('Start playback before selecting a track');
          await session.select(id);
          selectedId = id;
        });
      },
      seek(seconds: number) {
        return enqueue(async () => {
          if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Invalid playback position');
          const audioMs = Math.max(0, Math.round(seconds * 1000 - delayMs));
          const target = audioMs / 1000;
          seeking = true;
          try {
            await both(native.seek(BigInt(Math.round(seconds * 1000))), software.seek(BigInt(audioMs)));
            if (lastAudioTime !== undefined && Math.abs(lastAudioTime - target) > 0.1) {
              seekBoundary = { midpoint: (lastAudioTime + target) / 2, forward: target > lastAudioTime };
            } else seekBoundary = undefined;
          } finally { seeking = false; }
        });
      },
      setAudioDelay(milliseconds: number) {
        if (!Number.isFinite(milliseconds)) throw new RangeError('Audio delay must be finite');
        sync?.setAudioDelay(milliseconds);
        delayMs = milliseconds;
      },
      setImmersive: (value: boolean) => presentation!.setImmersive(value),
      destroy,
    };
    presentation = createPlaybackPresentation(presentationContainer, {
      play: () => selectedId === undefined ? undefined : playback.play(selectedId),
      pause: playback.pause, seek: playback.seek,
      position: () => videoHost.querySelector('video')?.currentTime ?? 0,
      duration: () => videoHost.querySelector('video')?.duration ?? NaN,
    }, metadata);
    return playback;
  } catch (error) {
    await destroy();
    throw error;
  }
}
