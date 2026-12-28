import { createPlaybackPresentation, type PresentationTransport } from './playback-presentation.ts';

export interface NativePlaybackSource {
  url: string;
  /** Include the original codec strings when the container or playlist declares them. */
  contentType: string;
  hasAudio: boolean;
  crossOrigin?: 'anonymous';
  preferredAudio?: { ordinal: number; count: number; decoderAvailable: boolean };
  startTime?: number;
  startPaused?: boolean;
  seekable?: boolean;
  groupTransport?: PresentationTransport;
  metadata?: MediaMetadataInit;
  textTracks?: readonly { url: string | Blob | (() => Promise<Blob>); language: string; label: string; default?: boolean; onError?(): void }[];
}

interface PlaybackOptions<T> {
  container: HTMLElement;
  presentationContainer?: HTMLElement;
  /** Omit this candidate for sources requiring remuxing, external audio or a software decoder. */
  native?: NativePlaybackSource;
  /** Media Source can expose individual HLS/DASH variants even on browsers with built-in HLS. */
  preferManifestEngine?: boolean;
  openEngine: (directFailure?: 'first-frame-timeout') => Promise<T>;
  signal?: AbortSignal;
}

interface NativeAudioTrack { label: string; language: string; enabled: boolean }
interface SystemVideo extends HTMLVideoElement {
  readonly audioTracks?: ArrayLike<NativeAudioTrack>;
  webkitSupportsFullscreen?: boolean;
  webkitEnterFullscreen?: () => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
}

function enableNativeAudio(list: readonly NativeAudioTrack[], selected: NativeAudioTrack) {
  // Native players can evaluate the full enabled set synchronously on each setter.
  // Never publish two active tracks while switching an exclusive menu.
  const previous = list.filter(track => track.enabled);
  if (previous.length === 1 && previous[0] === selected) return true;
  try {
    for (const track of previous) if (track !== selected) track.enabled = false;
    if (!selected.enabled) selected.enabled = true;
    if (selected.enabled && list.every(track => track === selected || !track.enabled)) return true;
  } catch { /* Restore the audible selection when the platform rejects a track. */ }
  for (const track of list) {
    const enabled = previous.includes(track);
    try { if (track.enabled !== enabled) track.enabled = enabled; } catch { /* Read-only system track. */ }
  }
  return false;
}

function nativeFilePlayback(video: SystemVideo, signal: AbortSignal, allowReload: boolean) {
  const tracks = () => Array.from(video.audioTracks ?? []);
  let selection = 0;
  const ids = new WeakMap<NativeAudioTrack, number>();
  let nextId = 0;
  function idOf(track: NativeAudioTrack) {
    let id = ids.get(track);
    if (id === undefined) { id = nextId++; ids.set(track, id); }
    return id;
  }
  const describe = (track: NativeAudioTrack) => ({ id: idOf(track), title: track.label, language: track.language });
  let loadId = 0;
  let cancelReplay: (() => void) | undefined;
  function reload(position: number) {
    const serial = selection, operation = ++loadId;
    const current = tracks(), active = current.find(track => track.enabled);
    const selected = active && idOf(active), identities = current.map(describe);
    const rate = video.playbackRate, modes = Array.from(video.textTracks, track => track.mode);
    // WebKit can replace or reorder the platform tracks between metadata
    // and the first resumed frame. Restore their public IDs on both events.
    const restoreAudio = () => {
      if (operation !== loadId || serial !== selection || selected === undefined) return;
      const reloaded = tracks();
      if (reloaded.length !== identities.length) return;
      const remaining = [...identities];
      const matched = new Map<number, NativeAudioTrack>();
      for (const track of reloaded) {
        const i = remaining.findIndex(item => item.title === track.label && item.language === track.language);
        if (i < 0) return;
        matched.set(remaining.splice(i, 1)[0]!.id, track);
      }
      for (const [originalId, track] of matched) ids.set(track, originalId);
      enableNativeAudio(reloaded, matched.get(selected)!);
    };
    video.addEventListener('loadedmetadata', () => {
      if (operation !== loadId || serial !== selection) return;
      restoreAudio();
      Array.from(video.textTracks).forEach((track, i) => { if (modes[i]) track.mode = modes[i]; });
      if (position > 0 && position < video.duration && !video.seeking) video.currentTime = position;
    }, { once: true, signal });
    video.addEventListener('playing', restoreAudio, { once: true, signal });
    video.load();
    video.playbackRate = rate;
    return video.play();
  }
  function play() {
    if (signal.aborted) return Promise.reject(signal.reason);
    const replay = allowReload && video.ended && Number.isFinite(video.duration) && video.duration > 0;
    // At EOF the clock can reach duration before WebKit has transitioned
    // to paused. Calling play() while still unpaused can settle its promise
    // without dispatching 'playing', losing the UI's first chance to pause.
    if (replay && !video.paused) video.pause();
    // Keep the initiating play call in the user's activation. A simultaneous
    // explicit seek can stall WebKit's automatic rewind at natural end.
    const started = video.play();
    if (!replay) return started;
    const serial = selection, operation = loadId, source = video.currentSrc;
    return new Promise<void>((resolve, reject) => {
      const watch = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let active = false, waiting = false;
      let rewind = true, sawSeek = false;
      // On iPad a standalone replay can get stuck between the implicit
      // 'seeking' and 'seeked' even after 'playing' with all data buffered.
      // Only that initial rewind to zero qualifies. Never recover over a
      // manual scrub, an outstanding download or a second seek.
      function ready() {
        return video.readyState >= video.HAVE_FUTURE_DATA && (!video.seeking ||
          rewind && video.currentTime === 0 && video.readyState === video.HAVE_ENOUGH_DATA);
      }
      function checkClock() {
        stop();
        // A fully buffered replay can report 'playing' with a stationary
        // zero clock. Re-prime only this finite file, once per replay.
        if (serial === selection && operation === loadId && video.currentSrc === source && !signal.aborted &&
            !video.ownerDocument.hidden && !video.error && !video.ended && !video.paused && video.playbackRate > 0 &&
            ready() && video.currentTime === 0) {
          try { resolve(reload(0)); } catch (error) { reject(error); }
        } else resolve(started);
      }
      function suspend() {
        clearTimeout(timer);
        timer = undefined;
      }
      function observe() {
        if (watch.signal.aborted || !active) return;
        if (video.currentTime > 0 && video.currentTime < video.duration) return finish();
        if (video.paused || !ready() || video.ended ||
            video.ownerDocument.hidden || video.playbackRate <= 0) return suspend();
        timer ??= setTimeout(checkClock, 1500);
      }
      function running() { waiting = false; active = true; observe(); }
      function stop() {
        if (cancelReplay === finish) cancelReplay = undefined;
        suspend();
        clearTimeout(deadline);
        watch.abort();
      }
      function finish() { stop(); resolve(started); }
      // Automatic rewind, buffering and a slow play() can all spend time
      // at zero before the user ever sees playback. Measure one uninterrupted
      // interval after the start, and let a pause cancel pending recovery.
      const deadline = setTimeout(finish, 10000);
      cancelReplay = finish;
      const options = { signal: watch.signal };
      // Events queued at the preceding EOF can arrive after this replay
      // has started. Only a stop that still applies cancels the watchdog.
      video.addEventListener('pause', () => { if (video.paused) finish(); }, options);
      video.addEventListener('ended', () => { if (video.ended) finish(); }, options);
      for (const event of ['emptied', 'error']) video.addEventListener(event, finish, options);
      video.addEventListener('waiting', () => { waiting = true; active = false; suspend(); }, options);
      video.addEventListener('seeking', () => {
        if (sawSeek || video.currentTime !== 0) return finish();
        sawSeek = true;
        suspend();
        observe();
      }, options);
      video.addEventListener('seeked', () => { rewind = false; observe(); }, options);
      video.addEventListener('playing', running, options);
      for (const event of ['timeupdate', 'canplay', 'canplaythrough', 'ratechange']) video.addEventListener(event, observe, options);
      video.ownerDocument.addEventListener('visibilitychange', observe, options);
      signal.addEventListener('abort', () => { stop(); reject(signal.reason); }, options);
      started.then(() => { if (!waiting) running(); }, error => {
        if (!watch.signal.aborted) { stop(); reject(error); }
      });
    });
  }
  const audio = {
    get tracks() { return tracks().map(describe); },
    selected() {
      const active = tracks().find(track => track.enabled);
      return active ? idOf(active) : -1;
    },
    async select(id: number) {
      const current = tracks();
      const selected = current.find(track => idOf(track) === id);
      if (!selected) throw new RangeError('Unknown audio track');
      const serial = ++selection;
      const changed = !selected.enabled || current.some(track => track !== selected && track.enabled);
      if (!enableNativeAudio(current, selected)) throw new Error('The browser did not enable the requested audio track');
      if (!changed || !Number.isFinite(video.duration)) return;

      // A native demuxer can accept a track then stop delivering samples when
      // its old queue drains. Seeking on that pipeline can hang as well. If the
      // file remains seekable but its clock stops, re-prime the same element so its
      // media session, filter graph and frame consumers remain attached.
      if (!allowReload) return;
      let at = video.currentTime;
      const observe = (remaining: number) => {
        if (signal.aborted || serial !== selection || !selected.enabled || video.ended || video.paused || video.error) return;
        const now = video.currentTime;
        const covers = (ranges: TimeRanges, margin: number) => {
          for (let i = 0; i < ranges.length; ++i) {
            if (ranges.start(i) <= now && now + margin < ranges.end(i)) return true;
          }
          return false;
        };
        // Some demuxers also drop the old track's buffered ranges as soon
        // as they switch. A second stalled sample distinguishes that case.
        if (!video.seeking && Math.abs(now - at) < 0.01 && covers(video.seekable, 0) &&
            (covers(video.buffered, 0.2) || remaining < 3)) {
          void reload(now).catch(() => { /* Keep the native paused or error state for the transport. */ });
          return;
        }
        at = now;
        if (remaining > 0) setTimeout(() => observe(remaining - 1), 650);
      };
      if (video.paused) video.addEventListener('playing', () => {
        at = video.currentTime;
        setTimeout(() => observe(3), 650);
      }, { once: true, signal });
      else setTimeout(() => observe(3), 650);
    },
  };
  return { play, seek(time: number) { cancelReplay?.(); video.currentTime = time; },
    get audio() { return video.audioTracks ? audio : undefined; } };
}

export function attachVideoTextTracks(video: HTMLVideoElement, tracks: NativePlaybackSource['textTracks']) {
  const elements: HTMLTrackElement[] = [], urls: string[] = [];
  const deferred = new Map<HTMLTrackElement, { read(): Promise<Blob>; failed(): void }>();
  const events = new AbortController();
  function attachBlob(element: HTMLTrackElement, blob: Blob) {
    const url = URL.createObjectURL(blob);
    urls.push(url);
    element.src = url;
  }
  function loadSelected() {
    for (const [element, source] of deferred) {
      if (element.track.mode === 'disabled') continue;
      deferred.delete(element);
      void Promise.resolve().then(source.read).then(blob => {
        if (events.signal.aborted) return;
        element.addEventListener('error', source.failed, { signal: events.signal });
        attachBlob(element, blob);
      }).catch(() => {
        if (events.signal.aborted) return;
        deferred.set(element, source);
        source.failed();
        element.dispatchEvent(new Event('error'));
      });
    }
  }
  function release() {
    events.abort();
    deferred.clear();
    for (const element of elements.splice(0)) element.remove();
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }
  try {
    for (const track of tracks ?? []) {
      const element = video.ownerDocument.createElement('track');
      element.kind = 'subtitles'; element.label = track.label; element.srclang = track.language; element.default = track.default === true;
      const failed = () => {
        if (element.track.mode === 'disabled') return;
        element.track.mode = 'disabled';
        track.onError?.();
      };
      if (typeof track.url === 'function') {
        // Selecting a deferred track can emit a native error before conversion supplies its first URL.
        deferred.set(element, { read: track.url, failed });
      } else {
        element.addEventListener('error', failed, { signal: events.signal });
        if (typeof track.url === 'string') element.src = track.url;
        else attachBlob(element, track.url);
      }
      elements.push(element); video.append(element);
    }
    if (deferred.size) {
      video.textTracks.addEventListener('change', loadSelected, { signal: events.signal });
      loadSelected();
    }
    return release;
  } catch (error) { release(); throw error; }
}

export function supportsNativePlaybackType(video: HTMLVideoElement, type: string) {
  // High 10, High 4:2:2 and High 4:4:4 must keep their actual profiles on the decoder route.
  return !/\bavc[13]\.(?:6e|7a|f4)[\da-f]{4}\b/i.test(type) && video.canPlayType(type) !== '';
}

export class FirstFrameTimeout extends Error {}

export function waitForFirstFrame(video: HTMLVideoElement, signal: AbortSignal) {
  const document = video.ownerDocument;
  const frameCallback = typeof video.requestVideoFrameCallback === 'function';
  if (document.hidden || (!frameCallback && typeof video.getVideoPlaybackQuality !== 'function')) return;
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let callback: number | undefined;
    let finished = false;
    function hasVideoFrame(atDeadline = false) {
      const quality = video.getVideoPlaybackQuality?.();
      // A decoded frame can be counted before the element has a current image.
      if (video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return false;
      const counted = !!quality && quality.totalVideoFrames > quality.droppedVideoFrames;
      if (!counted && (!atDeadline || frameCallback || quality?.totalVideoFrames !== 0 || !video.currentTime)) return false;
      if (typeof VideoFrame !== 'function') return counted;
      try {
        const frame = new VideoFrame(video);
        frame.close();
        return true;
      } catch (error) {
        // Cross-origin sources may display correctly while disallowing readback.
        return counted && error instanceof DOMException && error.name === 'SecurityError';
      }
    }
    function presented() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      resolve();
    }
    function watch() {
      if (finished) return;
      if (!frameCallback && hasVideoFrame()) { presented(); return; }
      if (timer !== undefined) return;
      // Start on local metadata or playable network data. Waiting for the first bytes is not a decoder stall.
      const local = video.src.startsWith('blob:') && video.readyState >= video.HAVE_METADATA;
      if (!local && video.readyState < video.HAVE_FUTURE_DATA) return;
      timer = setTimeout(() => {
        if (document.hidden || hasVideoFrame(true)) presented();
        else if (local || video.readyState >= video.HAVE_FUTURE_DATA) reject(new FirstFrameTimeout());
        else timer = undefined;
      }, 1500);
    }
    const events = ['loadedmetadata', 'canplay', 'playing'];
    if (frameCallback) callback = video.requestVideoFrameCallback(presented);
    else events.push('loadeddata', 'timeupdate');
    for (const event of events) video.addEventListener(event, watch, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) presented(); }, { signal });
    signal.addEventListener('abort', presented, { once: true });
    watch();
  });
}

async function startVideo(video: HTMLVideoElement, contentType: string, signal?: AbortSignal, paused = false) {
  signal?.throwIfAborted();
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  try {
    const failed = new Promise<never>((_, reject) => {
      video.addEventListener('error', () => reject(video.error ?? new Error('Native media failed to load')), options);
      signal?.addEventListener('abort', () => reject(signal.reason), options);
    });
    if (paused) {
      if (video.readyState < video.HAVE_FUTURE_DATA) {
        await Promise.race([failed, new Promise<void>(resolve => video.addEventListener('canplay', () => resolve(), options))]);
      }
      return;
    }
    const firstFrame = /^video\//i.test(contentType) ? waitForFirstFrame(video, listeners.signal) : undefined;
    await Promise.race([failed, Promise.all([video.play(), firstFrame])]);
  } finally {
    listeners.abort();
  }
}

/** Call from the playback gesture. Ordinary direct files never need the manifest loader. */
export async function openWebPlayback<T>({ container, presentationContainer = container, native, preferManifestEngine, openEngine, signal }: PlaybackOptions<T>) {
  signal?.throwIfAborted();
  let directFailure: 'first-frame-timeout' | undefined;
  if (native) {
    const document = container.ownerDocument;
    const video: SystemVideo = document.createElement('video');
    const preference = native.preferredAudio;
    if (supportsNativePlaybackType(video, native.contentType) && (!preference?.decoderAvailable || video.audioTracks)) {
      if (preferManifestEngine) {
        try {
          return { route: 'engine' as const, session: await openEngine() };
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) throw error;
          // A platform-only codec or key system may still play in the system HLS element.
        }
      }
      // A silent video still has its own presentation surface. Companion
      // audio is handled by the separate hybrid player, never this branch.
      const systemVideo = !native.groupTransport && /^video\//i.test(native.contentType);
      let closed = false;
      let releaseText: (() => void) | undefined;
      const events = new AbortController();
      const controls = nativeFilePlayback(video, events.signal, native.seekable !== false && !native.groupTransport &&
        /^(?:audio|video)\/(?:mp4|webm|quicktime|ogg)(?:;|$)/i.test(native.contentType));
      const presentation = createPlaybackPresentation(presentationContainer, {
        play: controls.play, pause: () => video.pause(), seek: controls.seek,
        ...native.groupTransport, seekable: native.seekable,
        position: () => video.currentTime, duration: () => video.duration, playbackRate: () => video.playbackRate,
      }, native.metadata);
      const destroy = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener('abort', destroy);
        events.abort();
        presentation.destroy();
        releaseText?.();
        video.pause();
        video.replaceChildren();
        video.removeAttribute('src');
        video.load();
        video.remove();
      };
      try {
        video.playsInline = true;
        if (native.groupTransport || native.startPaused) video.preload = 'auto';
        if (native.crossOrigin) video.crossOrigin = native.crossOrigin;
        const selectAudio = () => {
          if (!preference) return true;
          const list = Array.from(video.audioTracks ?? []), track = list[preference.ordinal];
          return list.length === preference.count && track !== undefined && enableNativeAudio(list, track);
        };
        if (preference) video.addEventListener('loadedmetadata', selectAudio, { once: true, signal: events.signal });
        const start = native.startTime;
        if (start !== undefined && start > 0) video.addEventListener('loadedmetadata', () => {
          if (start < video.duration) video.currentTime = start;
        }, { once: true, signal: events.signal });
        video.disablePictureInPicture = !systemVideo;
        video.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
        releaseText = attachVideoTextTracks(video, native.textTracks);
        video.src = native.url;
        container.append(video);
        presentation.activate();
        video.addEventListener('playing', () => presentation.setPlaying(true), { signal: events.signal });
        for (const name of ['pause', 'ended']) video.addEventListener(name, () => presentation.setPlaying(false), { signal: events.signal });
        for (const name of ['durationchange', 'seeked', 'ratechange']) video.addEventListener(name, presentation.updatePosition, { signal: events.signal });
        await startVideo(video, native.contentType, signal, !!native.groupTransport || !!native.startPaused);
        signal?.throwIfAborted();
        if (preference && !selectAudio() && preference.decoderAvailable) {
          throw new DOMException('The browser did not expose the requested audio track', 'NotSupportedError');
        }
        signal?.addEventListener('abort', destroy, { once: true });
        return {
          route: 'native' as const, video, play: controls.play, audio: controls.audio, destroy, setImmersive: presentation.setImmersive,
          get supportsSystemFullscreen() {
            return !closed && systemVideo && Boolean((document.fullscreenEnabled && video.requestFullscreen) ||
              (video.webkitSupportsFullscreen && video.webkitEnterFullscreen));
          },
          get supportsPictureInPicture() {
            return !closed && systemVideo && Boolean((document.pictureInPictureEnabled && video.requestPictureInPicture) ||
              (video.webkitSupportsPresentationMode?.('picture-in-picture') && video.webkitSetPresentationMode));
          },
          async systemFullscreen() {
            if (!closed && systemVideo) {
              if (video.requestFullscreen && document.fullscreenEnabled) { await video.requestFullscreen(); return true; }
              if (video.webkitSupportsFullscreen && video.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return true; }
            }
            return false;
          },
          async pictureInPicture() {
            if (!closed && systemVideo) {
              if (video.requestPictureInPicture && document.pictureInPictureEnabled) { await video.requestPictureInPicture(); return true; }
              if (video.webkitSupportsPresentationMode?.('picture-in-picture') && video.webkitSetPresentationMode) {
                video.webkitSetPresentationMode('picture-in-picture');
                return true;
              }
            }
            return false;
          },
        };
      } catch (error) {
        const code = video.error?.code;
        destroy();
        signal?.throwIfAborted();
        if (preferManifestEngine) throw error;
        if (error instanceof FirstFrameTimeout) directFailure = 'first-frame-timeout';
        else if (code !== 3 && code !== 4 && !(error instanceof DOMException && error.name === 'NotSupportedError')) throw error;
      }
    }
  }
  return { route: 'engine' as const, session: await openEngine(directFailure) };
}
