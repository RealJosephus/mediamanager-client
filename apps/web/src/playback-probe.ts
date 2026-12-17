// Browser media playback capability probe owned by the host playback engine.
export const HOST_PLAYBACK_MIME_TYPES: readonly string[] = [
  'video/mp4; codecs="avc1.42E01E"',
  'audio/mp4; codecs="mp4a.40.2"',
  'video/webm; codecs="vp8"',
  'video/webm; codecs="vp9"',
  'audio/webm; codecs="opus"',
  'audio/webm; codecs="vorbis"',
  'application/vnd.apple.mpegurl',
];

export function probeBrowserPlaybackTypes(): string[] {
  const probe = document.createElement('video');
  return HOST_PLAYBACK_MIME_TYPES.filter(type => probe.canPlayType(type) !== '');
}

// A browser can support WebAssembly and native media elements without the
// Web Audio output required to play a decoded soundtrack.
export function browserDecoderAvailable() {
  return typeof WebAssembly === 'object' && typeof AudioContext === 'function';
}
