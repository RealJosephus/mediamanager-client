import { checkedInsets, validOperation, type FilterTarget } from '@mediamanager/host-core/playback-filters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';
import { canCaptureAudio, connectFilterAudio, type AudioSettings, type PcmOutput } from './playback-audio-filters';
import { sampleVideoEdges } from './playback-edge-profile';

interface BrowserFilterOptions {
  video?: HTMLVideoElement;
  elementAudio?: HTMLMediaElement;
  pcm?: () => PcmOutput | undefined;
  lifetime: AbortSignal;
}

function hasMediaKeys(media: HTMLMediaElement) {
  return Boolean(media.mediaKeys || ('webkitKeys' in media && media.webkitKeys));
}

function readable(video: HTMLMediaElement) {
  if (hasMediaKeys(video) || !video.currentSrc) return false;
  try { return new URL(video.currentSrc).origin === location.origin || video.crossOrigin !== null; }
  catch { return false; }
}

export function browserPlaybackFilters({ video, elementAudio, pcm, lifetime }: BrowserFilterOptions): (FilterTarget & { attachVideo(element: HTMLVideoElement): void }) | undefined {
  if (lifetime.aborted || (!video && !elementAudio && !pcm)) return;
  let media = video ?? elementAudio;
  const listeners = new Set<() => void>();
  let audio: Awaited<ReturnType<typeof connectFilterAudio>> | undefined, settings: AudioSettings = {};
  let audioSource: PcmOutput | undefined, audioTimer: ReturnType<typeof setInterval> | undefined;
  let sample: ReturnType<typeof sampleVideoEdges> | undefined;
  let measured: { width: number; height: number; pts: number } | undefined;
  let cropParent: HTMLElement | null = null, epoch = 0;
  let graphLifetime: AbortController | undefined;
  let pip = false;
  const safe = () => !lifetime.aborted && !pip && (!media || (!hasMediaKeys(media) && media.isConnected
    && media.ownerDocument.pictureInPictureElement !== media));
  function kinds(): PlaybackFilterKind[] {
    if (!safe()) return [];
    const result: PlaybackFilterKind[] = [];
    if (video?.videoWidth && readable(video) && typeof CSS !== 'undefined' && CSS.supports('object-view-box', 'inset(5% 0%)')) result.push('crop');
    const output = pcm?.();
    if (output || (elementAudio && readable(elementAudio) && canCaptureAudio(elementAudio))) {
      result.push('equalizer');
      const channels = output?.channels ?? audio?.channels;
      if (channels === undefined || (channels > 0 && channels <= 2)) result.push('compressor');
    }
    return result;
  }
  function restoreCrop() {
    cropParent?.style.removeProperty('--mm-filter-view-box');
    cropParent = null;
  }
  function invalidateCrop() {
    epoch++;
    measured = undefined;
    restoreCrop();
  }
  function closeAudio() {
    graphLifetime?.abort();
    graphLifetime = undefined;
    clearInterval(audioTimer);
    audio = undefined;
    audioSource = undefined;
    settings = {};
  }
  function reset() {
    invalidateCrop(); sample = undefined; closeAudio();
    for (const notify of listeners) notify();
  }
  let events = new AbortController();
  function observe() {
    const options = { signal: events.signal };
    media?.addEventListener('enterpictureinpicture', () => { pip = true; reset(); }, options);
    media?.addEventListener('leavepictureinpicture', () => { pip = false; reset(); }, options);
    media?.addEventListener('webkitpresentationmodechanged', () => {
      pip = (media as HTMLVideoElement & { webkitPresentationMode?: string }).webkitPresentationMode !== 'inline';
      reset();
    }, options);
    for (const event of ['seeking', 'resize', 'emptied']) video?.addEventListener(event, invalidateCrop, options);
  }
  observe();
  lifetime.addEventListener('abort', () => { events.abort(); reset(); }, { once: true });
  return {
    attachVideo(element) {
      if (lifetime.aborted || video === element) return;
      events.abort();
      events = new AbortController();
      invalidateCrop();
      video = media = element;
      pip = false;
      sample = sample && sampleVideoEdges(video);
      observe();
      for (const notify of listeners) notify();
    },
    get kinds() { return kinds(); }, lifetime,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    async execute(cmd) {
      if (cmd.type === 'clear') {
        if (cmd.kind === 'crop') { sample = undefined; invalidateCrop(); }
        if (cmd.kind === 'compressor' || cmd.kind === 'equalizer') {
          const next = { ...settings }; delete next[cmd.kind];
          if (next.compressor || next.equalizer) { audio?.update(next); settings = next; }
          else closeAudio();
        }
        return null;
      }
      if (!safe()) { reset(); throw new Error('Playback filters are unavailable on this output'); }
      if (cmd.type === 'sample') {
        if (!sample || !video || !readable(video)) throw new Error('Source edge sampling is unavailable');
        const frame = sample(epoch);
        if (frame) measured = { width: frame.width, height: frame.height, pts: frame.pts };
        return frame;
      }
      if (cmd.type === 'insets') {
        if (!video || !sample || !readable(video)) throw new Error('The crop detector is unavailable');
        const { left, top, right, bottom } = checkedInsets(cmd, cmd.width, cmd.height);
        if (!measured || epoch !== cmd.epoch || measured.pts !== cmd.pts || measured.width !== cmd.width || measured.height !== cmd.height
          || video.seeking || video.videoWidth !== cmd.width || video.videoHeight !== cmd.height || Math.abs(video.currentTime - cmd.pts) > 1) return false;
        measured = undefined;
        if (!left && !top && !right && !bottom) restoreCrop();
        else {
          cropParent = video.parentElement;
          const percentages = [top / cmd.height, right / cmd.width, bottom / cmd.height, left / cmd.width].map(v => v * 100 + '%');
          cropParent?.style.setProperty('--mm-filter-view-box', 'inset(' + percentages.join(' ') + ')');
        }
        return null;
      }
      if (cmd.type !== 'set' || !validOperation(cmd.operation) || !kinds().includes(cmd.operation.kind)) throw new Error('Unsupported playback filter');
      const op = cmd.operation;
      if (op.kind === 'crop') {
        if (!video) throw new Error('Missing source video');
        const read = sampleVideoEdges(video);
        read(epoch);
        invalidateCrop();
        sample = read;
      } else if (op.kind === 'equalizer' || op.kind === 'compressor') {
        const next = { ...settings, [op.kind]: op };
        if (audio) audio.update(next);
        else {
          audioSource = pcm?.();
          const source = audioSource ?? elementAudio;
          if (!source) throw new Error('PCM output is unavailable');
          const controller = new AbortController();
          graphLifetime = controller;
          const graph = await connectFilterAudio(source, next, controller.signal, reset);
          if (controller !== graphLifetime || !safe() || controller.signal.aborted) {
            controller.abort();
            throw new Error('The playback output changed');
          }
          audio = graph;
          audioTimer = setInterval(() => {
            const current = pcm?.();
            if (!safe() || !graph.available() || current?.node !== audioSource?.node || current?.channels !== audioSource?.channels) reset();
          }, 300);
        }
        settings = next;
      }
      return null;
    },
  };
}
