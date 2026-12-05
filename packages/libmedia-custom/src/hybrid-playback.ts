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
  clockDriftMs: number;
  controlDriftMs: number;
  displayTime: number;
  callbackTime: number;
  submittedTime: number;
  presentedFrames: number;
  decodeSeconds: number | undefined;
  outputMediaTime: number;
  outputPerformanceTime: number;
  playbackRate: number;
  correctionSeek: number | undefined;
  missingClockFrames?: number;
}

type VideoSurface = Pick<HTMLVideoElement, 'requestVideoFrameCallback' | 'cancelVideoFrameCallback' |
  'playbackRate' | 'paused' | 'seeking' | 'currentTime' | 'buffered'>;

function sharedDrift(first: number, second: number) {
  if (first * second <= 0) return 0;
  return Math.abs(first) < Math.abs(second) ? first : second;
}

/** Positive delay means that audio is heard after the corresponding video frame. */
export function synchronizeHybridVideo(video: VideoSurface, readAudio: () => AudioOutputTimestamp | null,
  observe?: (sample: PresentationSample) => void) {
  const normalRate = video.playbackRate;
  let syncErrorMs: number | undefined;
  let delay = 0, average = 0, frameOffset = 0, previousDisplay = -Infinity, previousSeek = -Infinity, previousRateChange = -Infinity;
  let active = true;
  let missingClockFrames = 0;
  let previousAgreement = 0;
  let lastPictureTime = NaN, lastPictureCount = NaN, previousResidual = 0, pairedResidual = 0;
  let callback = video.requestVideoFrameCallback(frame);

  function frame(now: number, metadata: VideoFrameCallbackMetadata) {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    const { expectedDisplayTime, mediaTime } = metadata;
    const audio = readAudio();
    if (!audio || video.paused || video.seeking || Math.abs(expectedDisplayTime - audio.performanceTime) > 250) {
      syncErrorMs = undefined;
      missingClockFrames++;
      previousAgreement = 0;
      previousResidual = pairedResidual = 0;
      lastPictureTime = NaN;
      // One unavailable output timestamp should not undo a fine adjustment or restart the phase estimate.
      if (video.paused || video.seeking || expectedDisplayTime - previousDisplay > 100 || Math.abs(video.playbackRate - normalRate) > 0.03) {
        previousDisplay = -Infinity;
        if (video.playbackRate !== normalRate) video.playbackRate = normalRate;
      }
      return;
    }
    const audioTime = audio.mediaTime + (expectedDisplayTime - audio.performanceTime) / 1000;
    const target = audioTime + delay;
    const drift = mediaTime - target;
    syncErrorMs = drift * 1000;
    const elapsed = Math.max(0, expectedDisplayTime - previousDisplay);
    const previousRate = video.playbackRate;
    const videoClock = video.currentTime + previousRate * (expectedDisplayTime - now) / 1000;
    const clockDrift = videoClock - target;
    const offset = mediaTime - videoClock;
    // The media clock advances continuously. A repeated or dropped frame changes its presented PTS by whole frames.
    // Track the normal presentation offset slowly so that one late frame cannot accelerate an on-time clock.
    const continuous = Number.isFinite(offset) && Math.abs(offset) < 0.1;
    const pictures = metadata.presentedFrames - lastPictureCount;
    const pictureDuration = (mediaTime - lastPictureTime) / pictures;
    const residual = offset - frameOffset;
    // At high frame rates the compositor can hold a new presentation phase while the element clock stays on time.
    // Update the offset faster only after three advancing pictures independently show the same displacement.
    const consecutive = pictures > 0 && elapsed > 0 && elapsed <= 70 && pictureDuration >= 1 / 144 && pictureDuration <= 1 / 48;
    const currentResidual = consecutive && continuous && Math.abs(clockDrift) < 0.012 ? residual : 0;
    const pair = sharedDrift(previousResidual, currentResidual);
    const sustained = sharedDrift(pairedResidual, pair);
    previousResidual = currentResidual; pairedResidual = pair;
    lastPictureTime = mediaTime; lastPictureCount = metadata.presentedFrames;
    if (continuous && Number.isFinite(elapsed)) {
      frameOffset += residual * (1 - Math.exp(-elapsed / (Math.abs(sustained) >= 0.009 ? 80 : 650)));
    }
    const phaseError = continuous ? videoClock + frameOffset - target : drift;
    const restart = !Number.isFinite(previousDisplay);
    previousDisplay = expectedDisplayTime;
    average += (phaseError - average) * (1 - Math.exp(-elapsed / 60));

    // A display can skip a frame while the media clock stays on time. Respond early only to
    // the part of a phase step that both clocks report on two consecutive presentations.
    const agreement = continuous ? sharedDrift(clockDrift, drift) : 0;
    const confirmed = elapsed > 0 && elapsed <= 50 ? sharedDrift(previousAgreement, agreement) : 0;
    previousAgreement = agreement;
    const useConfirmed = Math.abs(confirmed) >= 0.012 && Math.sign(confirmed) * average < Math.abs(confirmed);
    const controlDrift = useConfirmed ? confirmed : average;

    let correctionSeek: number | undefined;
    if (Math.abs(drift) > 0.18 && Math.abs(phaseError) > 0.12 && now - previousSeek >= 350) {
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
    // Use fine corrections near lock and recover quickly from transport discontinuities.
    const error = Math.abs(controlDrift);
    const correction = error < 0.002 ? 0 : Math.sign(controlDrift) * Math.min(0.35, 2 * error + 5 * Math.max(0, error - 0.012));
    const rate = normalRate - correction;
    const interval = useConfirmed && Math.abs(previousRate - rate) >= 0.02 ? 32 : 80;
    if ((restart || now - previousRateChange >= interval) && Math.abs(previousRate - rate) > 0.002) {
      video.playbackRate = rate;
      previousRateChange = now;
    }
    observe?.({ videoTime: mediaTime, audioTime, driftMs: syncErrorMs, clockDriftMs: clockDrift * 1000,
      controlDriftMs: controlDrift * 1000, displayTime: expectedDisplayTime,
      callbackTime: now, submittedTime: metadata.presentationTime, presentedFrames: metadata.presentedFrames,
      decodeSeconds: metadata.processingDuration, outputMediaTime: audio.mediaTime,
      outputPerformanceTime: audio.performanceTime, playbackRate: previousRate, correctionSeek, missingClockFrames });
    missingClockFrames = 0;
  }
  return {
    getSyncErrorMs: () => syncErrorMs,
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
  play(options?: { audio: boolean; video: boolean; subtitle: boolean; audioStreamId?: number; preferMSE?: boolean }): Promise<unknown>;
  pause(): Promise<unknown>;
  seek(milliseconds: bigint): Promise<unknown>;
  getDuration(): bigint;
  isMSE(): boolean;
  getAudioOutputTimestamp(): AudioOutputTimestamp | null;
}

interface HybridOptions<T> {
  container: HTMLDivElement;
  presentationContainer?: HTMLElement;
  video: T;
  preparedVideo?: { host: HTMLDivElement; player: HybridPlayer<T>; subtitles: boolean };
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
export async function openHybridPlayback<T>({ container, presentationContainer = container, video, preparedVideo, audio, createPlayer, observe, metadata }: HybridOptions<T>) {
  const videoHost = preparedVideo?.host ?? container.ownerDocument.createElement('div');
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
  const mediaEvents = new AbortController();
  const destroy = () => closing ??= pending.then(async () => {
    mediaEvents.abort();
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
    const native = videoPlayer = preparedVideo?.player ?? createPlayer({ container: videoHost, checkUseMSE: () => true });
    const software = createPlayer({ container: audioHost, checkUseMSE: () => false,
      enableAudioWorklet: true, enableAudioOutputClock: true, enableWebCodecs: false });
    await both(preparedVideo ? Promise.resolve() : native.load(video, { formatOptions: { deferFontAttachments: true } }),
      openCompanionAudio(audio, software).then(session => { audioSession = session; }));
    const session = audioSession!;
    const containerDuration = Number(native.getDuration()) / 1000;
    const duration = () => {
      const elementDuration = videoHost.querySelector('video')?.duration;
      return elementDuration !== undefined && Number.isFinite(elementDuration) && elementDuration > 0
        ? elementDuration : containerDuration;
    };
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
    async function seekTracks(seconds: number) {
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
    }
    const playback = {
      tracks: session.tracks,
      getVideoStreams: () => native.getStreams(),
      duration,
      getSyncErrorMs: () => sync?.getSyncErrorMs(),
      play(id: number) {
        return enqueue(async () => {
          if (!session.tracks.some(track => track.id === id)) throw new RangeError('Unknown companion audio track');
          presentation!.activate();
          try {
            if (videoHost.querySelector('video')?.ended) await seekTracks(0);
            await both(native.play({ video: true, audio: false, subtitle: preparedVideo?.subtitles ?? false, preferMSE: true }), (async () => {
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
            surface.addEventListener('ended', () => {
              if (closing) return;
              void enqueue(async () => {
                if (!surface.ended) return;
                presentation!.setPlaying(false);
                await software.pause();
              }).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
            }, { signal: mediaEvents.signal });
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
      seek: (seconds: number) => enqueue(() => seekTracks(seconds)),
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
      duration,
    }, metadata);
    return playback;
  } catch (error) {
    await destroy();
    throw error;
  }
}
