import { readSubtitleFontFaces } from './subtitle-fonts.ts';

export type AssOverlayOptions = ({
  video: HTMLVideoElement; surface?: never;
} | {
  video?: never;
  surface: { container: HTMLElement; frame(): { time: number; width: number; height: number } };
}) & {
  subtitles: string;
  loadFontAttachments?: (signal: AbortSignal) => Promise<readonly Uint8Array[]>;
  signal?: AbortSignal;
};

/** Call only when an ASS or SSA track is selected. An aborted selection releases its fonts and worker. */
export async function createAssOverlay(options: AssOverlayOptions) {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const [{ default: JASSUB }, attachments] = await Promise.all([
    import('jassub'), options.loadFontAttachments?.(signal) ?? [],
  ]);
  signal.throwIfAborted();
  const doc = (options.video ?? options.surface.container).ownerDocument;
  const registry = doc.fonts;
  const fonts: Uint8Array<ArrayBuffer>[] = [];
  const registered: FontFace[] = [];
  const rejectedFonts: number[] = [];
  for (const [index, attachment] of attachments.entries()) {
    try {
      const descriptors = readSubtitleFontFaces(attachment);
      const loaded = await Promise.all(descriptors.flatMap(face => face.names.map(name =>
        new FontFace(CSS.escape(name), face.bytes, { weight: face.weight, style: face.style }).load())));
      registered.push(...loaded);
      fonts.push(...descriptors.map(face => face.bytes));
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof DOMException || error instanceof TypeError)) throw error;
      rejectedFonts.push(index);
    }
    signal.throwIfAborted();
  }
  const video = options.video;
  const surface = options.surface;
  const canvas = surface && doc.createElement('canvas');
  if (canvas && surface) {
    canvas.className = 'JASSUB ass-surface';
    surface.container.append(canvas);
  }
  const params = { subContent: options.subtitles, fonts, queryFonts: false as const };
  let renderer: InstanceType<typeof JASSUB>;
  try { renderer = new JASSUB(video ? { ...params, video } : { ...params, canvas: canvas! }); }
  catch (error) { canvas?.remove(); throw error; }
  let animation = 0, lastTime = NaN, lastWidth = 0, lastHeight = 0;
  async function render(force = false) {
    const frame = video ? { time: video.currentTime, width: video.videoWidth, height: video.videoHeight } : surface!.frame();
    if (!frame.width || !frame.height || signal.aborted || closed) return;
    if (canvas && surface) {
      const scale = Math.min(surface.container.clientWidth / frame.width, surface.container.clientHeight / frame.height);
      const width = Math.round(frame.width * scale), height = Math.round(frame.height * scale);
      if (width !== lastWidth || height !== lastHeight) {
        canvas.style.width = width + 'px'; canvas.style.height = height + 'px';
        lastWidth = width; lastHeight = height; force = true;
      }
    }
    if (force || frame.time !== lastTime) {
      lastTime = frame.time;
      await renderer.manualRender({ mediaTime: frame.time, width: frame.width, height: frame.height, expectedDisplayTime: performance.now() }, force);
    }
  }
  function tick() {
    void render().catch(() => {});
    animation = requestAnimationFrame(tick);
  }
  let closed: Promise<void> | undefined;
  function destroy() {
    signal.removeEventListener('abort', onAbort);
    cancelAnimationFrame(animation);
    for (const face of registered) registry.delete(face);
    return closed ??= renderer.destroy();
  }
  function onAbort() { void destroy().catch(() => {}); }
  try {
    for (const face of registered) registry.add(face);
    signal.addEventListener('abort', onAbort, { once: true });
    await renderer.ready;
    signal.throwIfAborted();
    await render(true);
    signal.throwIfAborted();
    if (surface) animation = requestAnimationFrame(tick);
    return { destroy, rejectedFonts, async delay(milliseconds: number) {
      if (!Number.isFinite(milliseconds)) throw new RangeError('Subtitle delay must be finite');
      renderer.timeOffset = -milliseconds / 1000;
      await render(true);
    } };
  } catch (error) {
    await destroy().catch(() => {});
    throw error;
  }
}
