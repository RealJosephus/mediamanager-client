import { decodedPcmOutput, openCompanionAudio, waitForMedia, type AssociatedAudioFile, type CompanionPlayer, type MediaLoadOptions } from './companion-audio.ts';
import { createPlaybackPresentation, type PresentationTransport } from './playback-presentation.ts';
import { engineChapters, type EngineChapter } from './chapters.ts';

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
  clockReadTime: number;
  elementTime: number;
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
  'playbackRate' | 'paused' | 'seeking' | 'currentTime' | 'buffered'> & {
    ownerDocument?: { defaultView: { performance: Pick<Performance, 'now'> } | null };
  };

function sharedDrift(first: number, second: number) {
  if (first * second <= 0) return 0;
  return Math.abs(first) < Math.abs(second) ? first : second;
}

/** Positive delay means that audio is heard after the corresponding video frame. */
export function synchronizeHybridVideo(video: VideoSurface, readAudio: () => AudioOutputTimestamp | null,
  observe?: (sample: PresentationSample) => void) {
  const normalRate = video.playbackRate;
  const timeline = video.ownerDocument?.defaultView?.performance;
  let syncErrorMs: number | undefined;
  let delay = 0, average = 0, frameOffset = 0, previousDisplay = -Infinity, previousSeek = -Infinity, previousRateChange = -Infinity;
  let active = true;
  let missingClockFrames = 0;
  let previousAgreement = 0;
  let highRateFrameDuration = 0;
  let lastPictureTime = NaN, lastPictureCount = NaN, previousResidual = 0, pairedResidual = 0;
  let lastDrift = NaN, growingIntervals = 0;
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
      lastDrift = NaN;
      growingIntervals = 0;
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
    // The rendering timestamp can precede this callback's actual media clock read by several refreshes.
    const clockReadTime = timeline?.now() ?? now;
    const elementTime = video.currentTime;
    const videoClock = elementTime + previousRate * (expectedDisplayTime - clockReadTime) / 1000;
    const clockDrift = videoClock - target;
    const offset = mediaTime - videoClock;
    // The media clock advances continuously. A repeated or dropped frame changes its presented PTS by whole frames.
    // Track the normal presentation offset slowly so that one late frame cannot accelerate an on-time clock.
    const continuous = Number.isFinite(offset) && Math.abs(offset) < 0.1;
    const pictures = metadata.presentedFrames - lastPictureCount;
    const pictureDuration = (mediaTime - lastPictureTime) / pictures;
    const agreement = continuous ? sharedDrift(clockDrift, drift) : 0;
    const phaseJump = mediaTime - lastPictureTime - elapsed / 1000;
    // A queued compositor can jump past the DAC when it drops pictures. Both clocks must confirm the new side.
    const crossed = highRateFrameDuration > 0 && pictures > 0 && elapsed > 0 && elapsed <= 70
      && drift * lastDrift < 0 && drift * average < 0 && Math.abs(lastDrift) >= highRateFrameDuration / 2
      && Math.sign(drift) * phaseJump >= highRateFrameDuration * 0.75 && Math.abs(agreement) >= highRateFrameDuration / 3;
    const residual = offset - frameOffset;
    // At high frame rates the compositor can hold a new presentation phase while the element clock stays on time.
    // Update the offset faster only after three advancing pictures independently show the same displacement.
    const consecutive = pictures > 0 && elapsed > 0 && elapsed <= 70 && pictureDuration >= 1 / 144 && pictureDuration <= 1 / 48;
    if (consecutive) highRateFrameDuration = pictureDuration;
    else if (pictures === 1 && pictureDuration > 1 / 32 && elapsed / 1000 > 1 / 32) highRateFrameDuration = 0;
    const currentResidual = consecutive && continuous && Math.abs(clockDrift) < 0.012 ? residual : 0;
    const pair = sharedDrift(previousResidual, currentResidual);
    const sustained = sharedDrift(pairedResidual, pair);
    previousResidual = currentResidual; pairedResidual = pair;
    lastPictureTime = mediaTime; lastPictureCount = metadata.presentedFrames;
    if (crossed) {
      frameOffset = agreement - clockDrift;
      average = agreement;
      previousRateChange = -Infinity;
    } else if (continuous && Number.isFinite(elapsed)) {
      frameOffset += residual * (1 - Math.exp(-elapsed / (Math.abs(sustained) >= 0.009 ? 80 : 650)));
    }
    // At high cadence a backed-up compositor can catch up by dropping several pictures at once.
    // Compensating its entire queue allows the element clock to run multiple frames away from the DAC.
    // At 60 Hz a picture can stay on time with the element half a frame ahead or behind.
    // Share that sub-frame offset between the two clocks so a skipped picture has room on either side.
    const sharedOffset = highRateFrameDuration && frameOffset * clockDrift < 0
      ? frameOffset - Math.sign(frameOffset) * Math.min(Math.abs(frameOffset) / 2, highRateFrameDuration / 4)
      : frameOffset;
    const clockOffset = highRateFrameDuration
      ? Math.max(-highRateFrameDuration, Math.min(highRateFrameDuration, sharedOffset)) : frameOffset;
    const phaseError = continuous ? clockDrift + clockOffset : drift;
    const restart = !Number.isFinite(previousDisplay);
    previousDisplay = expectedDisplayTime;
    average += (phaseError - average) * (1 - Math.exp(-elapsed / 60));

    // A display can skip a frame while the media clock stays on time. Respond early only to
    // the part of a phase step that both clocks report on two consecutive presentations.
    // A presented picture can stay nearly one refresh late while the element clock is already recovering.
    // Once the clock confirms the direction, correct two such pictures by their actual display error.
    const nearRefresh = highRateFrameDuration > 0 && Math.abs(drift) >= highRateFrameDuration * 2 / 3
      && Math.abs(drift) <= highRateFrameDuration && Math.abs(agreement) >= highRateFrameDuration / 3;
    const pictureAgreement = nearRefresh ? drift : agreement;
    let confirmed = elapsed > 0 && elapsed <= 50 ? sharedDrift(previousAgreement, pictureAgreement) : 0;
    previousAgreement = pictureAgreement;
    // A small refresh mismatch can accumulate while the continuous clock is still on time.
    // Require two small steps away from lock, excluding whole-picture skips and phase reversals.
    const growth = (drift - lastDrift) * Math.sign(drift) / pictures;
    const consecutiveDrift = consecutive ? sharedDrift(lastDrift, drift) : 0;
    growingIntervals = consecutive && drift * lastDrift > 0 && growth >= 0.00025 && growth <= pictureDuration / 5
      ? growingIntervals + 1 : 0;
    lastDrift = drift;
    if (growingIntervals >= 2 && Math.abs(clockDrift) <= pictureDuration / 3 && Math.abs(drift) >= pictureDuration / 2) {
      confirmed = Math.sign(drift) * Math.min(Math.abs(drift), pictureDuration);
    }
    const confirmationThreshold = highRateFrameDuration ? Math.min(0.012, highRateFrameDuration / 2) : 0.012;
    const useConfirmed = Math.abs(confirmed) >= confirmationThreshold && Math.sign(confirmed) * average < Math.abs(confirmed);
    const estimate = useConfirmed ? confirmed : average;
    // Two pictures can already be late while the element is a few milliseconds ahead.
    // Stop a fine adjustment in the wrong direction before it costs another refresh.
    const holdRate = consecutiveDrift * estimate < 0 && Math.abs(consecutiveDrift) >= highRateFrameDuration / 4
      && Math.abs(clockDrift) < highRateFrameDuration / 3 && Math.abs(estimate) < highRateFrameDuration / 2;
    const controlDrift = holdRate ? 0 : estimate;

    let correctionSeek: number | undefined;
    if (Math.abs(drift) > 0.18 && Math.abs(phaseError) > 0.12 && clockReadTime - previousSeek >= 350) {
      const currentTarget = Math.max(0, target + (clockReadTime - expectedDisplayTime) / 1000);
      for (let i = 0; i < video.buffered.length; i++) {
        if (currentTarget >= video.buffered.start(i) && currentTarget < video.buffered.end(i)) {
          video.currentTime = currentTarget;
          correctionSeek = currentTarget;
          previousSeek = clockReadTime;
          previousDisplay = -Infinity;
          break;
        }
      }
    }
    // Use fine corrections near lock and recover quickly from transport discontinuities.
    const error = Math.abs(controlDrift);
    const correction = error < 0.002 ? 0 : Math.sign(controlDrift) * Math.min(0.35, 2 * error + 5 * Math.max(0, error - 0.012));
    const rate = normalRate - correction;
    const interval = useConfirmed ? 32 : 80;
    const releaseTrim = holdRate && (previousRate - normalRate) * consecutiveDrift > 0;
    if ((restart || releaseTrim || clockReadTime - previousRateChange >= interval) && Math.abs(previousRate - rate) > 0.002) {
      video.playbackRate = rate;
      previousRateChange = clockReadTime;
    }
    observe?.({ videoTime: mediaTime, audioTime, driftMs: syncErrorMs, clockDriftMs: clockDrift * 1000,
      controlDriftMs: controlDrift * 1000, displayTime: expectedDisplayTime,
      callbackTime: now, clockReadTime, elementTime, submittedTime: metadata.presentationTime, presentedFrames: metadata.presentedFrames,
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
  getChapters?(): readonly EngineChapter[];
  isMSE(): boolean;
  getAudioOutputTimestamp(): AudioOutputTimestamp | null;
}

interface HybridOptions<T> {
  groupTransport?: PresentationTransport;
  container: HTMLDivElement;
  presentationContainer?: HTMLElement;
  video: T;
  preparedVideo?: { host: HTMLDivElement; player: HybridPlayer<T>; subtitles: boolean };
  audio: AssociatedAudioFile<T>;
  loadOptions?: MediaLoadOptions;
  signal?: AbortSignal;
  createPlayer(options: { container: HTMLDivElement; checkUseMSE: () => boolean;
    enableAudioOutputClock?: boolean; enableAudioWorklet?: boolean; enableWebCodecs?: boolean }): HybridPlayer<T>;
  observe?: (sample: PresentationSample) => void;
  metadata?: MediaMetadataInit;
}

async function both(first: Promise<unknown>, second: Promise<unknown>) {
  const results = await Promise.allSettled([first, second]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

export class HybridPlaybackClosedError extends Error {
  constructor() {
    super('Hybrid playback is closed');
    this.name = 'HybridPlaybackClosedError';
  }
}

/** Owns the video-only native pipeline and a separately selectable audio-only pipeline. */
export async function openHybridPlayback<T>({ container, presentationContainer = container, video, preparedVideo, audio, loadOptions, signal, createPlayer, observe, metadata, groupTransport }: HybridOptions<T>) {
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
    if (closing) return Promise.reject(new HybridPlaybackClosedError());
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
  try {
    const native = videoPlayer = preparedVideo?.player ?? createPlayer({ container: videoHost, checkUseMSE: () => true });
    const software = createPlayer({ container: audioHost, checkUseMSE: () => false,
      enableAudioWorklet: true, enableAudioOutputClock: true, enableWebCodecs: false });
    await both(preparedVideo ? Promise.resolve() : waitForMedia(native.load(video, { ...loadOptions, formatOptions: { deferFontAttachments: true } }), signal),
      openCompanionAudio(audio, software, loadOptions, signal).then(session => { audioSession = session; }));
    const session = audioSession!;
    let playing = false, audioHeld = false;
    let surface: HTMLVideoElement | undefined;
    async function updateBuffering() {
      if (!playing || closing || !surface || surface.ended || surface.paused) return;
      const hold = surface.readyState < surface.HAVE_FUTURE_DATA;
      if (hold === audioHeld) return;
      if (hold) await software.pause();
      else await software.play();
      audioHeld = hold;
    }
    function onBuffering() {
      if (closing) return;
      void enqueue(updateBuffering).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
    }
    const containerDuration = Number(native.getDuration()) / 1000;
    const duration = () => {
      const elementDuration = videoHost.querySelector('video')?.duration;
      return elementDuration !== undefined && Number.isFinite(elementDuration) && elementDuration > 0
        ? elementDuration : containerDuration;
    };
    const readAudio = () => {
      if (seeking) return null;
      const stamp = software.getAudioOutputTimestamp();
      // The output timestamp can precede the first sample after starting or seeking to zero.
      if (!stamp || stamp.mediaTime < 0) return null;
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
    function attachVideo() {
      surface = videoHost.querySelector('video') ?? undefined;
      if (!surface || !native.isMSE() || !surface.requestVideoFrameCallback) {
        throw new Error('Native video presentation timing is unavailable');
      }
      sync = synchronizeHybridVideo(surface, readAudio, observe);
      sync.setAudioDelay(delayMs);
      for (const name of ['waiting', 'stalled', 'playing', 'canplay', 'canplaythrough']) {
        surface.addEventListener(name, onBuffering, { signal: mediaEvents.signal });
      }
      for (const name of ['durationchange', 'seeked']) surface.addEventListener(name, presentation!.updatePosition, { signal: mediaEvents.signal });
      surface.addEventListener('ended', () => {
        if (closing) return;
        void enqueue(async () => {
          if (!surface?.ended) return;
          playing = audioHeld = false;
          presentation!.setPlaying(false);
          await software.pause();
        }).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
      }, { signal: mediaEvents.signal });
    }
    const playback = {
      tracks: session.tracks,
      chapters: engineChapters(native.getChapters?.()),
      getVideoStreams: () => native.getStreams(),
      getPcmOutput: () => decodedPcmOutput(software),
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
              if (alreadyStarted && !audioHeld) await software.play();
            })());
            if (!sync) attachVideo();
            playing = true;
            await updateBuffering();
            selectedId = id;
            presentation!.setPlaying(true);
          } catch (error) {
            playing = audioHeld = false;
            presentation!.setPlaying(false);
            await both(native.pause(), software.pause());
            throw error;
          }
        });
      },
      pause: () => enqueue(async () => {
        playing = audioHeld = false;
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
      ...groupTransport,
      position: () => videoHost.querySelector('video')?.currentTime ?? 0,
      duration,
    }, metadata);
    return playback;
  } catch (error) {
    await destroy();
    throw error;
  }
}
