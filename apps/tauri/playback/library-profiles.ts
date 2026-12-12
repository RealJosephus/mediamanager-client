// These decoder profiles reflect the FFmpeg component set built for libmpv.
const videoCodecs = 'h264 hevc av1 mpeg4 mpeg1video mpeg2video vp8 vp9 theora vc1 wmv1 wmv2 wmv3 msmpeg4v3 ffv1 huffyuv mjpeg prores dnxhd dvvideo h263 flv1'.split(' ');
const audioCodecs = 'aac ac3 eac3 ac4 dts truehd mlp alac flac mp2 mp3 opus vorbis wmav1 wmav2 wmapro wavpack ape pcm_s16le pcm_s16be pcm_s24le pcm_s24be pcm_s32le pcm_f32le pcm_bluray'.split(' ');

export const nativeDirectVideoProfiles = [
  { extension: 'mkv', containers: ['mkv', 'mk3d', 'matroska', 'webm'] },
  { extension: 'mp4', containers: ['mp4', 'm4v', 'mov', '3gp', 'mj2'] },
  { extension: 'ts', containers: ['ts', 'mpegts', 'mpeg2ts', 'm2t', 'm2ts', 'mts', 'ssif'] },
  { extension: 'mpg', containers: ['mpeg', 'mpg', 'vob'] },
  { extension: 'avi', containers: ['avi'] },
  { extension: 'wmv', containers: ['asf', 'wmv'] },
  { extension: 'flv', containers: ['flv'] },
  { extension: 'ogv', containers: ['ogg', 'ogv'] },
].map(profile => ({ ...profile, videoCodecs, audioCodecs }));
