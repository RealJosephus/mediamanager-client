import { readSubtitleFontFaces } from './subtitle-fonts.ts';

export interface AssOverlayOptions {
  video: HTMLVideoElement;
  subtitles: string;
  loadFontAttachments?: (signal: AbortSignal) => Promise<readonly Uint8Array[]>;
  signal?: AbortSignal;
}

/** Call only when an ASS or SSA track is selected. An aborted selection releases its fonts and worker. */
export async function createAssOverlay(options: AssOverlayOptions) {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const [{ default: JASSUB }, attachments] = await Promise.all([
    import('jassub'), options.loadFontAttachments?.(signal) ?? [],
  ]);
  signal.throwIfAborted();
  const registry = options.video.ownerDocument.fonts;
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
  const renderer = new JASSUB({ video: options.video, subContent: options.subtitles, fonts, queryFonts: false });
  let closed: Promise<void> | undefined;
  function destroy() {
    signal.removeEventListener('abort', onAbort);
    for (const face of registered) registry.delete(face);
    return closed ??= renderer.destroy();
  }
  function onAbort() { void destroy().catch(() => {}); }
  try {
    for (const face of registered) registry.add(face);
    signal.addEventListener('abort', onAbort, { once: true });
    await renderer.ready;
    signal.throwIfAborted();
    return { destroy, rejectedFonts };
  } catch (error) {
    await destroy().catch(() => {});
    throw error;
  }
}
