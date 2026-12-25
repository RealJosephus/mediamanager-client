import { maxSubtitleFontBytes, readSubtitleFontFaces, webFontBudget } from './subtitle-fonts.ts';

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
  if (typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') {
    throw new DOMException('ASS/SSA requires a transferable canvas', 'NotSupportedError');
  }
  const [{ default: JASSUB }, attachments] = await Promise.all([
    import('jassub'), options.loadFontAttachments?.(signal) ?? [],
  ]);
  signal.throwIfAborted();
  const doc = (options.video ?? options.surface.container).ownerDocument;
  const registry = doc.fonts;
  const fonts: Uint8Array<ArrayBuffer>[] = [];
  const registered: FontFace[] = [];
  const rejectedFonts: number[] = [];
  let remaining = maxSubtitleFontBytes;
  for (const [index, attachment] of attachments.entries()) {
    const before = fonts.length;
    try {
      const compressed = webFontBudget(attachment);
      if (compressed !== undefined) {
        if (compressed > remaining) throw new RangeError('Compressed subtitle font exceeds the remaining budget');
        remaining -= compressed;
        fonts.push(Uint8Array.from(attachment));
        continue;
      }
      const descriptors = readSubtitleFontFaces(attachment, remaining);
      for (const face of descriptors) {
        signal.throwIfAborted();
        const bytes = face.bytes;
        if (bytes.length > remaining) continue;
        fonts.push(bytes);
        remaining -= bytes.length;
        // libass matches the internal font names itself. A browser can reject
        // an otherwise usable subtitle subset or one alias of a collection.
        const name = face.names[0];
        if (!name || !registry || typeof FontFace !== 'function') continue;
        try {
          registered.push(await new FontFace(CSS.escape(name), bytes, { weight: face.weight, style: face.style }).load());
        } catch { signal.throwIfAborted(); }
      }
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof DOMException || error instanceof TypeError)) throw error;
    }
    if (fonts.length === before) rejectedFonts.push(index);
    signal.throwIfAborted();
  }
  const video = options.video;
  const surface = options.surface;
  const canvas = doc.createElement('canvas');
  canvas.className = 'JASSUB ass-surface';
  if (video) video.after(canvas);
  else surface!.container.append(canvas);
  // Load the bundled face before the first draw. A paused video may never
  // supply a second frame after libass discovers a missing fallback font.
  const fallback = new URL('jassub/dist/default.woff2', import.meta.url).href;
  // libass cannot use the page's system fonts. Embedded tracks deliver their
  // dialogue later, so their initial header alone cannot rule out Han glyphs.
  const chinese = !!options.readDialogues || /\p{Script=Han}/u.test(options.subtitles);
  const cjk = new URL('@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff2', import.meta.url).href;
  // Use the font's internal family name, which differs from its Fontsource CSS alias.
  const params = { subContent: options.subtitles, fonts: [...fonts, fallback, ...(chinese ? [cjk] : [])],
    defaultFont: chinese ? 'noto sans sc thin' : 'liberation sans', queryFonts: false as const };
  let renderer: InstanceType<typeof JASSUB>;
  try { renderer = new JASSUB({ ...params, canvas }); }
  catch (error) { canvas.remove(); throw error; }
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
    if (surface) {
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
    if (video) {
      // Only bind video callbacks after the worker has successfully initialized.
      canvas.classList.remove('ass-surface');
      canvas.style.position = 'absolute';
      canvas.style.pointerEvents = 'none';
      await renderer.setVideo(video);
    }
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
