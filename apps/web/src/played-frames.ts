/** Keep small previews from the movie already on screen, without seeking or opening another decoder. */
export function watchPlayedFrames(video: HTMLVideoElement, onFrame: (start: number, end: number, url: string) => void) {
  const frames = new Map<number, string>();
  const interval = 5, limit = 64;
  const bucket = (seconds: number) => Math.floor(seconds / interval);
  const view = video.ownerDocument.defaultView;
  let canvas: HTMLCanvasElement | undefined;
  let encoding = false, closed = false, unavailable = false;
  let settling = false, paint: number | undefined;

  function sample() {
    if (closed || unavailable || encoding || settling || video.seeking || video.readyState < video.HAVE_CURRENT_DATA
      || !video.videoWidth || !video.videoHeight || video.ownerDocument.hidden) return;
    const key = bucket(video.currentTime);
    if (frames.has(key)) return;
    const scale = Math.min(1, 160 / video.videoWidth, 90 / video.videoHeight);
    canvas ??= video.ownerDocument.createElement('canvas');
    const width = Math.max(1, Math.round(video.videoWidth * scale)), height = Math.max(1, Math.round(video.videoHeight * scale));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) { unavailable = true; return; }
    try {
      context.drawImage(video, 0, 0, width, height);
      encoding = true;
      canvas.toBlob(blob => {
        encoding = false;
        if (closed || !blob) return;
        const oldest = frames.keys().next();
        if (frames.size === limit && !oldest.done) {
          URL.revokeObjectURL(frames.get(oldest.value)!);
          frames.delete(oldest.value);
        }
        const url = URL.createObjectURL(blob);
        frames.set(key, url);
        onFrame(key * interval, (key + 1) * interval, url);
        // A paused seek can finish while the preceding frame is still encoding.
        if (bucket(video.currentTime) !== key) sample();
      }, 'image/jpeg', 0.75);
    } catch (reason) {
      // Some media surfaces allow playback but cannot be copied to a canvas.
      encoding = false;
      unavailable = !(reason instanceof DOMException && reason.name === 'InvalidStateError');
    }
  }
  function seeking() {
    if (paint !== undefined) view?.cancelAnimationFrame(paint);
    paint = undefined;
    settling = true;
  }
  function seeked() {
    seeking();
    const ready = () => { paint = undefined; settling = false; sample(); };
    if (!view) return ready();
    // At a paused seek, timeupdate and seeked can both see the previous bitmap.
    // Allow one paint before caching it. A paused video may never present another frame.
    paint = view.requestAnimationFrame(() => { paint = view.requestAnimationFrame(ready); });
  }
  video.addEventListener('seeking', seeking);
  video.addEventListener('seeked', seeked);
  video.addEventListener('loadeddata', sample);
  video.addEventListener('timeupdate', sample);
  sample();
  return {
    at(seconds: number) {
      const key = bucket(seconds), url = frames.get(key);
      if (url) { frames.delete(key); frames.set(key, url); }
      return url;
    },
    close() {
      closed = true;
      if (paint !== undefined) view?.cancelAnimationFrame(paint);
      video.removeEventListener('seeking', seeking);
      video.removeEventListener('seeked', seeked);
      video.removeEventListener('loadeddata', sample);
      video.removeEventListener('timeupdate', sample);
      for (const url of frames.values()) URL.revokeObjectURL(url);
      frames.clear();
    },
  };
}
