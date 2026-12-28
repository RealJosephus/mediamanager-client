import { subtitleFrameClock, watchSubtitleDensity, type PublishInk } from './subtitle-ink.ts';
import { maxSubtitleFontBytes, readSubtitleFontFaces, webFontBudget } from './subtitle-fonts.ts';
import { waitForMedia } from './companion-audio.ts';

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
  onError?: () => void;
  readDialogues?: (generation: number, count: number) => AssDialogueUpdate | null;
  loadFontAttachments?: (signal: AbortSignal) => Promise<readonly Uint8Array[]>;
  signal?: AbortSignal;
};

// Track authored drawing groups, not glyphs. Recolouring karaoke glyphs or
// updating a transform cannot create a new positioning decision every frame.
function dialogueIndex() {
  type Event = { start: number; end: number; flags: number; id: number; max: number; lines: number };
  const styles = new Map<string, number>();
  const events: Event[] = [];
  let serial = 0;
  const seconds = (value: string) => value.split(':').reduce((n, item) => n * 60 + Number(item), 0);
  return {
    add(source: string, reset = false) {
      if (reset) { events.length = 0; styles.clear(); }
      let columns: string[] = [];
      for (const match of source.matchAll(/^(Format|Style)\s*:\s*([^\n\r]+)/gmi)) {
        const parts = match[2]!.split(',').map(p => p.trim().toLowerCase());
        if (match[1]!.toLowerCase() === 'format') { columns = parts; continue; }
        const alignment = Number(parts[columns.indexOf('alignment')]), font = parts[columns.indexOf('fontname')];
        styles.set(parts[0]!, font?.startsWith('@') ? 5 : alignment && alignment !== 2 ? 1 : 8);
      }
      const from = events.length;
      for (const match of source.matchAll(/^Dialogue\s*:[^,\n]*,([^,\n]+),([^,\n]+),(.*)$/gmi)) {
        const start = seconds(match[1]!), end = seconds(match[2]!);
        if (!Number.isFinite(start) || !(end > start)) continue;
        const line = match[3]!, style = line.slice(0, line.indexOf(',')).trim().toLowerCase();
        const pinned = /\\(?:pos|move|org|i?clip)\s*\(|\\(?:an[13456789]|p[1-9]|[kK][fo]?\d)/.test(line);
        const flags = /\\fn@/.test(line) ? 5 : pinned ? 1 : styles.get(style) ?? 8;
        events.push({ start, end, id: ++serial, max: end, flags, lines: line.split(/\\N/).length });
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
      let cueId = 0, flags = 8, started = -Infinity, recent = -Infinity, through = time, lines = 0;
      const changes: [number, number][] = [];
      for (let i = lo - 1; i >= 0 && events[i]!.max > time - 0.35; i--) {
        const event = events[i]!;
        if (event.end <= time) { recent = Math.max(recent, event.end); continue; }
        started = Math.max(started, event.start);
        through = Math.max(through, event.end);
        cueId = event.id;
        if (event.flags & 1) flags = flags & 1 ? flags | event.flags : event.flags;
        lines += event.lines;
        changes.push([event.end, -event.lines]);
      }
      for (let i = lo; i < events.length && events[i]!.start < time + 3 && changes.length < 512; i++) {
        const event = events[i]!;
        if (event.start >= through + 0.35) break;
        if (event.flags !== 8) continue;
        through = Math.max(through, event.end);
        changes.push([event.start, event.lines], [event.end, -event.lines]);
      }
      changes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let count = lines, peak = lines;
      for (const [, delta] of changes) peak = Math.max(peak, count += delta);
      return { cueId, flags, started, recent, factor: lines && flags === 8 ? peak / lines : 1 };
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
  const [{ default: JASSUB }, attachments] = await waitForMedia(Promise.all([
    import('jassub'), options.loadFontAttachments?.(signal) ?? [],
  ]), signal);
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
          registered.push(await waitForMedia(new FontFace(CSS.escape(name), bytes, { weight: face.weight, style: face.style }).load(), signal));
        } catch { signal.throwIfAborted(); }
      }
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof DOMException || error instanceof TypeError)) throw error;
    }
    if (fonts.length === before) rejectedFonts.push(index);
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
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
  const port = renderer._worker;
  const lifetime = new AbortController();
  const reply = <T>(work: Promise<T>) => waitForMedia(work, lifetime.signal);
  // JASSUB's own destroy() awaits this promise before terminating its worker.
  // It must share the same cancellation as our initialization and draw calls.
  renderer.ready = reply(renderer.ready);
  type Mask = { width: number; height: number; rects: Int32Array };
  const control = () => renderer.renderer as unknown as {
    watchInk(enabled: boolean): Promise<void>;
    measureInk(time: number): Promise<Mask | undefined>;
  };
  let paintSequence = 0;
  function coverage({ data }: MessageEvent) {
    if (closed || signal.aborted || data?.type !== 'mm-subtitle-ink' || !index) return;
    const sequence = ++paintSequence, { width, height, rects, time } = data;
    const active = index.current(time);
    const origin = -renderer.timeOffset;
    if (rects.length) {
      let top = height, bottom = 0;
      for (let i = 0; i < rects.length; i += 4) {
        top = Math.min(top, rects[i + 1]);
        bottom = Math.max(bottom, rects[i + 3]);
      }
      options.onInk?.({ element: canvas, width, height, rects, flags: active.flags, cueId: active.cueId,
        started: (active.started + origin) * 1000, reserveHeight: Math.ceil((bottom - top) * active.factor) });
      return;
    }
    options.onInk?.();
    if (active.cueId || !(active.recent > time - 0.35)) return;
    const sample = active.recent - 0.001, previous = index.current(sample);
    if (!previous.cueId || previous.flags !== 8) return;
    void reply(control().measureInk(sample)).then(mask => {
      if (!closed && !signal.aborted && sequence === paintSequence && mask?.rects.length) {
        options.onInk?.({ ...mask, element: canvas, flags: 8, cueId: previous.cueId,
          started: (previous.started + origin) * 1000, ended: (active.recent + origin) * 1000 });
      }
    }).catch(() => {});
  }
  const animation = subtitleFrameClock(canvas);
  let lastTime = NaN, lastWidth = 0, lastHeight = 0;
  let generation = -1, count = 0, drawing = Promise.resolve();
  async function render(force = false) {
    if (signal.aborted || closed) return;
    const frame = video ? { time: video.currentTime, width: video.videoWidth, height: video.videoHeight } : surface!.frame();
    if (!frame.width || !frame.height) return;
    const update = options.readDialogues?.(generation, count);
    if (update) {
      if (update.header !== undefined) await reply(renderer.renderer.setTrack(update.header + '\n' + update.dialogues));
      else await reply(renderer.renderer.processData(update.dialogues));
      index?.add((update.header ?? '') + '\n' + update.dialogues, update.header !== undefined);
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
      await reply(renderer.manualRender({ mediaTime: frame.time, width: frame.width, height: frame.height, expectedDisplayTime: performance.now() }, force));
    }
  }
  function draw(force = false) {
    const result = drawing.then(() => render(force));
    drawing = result.catch(() => {});
    return result;
  }
  function tick() {
    void draw().catch(() => {}).finally(() => {
      if (!closed && !signal.aborted) animation.request(tick);
    });
  }
  let closed: Promise<void> | undefined;
  let stopDensityWatch: (() => void) | undefined;
  function destroy() {
    if (closed) return closed;
    stopDensityWatch?.();
    signal.removeEventListener('abort', onAbort);
    port.removeEventListener('error', failed);
    port.removeEventListener('messageerror', failed);
    lifetime.abort();
    if (index) {
      port.removeEventListener('message', coverage);
      options.onInk?.();
    }
    animation.destroy();
    for (const face of registered) registry.delete(face);
    // Let pending application calls unwind before JASSUB releases its port.
    return closed = drawing.then(() => renderer.destroy()).catch(reason => {
      if (reason !== lifetime.signal.reason) throw reason;
    });
  }
  function onAbort() {
    if (signal.aborted) lifetime.abort(signal.reason);
    void destroy().catch(() => {});
  }
  let attached = false;
  function failed() {
    if (closed || signal.aborted) return;
    lifetime.abort(new Error('Subtitle renderer worker failed'));
    onAbort();
    if (attached) options.onError?.();
  }
  try {
    for (const face of registered) registry.add(face);
    signal.addEventListener('abort', onAbort, { once: true });
    port.addEventListener('error', failed);
    port.addEventListener('messageerror', failed);
    await renderer.ready;
    lifetime.signal.throwIfAborted();
    if (index) {
      port.addEventListener('message', coverage);
      await reply(control().watchInk(true));
    }
    lifetime.signal.throwIfAborted();
    if (video) {
      // Only bind video callbacks after the worker has successfully initialized.
      canvas.classList.remove('ass-surface');
      canvas.style.position = 'absolute';
      canvas.style.pointerEvents = 'none';
      await reply(renderer.setVideo(video));
    }
    stopDensityWatch = watchSubtitleDensity(canvas, () => {
      drawing = drawing.then(async () => {
        if (!closed && !signal.aborted) await reply(renderer.resize(true));
      }).catch(failed);
    });
    await draw(true);
    lifetime.signal.throwIfAborted();
    if (surface || options.readDialogues) animation.request(tick);
    attached = true;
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
