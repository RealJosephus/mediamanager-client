import { readSubtitleFontFaces } from './subtitle-fonts.ts';

export interface AssDialogueUpdate {
  generation: number;
  count: number;
  header?: string;
  dialogues: string;
}

export type AssOverlayOptions = ({
  video: HTMLVideoElement; surface?: never;
} | {
  video?: never;
  surface: { container: HTMLElement; frame(): { time: number; width: number; height: number } };
}) & {
  subtitles: string;
  readDialogues?: (generation: number, count: number) => AssDialogueUpdate | null;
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
  // Load the bundled face before the first draw. A paused video may never
  // supply a second frame after libass discovers a missing fallback font.
  const fallback = new URL('jassub/dist/default.woff2', import.meta.url).href;
  const params = { subContent: options.subtitles, fonts: [...fonts, fallback],
    defaultFont: 'liberation sans', queryFonts: false as const };
  let renderer: InstanceType<typeof JASSUB>;
  try { renderer = new JASSUB(video ? { ...params, video } : { ...params, canvas: canvas! }); }
  catch (error) { canvas?.remove(); throw error; }
  let animation = 0, lastTime = NaN, lastWidth = 0, lastHeight = 0;
  let generation = -1, count = 0, drawing = Promise.resolve();
  async function render(force = false) {
    if (signal.aborted || closed) return;
    const frame = video ? { time: video.currentTime, width: video.videoWidth, height: video.videoHeight } : surface!.frame();
    if (!frame.width || !frame.height) return;
    const update = options.readDialogues?.(generation, count);
    if (update) {
      if (update.header !== undefined) await renderer.renderer.setTrack(update.header + '\n' + update.dialogues);
      else await renderer.renderer.processData(update.dialogues);
      generation = update.generation; count = update.count;
      force = true;
    }
    if (video && !force) return;
    if (signal.aborted || closed) return;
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
  function draw(force = false) {
    const result = drawing.then(() => render(force));
    drawing = result.catch(() => {});
    return result;
  }
  function tick() {
    void draw().catch(() => {}).finally(() => {
      if (!closed && !signal.aborted) animation = requestAnimationFrame(tick);
    });
  }
  let closed: Promise<void> | undefined;
  function destroy() {
    signal.removeEventListener('abort', onAbort);
    cancelAnimationFrame(animation);
    for (const face of registered) registry.delete(face);
    // Let in-flight worker messages settle before JASSUB releases its port.
    return closed ??= drawing.then(() => renderer.destroy());
  }
  function onAbort() { void destroy().catch(() => {}); }
  try {
    for (const face of registered) registry.add(face);
    signal.addEventListener('abort', onAbort, { once: true });
    await renderer.ready;
    signal.throwIfAborted();
    await draw(true);
    signal.throwIfAborted();
    if (surface || options.readDialogues) animation = requestAnimationFrame(tick);
    return { destroy, rejectedFonts, async delay(milliseconds: number) {
      if (!Number.isFinite(milliseconds)) throw new RangeError('Subtitle delay must be finite');
      renderer.timeOffset = -milliseconds / 1000;
      await draw(true);
    } };
  } catch (error) {
    await destroy().catch(() => {});
    throw error;
  }
}
