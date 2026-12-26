import { decodedPcmOutput, openCompanionAudio, waitForMedia, type AssociatedAudioFile, type CompanionPlayer, type MediaLoadOptions } from './companion-audio.ts';
import { createPlaybackPresentation, type PresentationTransport } from './playback-presentation.ts';
import { engineChapters, type EngineChapter } from './chapters.ts';

interface AudioOutputTimestamp {
  mediaTime: number;
  performanceTime: number;
  /** Time-stretched PCM exposes a decoder position rather than individual DAC spans. */
  decoderClock?: boolean;
}

// A remuxed VOD still has its original timeline. WebKit can expose the
// fragmented MP4's unknown duration as a finite UINT32_MAX milliseconds.
export function hybridDuration(container: number, element?: number) {
  if (Number.isFinite(container) && container > 0) return container;
  return element !== undefined && element > 0 && element < 0xffffffff / 1000 ? element : 0;
}

// A rapid reversal can leave samples from both earlier positions in the DAC.
// Bound both sides of the new clock until the first post-seek sample arrives.
export function seekClock(target: number, started: number, rate = 1) {
  return (stamp: AudioOutputTimestamp) => {
    const elapsed = (stamp.performanceTime - started) / 1000;
    return elapsed >= 0 && stamp.mediaTime >= target - 0.1 && stamp.mediaTime <= target + rate * elapsed + 0.1;
  };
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
  'playbackRate' | 'paused' | 'seeking' | 'currentTime' | 'buffered'> & Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>> & {
    ownerDocument?: { defaultView: { performance: Pick<Performance, 'now'> } | null };
  };

function sharedDrift(first: number, second: number) {
  if (first * second <= 0) return 0;
  return Math.abs(first) < Math.abs(second) ? first : second;
}

/** Positive delay means that audio is heard after the corresponding video frame. */
export function synchronizeHybridVideo(video: VideoSurface, readAudio: () => AudioOutputTimestamp | null,
  observe?: (sample: PresentationSample) => void) {
  let normalRate = video.playbackRate;
  const timeline = video.ownerDocument?.defaultView?.performance;
  let delay = 0, average = 0, frameOffset = 0, previousDisplay = -Infinity, previousSeek = -Infinity, previousRateChange = -Infinity;
  let active = true;
  let missingClockFrames = 0;
  let previousAgreement = 0;
  let highRateFrameDuration = 0;
  let lastPictureTime = NaN, lastPictureCount = NaN, previousResidual = 0, pairedResidual = 0;
  let lastDrift = NaN, growingIntervals = 0;
  let lastFrame = -Infinity;
  let callback = video.requestVideoFrameCallback(frame);
  video.addEventListener?.('timeupdate', onTimeUpdate);

  // The element clock can keep advancing while the compositor stops
  // delivering frames. Reuse its progress events, without a polling loop.
  function onTimeUpdate() {
    if (!active || video.paused || video.seeking || !timeline) return;
    const now = timeline.now();
    if (now - lastFrame >= 150) adjust(now);
  }

  function frame(now: number, metadata: VideoFrameCallbackMetadata) {
    if (!active) return;
    callback = video.requestVideoFrameCallback(frame);
    lastFrame = now;
    adjust(now, metadata);
  }

  function adjust(now: number, metadata?: VideoFrameCallbackMetadata) {
    const inactive = video.paused || video.seeking;
    const audio = inactive ? null : readAudio();
    const clockReadTime = timeline?.now() ?? now;
    const elementTime = video.currentTime;
    // Some WebKit sessions deliver callbacks with zero PTS and a display
    // timestamp outside the page's timeline. Use a single live clock pair
    // instead of treating a missing frame timestamp as a seek back to zero.
    const useElement = !metadata || !Number.isFinite(metadata.expectedDisplayTime) || !Number.isFinite(metadata.mediaTime)
      || metadata.expectedDisplayTime < 0 || (metadata.mediaTime === 0 && elementTime > 0.25);
    const expectedDisplayTime = useElement ? clockReadTime : metadata.expectedDisplayTime;
    const mediaTime = useElement ? elementTime : metadata.mediaTime;
    if (!audio || Math.abs(expectedDisplayTime - audio.performanceTime) > 250) {
      if (observe) missingClockFrames++;
      previousAgreement = 0;
      previousResidual = pairedResidual = 0;
      lastPictureTime = NaN;
      lastDrift = NaN;
      growingIntervals = 0;
      // One unavailable output timestamp should not undo a fine adjustment or restart the phase estimate.
      if (inactive || expectedDisplayTime - previousDisplay > 100 || Math.abs(video.playbackRate - normalRate) > 0.03) {
        previousDisplay = -Infinity;
        if (video.playbackRate !== normalRate) video.playbackRate = normalRate;
      }
      return;
    }
    const audioTime = audio.mediaTime + normalRate * (expectedDisplayTime - audio.performanceTime) / 1000;
    const target = audioTime + delay;
    const drift = mediaTime - target;
    const elapsed = Math.max(0, expectedDisplayTime - previousDisplay);
    const previousRate = video.playbackRate;
    // The rendering timestamp can precede this callback's actual media clock read by several refreshes.
    const videoClock = elementTime + previousRate * (expectedDisplayTime - clockReadTime) / 1000;
    const clockDrift = videoClock - target;
    const offset = mediaTime - videoClock;
    // The media clock advances continuously. A repeated or dropped frame changes its presented PTS by whole frames.
    // Track the normal presentation offset slowly so that one late frame cannot accelerate an on-time clock.
    const continuous = Number.isFinite(offset) && Math.abs(offset) < 0.1;
    const pictures = (metadata?.presentedFrames ?? NaN) - lastPictureCount;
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
    lastPictureTime = mediaTime; lastPictureCount = metadata?.presentedFrames ?? NaN;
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
    // Do not chase individual PCM blocks when only the coarser decoder clock is available.
    const controlDrift = holdRate || (audio.decoderClock && Math.abs(estimate) < 0.065) ? 0 : estimate;

    let correctionSeek: number | undefined;
    if (Math.abs(drift) > 0.18 && Math.abs(phaseError) > 0.12 && clockReadTime - previousSeek >= 350) {
      const currentTarget = Math.max(0, target + normalRate * (clockReadTime - expectedDisplayTime) / 1000);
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
    // Element-only timing includes Web Audio render-quantum jitter. Avoid
    // repeatedly resetting the media pipeline for a few milliseconds of noise.
    const correction = error < (useElement ? 0.006 : 0.002) ? 0
      : Math.sign(controlDrift) * Math.min(0.35, 2 * error + 5 * Math.max(0, error - 0.012));
    const rate = Math.max(0.25, normalRate - correction);
    const interval = useConfirmed ? 32 : 80;
    const releaseTrim = holdRate && (previousRate - normalRate) * consecutiveDrift > 0;
    if ((restart || releaseTrim || clockReadTime - previousRateChange >= interval) && Math.abs(previousRate - rate) > 0.002) {
      video.playbackRate = rate;
      previousRateChange = clockReadTime;
    }
    if (!observe) return;
    observe({ videoTime: mediaTime, audioTime, driftMs: drift * 1000, clockDriftMs: clockDrift * 1000,
      controlDriftMs: controlDrift * 1000, displayTime: expectedDisplayTime,
      callbackTime: now, clockReadTime, elementTime, submittedTime: metadata?.presentationTime ?? now, presentedFrames: metadata?.presentedFrames ?? 0,
      decodeSeconds: metadata?.processingDuration, outputMediaTime: audio.mediaTime,
      outputPerformanceTime: audio.performanceTime, playbackRate: previousRate, correctionSeek, missingClockFrames });
    missingClockFrames = 0;
  }
  return {
    getSyncErrorMs: () => Number.isFinite(lastDrift) ? lastDrift * 1000 : undefined,
    setPlaybackRate(rate: number) {
      if (!Number.isFinite(rate) || rate < 0.5 || rate > 4) throw new RangeError('Invalid playback rate');
      video.playbackRate = rate;
      normalRate = rate;
      lastPictureTime = lastDrift = NaN;
      previousDisplay = previousRateChange = -Infinity;
      average = frameOffset = previousAgreement = previousResidual = pairedResidual = growingIntervals = highRateFrameDuration = 0;
    },
    setAudioDelay(milliseconds: number) {
      if (!Number.isFinite(milliseconds)) throw new RangeError('Audio delay must be finite');
      delay = milliseconds / 1000;
      previousDisplay = -Infinity;
    },
    destroy() {
      if (!active) return;
      active = false;
      video.removeEventListener?.('timeupdate', onTimeUpdate);
      video.cancelVideoFrameCallback(callback);
      video.playbackRate = normalRate;
    },
  };
}

interface HybridPlayer<T> extends CompanionPlayer<T> {
  isSuspended?(): boolean;
  resume?(): Promise<void>;
  getPlaybackPaths?(): { videoDecoder?: string; audioDecoder?: string; videoRenderer?: string };
  getVolume?(): number;
  setVolume?(volume: number, force?: boolean): void;
  setPlaybackRate?(rate: number): void;
  getPlaybackRate?(): number;
  readonly currentTime?: bigint;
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
  /** Negotiated physical inputs and their server indices in audio demux order. */
  libraryAudio?: readonly {
    file: AssociatedAudioFile<T>; ext?: string; tracks: readonly { index: number; title?: string; language?: string }[];
    /** Only the original container shares the edition's stream indices. */
    containerIndices?: boolean;
  }[];
  loadOptions?: MediaLoadOptions;
  /** Position both loaded demuxers before the first frame of a replacement stream. */
  startAtMs?: bigint;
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

/** Let the decoder finish a seek before exposing its first picture. */
function waitForVideoPicture(video: HTMLVideoElement, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const events = new AbortController();
    function finish(error?: unknown) {
      events.abort();
      if (error) reject(error); else resolve();
    }
    function ready() {
      if (video.error || video.ended) finish(Error('Cannot present video representation'));
      else if (!video.seeking && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) finish();
    }
    signal.addEventListener('abort', () => finish(signal.reason), { signal: events.signal });
    for (const event of ['loadeddata', 'seeked', 'canplay', 'playing', 'error', 'ended'])
      video.addEventListener(event, ready, { signal: events.signal });
    if (signal.aborted) finish(signal.reason);
    else ready();
  });
}

/** Owns the video-only native pipeline and a separately selectable audio-only pipeline. */
export async function openHybridPlayback<T>({ container, presentationContainer = container, video, preparedVideo, audio, libraryAudio, loadOptions, startAtMs, signal, createPlayer, observe, metadata, groupTransport }: HybridOptions<T>) {
  let videoHost = preparedVideo?.host ?? container.ownerDocument.createElement('div');
  videoHost.style.cssText = 'width:100%;height:100%';
  const audioHost = container.ownerDocument.createElement('div');
  audioHost.hidden = true;
  container.append(videoHost, audioHost);
  let videoPlayer: HybridPlayer<T> | undefined;
  type LoadedAudio = { player: HybridPlayer<T>; session: Awaited<ReturnType<typeof openCompanionAudio<T>>> };
  const loaded = new Map<string, LoadedAudio>();
  let current: LoadedAudio | undefined;
  let sync: ReturnType<typeof synchronizeHybridVideo> | undefined;
  let presentation: ReturnType<typeof createPlaybackPresentation> | undefined, selectedId: number | undefined;
  let pending = Promise.resolve(), closing: Promise<void> | undefined;
  let delayMs = 0, rate = 1;
  let seeking = false;
  let seekBoundary: ReturnType<typeof seekClock> | undefined;
  let mediaEvents = new AbortController();
  const lifetime = new AbortController();
  let switching: Promise<void> | undefined;
  const destroy = () => {
    lifetime.abort();
    return closing ??= Promise.allSettled([pending, switching]).then(async () => {
      mediaEvents.abort();
      presentation?.destroy();
      sync?.destroy();
      try { await both(videoPlayer?.destroy() ?? Promise.resolve(),
        Promise.all([...loaded.values()].map(entry => entry.session.destroy()))); }
      finally { videoHost.remove(); audioHost.remove(); }
    });
  };
  const enqueue = (operation: () => Promise<void>) => {
    if (closing) return Promise.reject(new HybridPlaybackClosedError());
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
  try {
    let native = videoPlayer = preparedVideo?.player ?? createPlayer({ container: videoHost, checkUseMSE: () => true });
    async function loadAudio(file: AssociatedAudioFile<T>, ext?: string) {
      const cached = loaded.get(file.pathKey);
      if (cached) return cached;
      const player = createPlayer({ container: audioHost, checkUseMSE: () => false,
        enableAudioWorklet: true, enableAudioOutputClock: true, enableWebCodecs: false });
      const session = await openCompanionAudio(file, player, { ...loadOptions, ext }, signal);
      const entry = { session, player };
      loaded.set(file.pathKey, entry);
      if (startAtMs !== undefined) await waitForMedia(player.seek(startAtMs), signal);
      return entry;
    }
    async function prepareVideo() {
      if (!preparedVideo) await waitForMedia(native.load(video, { ...loadOptions, formatOptions: { deferFontAttachments: true } }), signal);
      if (startAtMs !== undefined) await waitForMedia(native.seek(startAtMs), signal);
    }
    await both(prepareVideo(),
      libraryAudio ? Promise.resolve() : loadAudio(audio, audio.extension ?? loadOptions?.ext).then(entry => { current = entry; }));
    const tracks = libraryAudio ? libraryAudio.flatMap(group => group.tracks.map(track => ({ ...track, id: track.index })))
      : current!.session.tracks;
    async function resolveAudio(id: number) {
      if (!libraryAudio) return { entry: current!, streamId: id };
      const group = libraryAudio.find(group => group.tracks.some(track => track.index === id));
      if (!group) throw new RangeError('Unknown library audio track');
      const entry = await loadAudio(group.file, group.ext);
      if (entry.session.tracks.length !== group.tracks.length) throw new Error('Library audio track list changed');
      // A single soundtrack can have an opaque source ID. With multiple
      // embedded streams, always resolve the original container index.
      if (group.containerIndices && group.tracks.length > 1) {
        const matches = entry.session.tracks.filter(track => track.index === id);
        if (matches.length !== 1) throw new Error('Library audio track list changed');
        return { entry, streamId: matches[0]!.id };
      }
      const ordinal = group.tracks.findIndex(track => track.index === id);
      return { entry, streamId: entry.session.tracks[ordinal]!.id };
    }
    let playing = false, audioHeld = false;
    let surface: HTMLVideoElement | undefined;
    async function updateBuffering() {
      if (!playing || closing || !surface || surface.ended || surface.paused) return;
      const hold = surface.readyState < surface.HAVE_FUTURE_DATA;
      if (hold === audioHeld) return;
      if (hold) await current!.player.pause();
      else await current!.player.play();
      audioHeld = hold;
    }
    function onBuffering() {
      if (closing) return;
      void enqueue(updateBuffering).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
    }
    let containerDuration = Number(native.getDuration()) / 1000;
    const duration = () => hybridDuration(containerDuration, videoHost.querySelector('video')?.duration);
    const readAudio = () => {
      if (seeking) return null;
      // The pinned stretch pipeline omits per-span DAC timestamps while changing tempo.
      const clock = rate !== 1 ? current?.player.currentTime : undefined;
      const stamp = clock !== undefined
        ? { mediaTime: Number(clock) / 1000, performanceTime: performance.now(), decoderClock: true }
        : current?.player.getAudioOutputTimestamp();
      // The output timestamp can precede the first sample after starting or seeking to zero.
      if (!stamp || stamp.mediaTime < 0) return null;
      // Output devices can still be playing queued PCM from before the demuxer seek.
      if (seekBoundary && !seekBoundary(stamp)) return null;
      seekBoundary = undefined;
      return stamp;
    };
    async function seekTracks(seconds: number) {
      if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Invalid playback position');
      const audioMs = Math.max(0, Math.round(seconds * 1000 - delayMs));
      const accept = seekClock(audioMs / 1000, performance.now(), rate);
      seeking = true;
      try {
        await both(native.seek(BigInt(Math.round(seconds * 1000))), current!.player.seek(BigInt(audioMs)));
        seekBoundary = accept;
      } finally { seeking = false; }
    }
    function attachVideo() {
      surface = videoHost.querySelector('video') ?? undefined;
      if (!surface || !native.isMSE() || !surface.requestVideoFrameCallback) {
        throw new Error('Native video presentation timing is unavailable');
      }
      sync = synchronizeHybridVideo(surface, readAudio, observe);
      sync.setAudioDelay(delayMs);
      if (rate !== 1) sync.setPlaybackRate(rate);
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
          await current?.player.pause();
        }).catch(error => container.dispatchEvent(new CustomEvent('playbackerror', { detail: error })));
      }, { signal: mediaEvents.signal });
    }
    async function switchVideo(input: T, extension: string, commit: (video: HTMLVideoElement) => void) {
      if (!surface || closing || !libraryAudio) throw new HybridPlaybackClosedError();
      const request = new AbortController();
      const cancel = () => request.abort();
      const timeout = setTimeout(cancel, 20_000);
      const next = request.signal;
      lifetime.signal.addEventListener('abort', cancel, { signal: next });
      signal?.addEventListener('abort', cancel, { signal: next });
      const host = container.ownerDocument.createElement('div');
      host.className = videoHost.className;
      host.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;opacity:0;pointer-events:none';
      container.append(host);
      let candidate: HybridPlayer<T> | undefined;
      try {
        signal?.throwIfAborted();
        const replacement = candidate = createPlayer({ container: host, checkUseMSE: () => true });
        await waitForMedia(replacement.load(input, { ...loadOptions, ext: extension,
          formatOptions: { deferFontAttachments: true } }), next);
        // Preload outside the transport queue. A pause or seek during the fetch
        // changes the alignment target, without changing the PCM session.
        const position = Math.round(surface.currentTime * 1000);
        if (position) await waitForMedia(replacement.seek(BigInt(position)), next);
        await waitForMedia(replacement.play({ video: true, audio: false, subtitle: false, preferMSE: true }), next);
        const picture = host.querySelector('video');
        if (!picture || !replacement.isMSE() || !picture.requestVideoFrameCallback) throw Error('Video decoder unavailable');
        replacement.setPlaybackRate?.(rate);
        await waitForVideoPicture(picture, next);
        await enqueue(async () => {
          next.throwIfAborted();
          if (!surface || surface.ended || closing) throw new HybridPlaybackClosedError();
          if (!playing) await waitForMedia(replacement.pause(), next);
          replacement.setPlaybackRate?.(rate);
          // Both inputs are on the same timeline. Only seek the new element.
          // An out-of-buffer seek is delegated to the new demuxer.
          for (let attempt = 0; attempt < 3; attempt++) {
            const target = surface.currentTime;
            if (Math.abs(picture.currentTime - target) < (playing ? 0.045 : 0.001)) break;
            const cached = picture.buffered;
            const local = Array.from({ length: cached.length }, (_, i) => i)
              .some(i => cached.start(i) <= target && target < cached.end(i));
            if (local) picture.currentTime = target;
            else await waitForMedia(replacement.seek(BigInt(Math.round(target * 1000))), next);
            await waitForVideoPicture(picture, next);
          }
          next.throwIfAborted();
          if (closing || surface.ended || Math.abs(picture.currentTime - surface.currentTime) > (playing ? 0.2 : 0.025))
            throw Error('Cannot align video representation');
          const oldHost = videoHost, old = native;
          mediaEvents.abort();
          mediaEvents = new AbortController();
          sync?.destroy();
          host.style.cssText = oldHost.style.cssText;
          native = videoPlayer = replacement;
          videoHost = host;
          candidate = undefined;
          containerDuration = Number(native.getDuration()) / 1000;
          attachVideo();
          oldHost.remove();
          try {
            commit(picture);
            presentation!.updatePosition();
            if (audioHeld) onBuffering();
          } finally {
            await old.destroy().catch(() => {});
          }
        });
      } finally {
        clearTimeout(timeout);
        request.abort();
        if (candidate) await candidate.destroy().catch(() => {});
        if (videoHost !== host) host.remove();
      }
    }
    const playback = {
      replaceVideo(input: T, extension: string, commit: (video: HTMLVideoElement) => void) {
        if (switching) return Promise.reject(Error('Video switch already in progress'));
        return switching = switchVideo(input, extension, commit).finally(() => { switching = undefined; });
      },
      tracks,
      chapters: engineChapters(native.getChapters?.()),
      getVideoStreams: () => native.getStreams(),
      getPlaybackPaths() {
        const video = native.getPlaybackPaths?.();
        return { videoDecoder: video?.videoDecoder, videoRenderer: video?.videoRenderer,
          audioDecoder: current?.player.getPlaybackPaths?.().audioDecoder };
      },
      getPcmOutput: () => current && decodedPcmOutput(current.player),
      isSuspended: () => current?.player.isSuspended?.() ?? false,
      resume: async () => { await current?.player.resume?.(); },
      getVolume: () => current?.player.getVolume?.(),
      setVolume(volume: number) {
        return enqueue(async () => {
          if (!current?.player.setVolume || !Number.isFinite(volume) || volume < 0 || volume > 1)
            throw new RangeError('Invalid audio gain');
          current.player.setVolume(volume, true);
        });
      },
      getPlaybackRate: () => rate,
      setPlaybackRate(next: number) {
        return enqueue(async () => {
          if (groupTransport || !native.setPlaybackRate || !current?.player.setPlaybackRate || !sync ||
            !Number.isFinite(next) || next < 0.5 || next > 4) throw new RangeError('Unsupported playback rate');
          try {
            current.player.setPlaybackRate(next);
            native.setPlaybackRate(next);
            if (current.player.getPlaybackRate?.() !== next || native.getPlaybackRate?.() !== next)
              throw Error('Playback rate unavailable');
            sync.setPlaybackRate(next);
            rate = next;
            seekBoundary = undefined;
            presentation!.updatePosition();
          } catch (reason) {
            current.player.setPlaybackRate(rate);
            native.setPlaybackRate(rate);
            sync.setPlaybackRate(rate);
            throw reason;
          }
        });
      },
      duration,
      getSyncErrorMs: () => sync?.getSyncErrorMs(),
      play(id: number) {
        return enqueue(async () => {
          const { entry, streamId } = await resolveAudio(id);
          current = entry;
          presentation!.activate();
          try {
            if (videoHost.querySelector('video')?.ended) await seekTracks(0);
            const videoStart = native.play({ video: true, audio: false, subtitle: preparedVideo?.subtitles ?? false, preferMSE: true });
            const startAudio = async () => {
              const alreadyStarted = entry.player.getSelectedAudioStreamId() !== -1;
              await entry.session.select(streamId);
              if (alreadyStarted && !audioHeld) await entry.player.play();
            };
            // A stalled MSE open must not leave the independent soundtrack
            // running alone. Keep both demuxers prepared in parallel.
            if (!sync) {
              const opening = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)]);
              await waitForMedia(videoStart, opening);
              attachVideo();
              const video = surface!;
              await waitForVideoPicture(video, opening);
              // Keep the first picture still while the audio decoder warms up.
              video.pause();
              await startAudio();
              opening.throwIfAborted();
              await waitForMedia(video.play(), opening);
            } else await both(videoStart, startAudio());
            playing = true;
            await updateBuffering();
            selectedId = id;
            presentation!.setPlaying(true);
          } catch (error) {
            playing = audioHeld = false;
            presentation!.setPlaying(false);
            await both(native.pause(), entry.player.pause());
            throw error;
          }
        });
      },
      pause: () => enqueue(async () => {
        playing = audioHeld = false;
        await both(native.pause(), current?.player.pause() ?? Promise.resolve());
        presentation!.setPlaying(false);
      }),
      selectAudio(id: number) {
        return enqueue(async () => {
          if (selectedId === undefined) throw new Error('Start playback before selecting a track');
          const { entry, streamId } = await resolveAudio(id);
          if (current === entry) await entry.session.select(streamId);
          else {
            const previous = current!;
            const volume = previous.player.getVolume?.();
            if (volume !== undefined) entry.player.setVolume?.(0, true);
            try {
              await entry.session.select(streamId);
              entry.player.setPlaybackRate?.(rate);
              await entry.player.seek(BigInt(Math.max(0, Math.round((surface?.currentTime ?? 0) * 1000 - delayMs))));
              if (playing && !audioHeld) await entry.player.play();
              else await entry.player.pause();
              await previous.player.pause();
              current = entry;
              seekBoundary = undefined;
            } catch (error) { await entry.player.pause(); throw error; }
            finally { if (volume !== undefined) entry.player.setVolume?.(volume, true); }
          }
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
      duration, playbackRate: () => rate,
    }, metadata);
    return playback;
  } catch (error) {
    await destroy();
    throw error;
  }
}
