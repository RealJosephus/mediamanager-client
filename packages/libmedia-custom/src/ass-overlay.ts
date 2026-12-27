import type { PublishInk } from './subtitle-ink.ts';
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
  onInk?: PublishInk;
  readDialogues?: (generation: number, count: number) => AssDialogueUpdate | null;
  loadFontAttachments?: (signal: AbortSignal) => Promise<readonly Uint8Array[]>;
  signal?: AbortSignal;
};

// Track authored drawing groups, not glyphs. Recolouring karaoke glyphs or
// updating a transform cannot create a new positioning decision every frame.
function dialogueIndex() {
  type Event = { start: number; end: number; pinned: boolean; id: number; max: number };
  const events: Event[] = [];
  let serial = 0;
  const seconds = (value: string) => value.split(':').reduce((n, item) => n * 60 + Number(item), 0);
  return {
    add(source: string, reset = false) {
      if (reset) events.length = 0;
      const from = events.length;
      for (const match of source.matchAll(/^Dialogue\s*:[^,\n]*,([^,\n]+),([^,\n]+),(.*)$/gmi)) {
        const start = seconds(match[1]!), end = seconds(match[2]!);
        if (!Number.isFinite(start) || !(end > start)) continue;
        events.push({ start, end, id: ++serial, max: end,
          pinned: /\\(?:pos|move|org|i?clip)\s*\(|\\(?:an[4-9]|p[1-9]|[kK][fo]?\d)/.test(match[3]!) });
      }
      if (events.length === from) return;
      events.sort((a, b) => a.start - b.start);
      let max = -Infinity;
      for (const event of events) event.max = max = Math.max(max, event.end);
    },
    current(time: number) {
      let lo = 0, hi = events.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (events[mid]!.start <= time) lo = mid + 1;
        else hi = mid;
      }
      let cueId = 0, flags = 8;
      for (let i = lo - 1; i >= 0 && events[i]!.max > time; i--) {
        const event = events[i]!;
        if (event.end <= time) continue;
        cueId = event.id;
        if (event.pinned) flags = 1;
      }
      return { cueId, flags };
    },
  };
}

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
  const index = options.onInk && dialogueIndex();
  index?.add(options.subtitles);
  const port = (renderer as unknown as { _worker: Worker })._worker;
  function coverage({ data }: MessageEvent) {
    if (closed || signal.aborted || data?.type !== 'mm-subtitle-ink' || !index) return;
    const { width, height, rects, time } = data;
    options.onInk?.(rects.length ? { element: canvas, width, height, rects, ...index.current(time) } : undefined);
  }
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
      index?.add(update.dialogues, update.header !== undefined);
      generation = update.generation; count = update.count;
      force = true;
    }
    if (video && !force) return;
    if (signal.aborted || closed) return;
    if (surface) {
      const extent = surface.container.clientHeight * (surface.container.hasAttribute('data-subtitle-band') ? 0.75 : 1);
      const scale = Math.min(surface.container.clientWidth / frame.width, extent / frame.height);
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
    if (index) {
      port.removeEventListener('message', coverage);
      options.onInk?.();
    }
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
    if (index) {
      port.addEventListener('message', coverage);
      await (renderer.renderer as unknown as { watchInk(enabled: boolean): Promise<void> }).watchInk(true);
    }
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
