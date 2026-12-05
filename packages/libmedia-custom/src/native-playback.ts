import { createPlaybackPresentation } from './playback-presentation.ts';

export interface NativePlaybackSource {
  url: string;
  /** Include the original codec strings when the container or playlist declares them. */
  contentType: string;
  hasAudio: boolean;
  metadata?: MediaMetadataInit;
  textTracks?: readonly { url: string; language: string; label: string; default?: boolean }[];
}

interface PlaybackOptions<T> {
  container: HTMLElement;
  presentationContainer?: HTMLElement;
  /** Omit this candidate for sources requiring remuxing, external audio or a software decoder. */
  native?: NativePlaybackSource;
  openEngine: () => Promise<T>;
  signal?: AbortSignal;
}

interface SystemVideo extends HTMLVideoElement {
  webkitSupportsFullscreen?: boolean;
  webkitEnterFullscreen?: () => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
}

function supportsNative(video: HTMLVideoElement, type: string) {
  // High 10, High 4:2:2 and High 4:4:4 must keep their actual profiles on the decoder route.
  return !/\bavc[13]\.(?:6e|7a|f4)[\da-f]{4}\b/i.test(type) && video.canPlayType(type) !== '';
}

function startVideo(video: HTMLVideoElement, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const listeners = new AbortController();
  return new Promise<void>((resolve, reject) => {
    video.addEventListener('error', () => reject(video.error ?? new Error('Native media failed to load')), { signal: listeners.signal });
    signal?.addEventListener('abort', () => reject(signal.reason), { signal: listeners.signal });
    video.play().then(resolve, reject);
  }).finally(() => listeners.abort());
}

/** Call from the playback gesture. The engine is loaded only when the direct candidate needs it. */
export async function openWebPlayback<T>({ container, presentationContainer = container, native, openEngine, signal }: PlaybackOptions<T>) {
  signal?.throwIfAborted();
  if (native) {
    const document = container.ownerDocument;
    const video: SystemVideo = document.createElement('video');
    if (supportsNative(video, native.contentType)) {
      let closed = false;
      const events = new AbortController();
      const presentation = createPlaybackPresentation(presentationContainer, {
        play: () => video.play(), pause: () => video.pause(), seek: time => { video.currentTime = time; },
        position: () => video.currentTime, duration: () => video.duration,
      }, native.metadata);
      const destroy = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener('abort', destroy);
        events.abort();
        presentation.destroy();
        video.pause();
        video.replaceChildren();
        video.removeAttribute('src');
        video.load();
        video.remove();
      };
      try {
        video.playsInline = true;
        video.disablePictureInPicture = !native.hasAudio;
        video.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
        for (const track of native.textTracks ?? []) {
          const element = document.createElement('track');
          element.kind = 'subtitles';
          element.label = track.label;
          element.srclang = track.language;
          element.default = track.default === true;
          element.src = track.url;
          video.append(element);
        }
        video.src = native.url;
        container.append(video);
        presentation.activate();
        video.addEventListener('playing', () => presentation.setPlaying(true), { signal: events.signal });
        for (const name of ['pause', 'ended']) video.addEventListener(name, () => presentation.setPlaying(false), { signal: events.signal });
        await startVideo(video, signal);
        signal?.throwIfAborted();
        signal?.addEventListener('abort', destroy, { once: true });
        return {
          route: 'native' as const, video, destroy, setImmersive: presentation.setImmersive,
          get supportsSystemFullscreen() {
            return !closed && native.hasAudio && Boolean((document.fullscreenEnabled && video.requestFullscreen) ||
              (video.webkitSupportsFullscreen && video.webkitEnterFullscreen));
          },
          get supportsPictureInPicture() {
            return !closed && native.hasAudio && Boolean((document.pictureInPictureEnabled && video.requestPictureInPicture) ||
              (video.webkitSupportsPresentationMode?.('picture-in-picture') && video.webkitSetPresentationMode));
          },
          async systemFullscreen() {
            if (!closed && native.hasAudio) {
              if (video.requestFullscreen && document.fullscreenEnabled) { await video.requestFullscreen(); return true; }
              if (video.webkitSupportsFullscreen && video.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return true; }
            }
            return false;
          },
          async pictureInPicture() {
            if (!closed && native.hasAudio) {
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
        if (code !== 3 && code !== 4 && !(error instanceof DOMException && error.name === 'NotSupportedError')) throw error;
      }
    }
  }
  return { route: 'engine' as const, session: await openEngine() };
}
