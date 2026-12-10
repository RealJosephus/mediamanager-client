import type { VideoEdgeProfile } from '@mediamanager/plugin-sdk';

// Each readback keeps one axis at source resolution and samples 24 positions along the other.
// The canvases are analysis surfaces. The browser continues presenting the original video.
function sampler(alongRows: boolean) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Source edge sampling is unavailable');
  return (video: HTMLVideoElement) => {
    const length = Math.min(4096, alongRows ? video.videoHeight : video.videoWidth);
    const width = alongRows ? 24 : length, height = alongRows ? length : 24;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      context.imageSmoothingEnabled = false;
    }
    context.drawImage(video, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    const peaks = new Array<number>(length).fill(0);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const axis = alongRows ? y : x;
        peaks[axis] = Math.max(peaks[axis]!, pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
      }
    }
    return peaks;
  };
}

export function sampleVideoEdges(video: HTMLVideoElement) {
  const rows = sampler(true), columns = sampler(false);
  let previousFrame: number | undefined, previousEpoch: number | undefined;
  return (epoch: number): VideoEdgeProfile | null => {
    if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) return null;
    const frames = video.getVideoPlaybackQuality?.().totalVideoFrames;
    const frame = frames || video.currentTime;
    if (previousFrame === frame && previousEpoch === epoch) return null;
    previousFrame = frame;
    previousEpoch = epoch;
    return { width: video.videoWidth, height: video.videoHeight, pts: video.currentTime, epoch, rows: rows(video), columns: columns(video) };
  };
}
