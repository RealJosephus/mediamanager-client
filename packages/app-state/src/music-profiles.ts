import type { SourceDirectAudioProfile } from '@mediamanager/plugin-sdk';

export const musicProfiles: readonly SourceDirectAudioProfile[] = [
  { contentType: 'audio/mpeg', containers: ['mp3'], audioCodecs: ['mp3'] },
  { contentType: 'audio/aac', containers: ['aac', 'adts'], audioCodecs: ['aac'] },
  { contentType: 'audio/mp4; codecs="mp4a.40.2"', containers: ['m4a', 'm4b', 'mp4', 'mov'], audioCodecs: ['aac'] },
  { contentType: 'audio/mp4; codecs="alac"', containers: ['m4a', 'm4b', 'mp4', 'mov'], audioCodecs: ['alac'] },
  { contentType: 'audio/flac', containers: ['flac'], audioCodecs: ['flac'] },
  { contentType: 'audio/ogg; codecs="opus"', containers: ['opus', 'ogg'], audioCodecs: ['opus'] },
  { contentType: 'audio/ogg; codecs="vorbis"', containers: ['ogg', 'oga'], audioCodecs: ['vorbis'] },
  { contentType: 'audio/webm; codecs="opus"', containers: ['webm'], audioCodecs: ['opus'] },
  { contentType: 'audio/wav', containers: ['wav'], audioCodecs: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8'] },
];
