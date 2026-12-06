import { mediaTrackLabel, message as t } from '@mediamanager/i18n';
import { maxVobSubBytes, readVobSubTracks, type LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import { readSubtitleText } from '@mediamanager/libmedia-custom/subtitle-text';
import type { FilePlayback } from './file-player';

export async function prepareSubtitleFiles(captions: readonly LocalCaption[], signal: AbortSignal) {
  const plain: LocalCaption[] = [], overlays: LocalCaption[] = [];
  for (const caption of captions) {
    if (!/\.(?:ass|ssa|sup|mks|idx)$/i.test(caption.input.name)) { plain.push(caption); continue; }
    if (!caption.vobSubData || caption.input.size > maxVobSubBytes - caption.vobSubData.size) { overlays.push(caption); continue; }
    const entries = await readVobSubTracks(caption.input, signal).catch(() => []);
    signal.throwIfAborted();
    // A headerless or unreadable index still has a selectable track and the usual playback error handling.
    if (!entries.length) { overlays.push(caption); continue; }
    for (const entry of entries) {
      const language = entry.language === '--' ? caption.language : entry.language;
      const label = entries.length > 1 || entry.title
        ? caption.label + ' · ' + mediaTrackLabel({ title: entry.title, language }, entry.index + 1) : caption.label;
      overlays.push({ ...caption, input: entry.input, language, label });
    }
  }
  return { plain, overlays };
}

export async function readSubtitleFonts(file: Blob, streams: readonly { mediaType: string; metadata: Record<string, unknown> }[],
  signal: AbortSignal) {
  const fonts: Uint8Array[] = [];
  for (const { mediaType, metadata } of streams) {
    if (mediaType !== 'Attachment' || metadata.attachmentOffset == null || metadata.attachmentLength == null) continue;
    const offset = Number(metadata.attachmentOffset), length = Number(metadata.attachmentLength);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || length > file.size - offset) continue;
    signal.throwIfAborted();
    fonts.push(new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()));
    signal.throwIfAborted();
  }
  return fonts;
}

export async function withSubtitleOverlays(session: FilePlayback, container: HTMLElement, files: readonly LocalCaption[],
  signal: AbortSignal, onError: (message: string) => void): Promise<FilePlayback> {
  const original = session.captions;
  const embedded = original?.tracks.filter(track => track.styled) ?? [];
  if (!files.length && !embedded.length) return session;
  const first = Math.max(-1, ...(original?.tracks.map(track => track.id) ?? [])) + 1;
  const tracks = files.map((file, i) => ({ id: first + i, label: file.label }));
  let active: AbortController | undefined;
  let overlay: { destroy(): void | Promise<void>; delay(milliseconds: number): void | Promise<void> } | undefined;
  let selected = -1, milliseconds = 0, pending = Promise.resolve();
  function abort() { active?.abort(); }
  function reportUnreadable(file: LocalCaption) {
    selected = -1;
    onError(t('player:subtitleReadFailed', { name: file.label }));
  }
  signal.addEventListener('abort', abort, { once: true });

  const result: FilePlayback = { ...session, captions: {
    tracks: [...(original?.tracks ?? []), ...tracks],
    selected: () => selected !== -1 ? selected : original?.selected() ?? -1,
    select(id) {
      abort();
      const request = active = new AbortController();
      pending = pending.catch(() => {}).then(async () => {
        await overlay?.destroy();
        if (embedded.some(track => track.id === selected)) original?.ass?.delegate(false);
        overlay = undefined; selected = -1;
        if (request.signal.aborted || signal.aborted) return;
        const file = files[id - first];
        const feed = embedded.some(track => track.id === id) ? original?.ass : undefined;
        if (!file && !feed) { await original?.select(id); return; }
        await original?.select(feed ? id : -1);
        const video = session.video;
        const surface = { container, frame: session.subtitleFrame ?? (() => ({ time: session.state().time, width: 0, height: 0 })) };
        try {
          if (file && /\.(?:sup|mks|idx)$/i.test(file.input.name)) {
            const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
            overlay = await createBitmapOverlay({ ...surface, video, file: file.input, vobSubData: file.vobSubData, signal: request.signal,
              onError: () => { if (!request.signal.aborted) reportUnreadable(file); } });
          } else {
            const [{ createAssOverlay }, subtitles] = await Promise.all([
              import('@mediamanager/libmedia-custom/ass-overlay'), file ? readSubtitleText(file.input) : feed?.read(-1, 0)?.header,
            ]);
            if (request.signal.aborted || signal.aborted) return;
            if (!subtitles) throw Error(t('player:invalidSubtitleHeader'));
            overlay = await createAssOverlay({ ...(video ? { video } : { surface }), subtitles, readDialogues: feed?.read,
              loadFontAttachments: session.loadSubtitleFonts, signal: request.signal });
          }
          if (milliseconds) await overlay.delay(milliseconds);
          if (!request.signal.aborted) { selected = id; feed?.delegate(true); }
        } catch (error) {
          if (request.signal.aborted) return;
          await overlay?.destroy();
          overlay = undefined;
          if (file) reportUnreadable(file);
          else throw error;
        }
      });
      return pending;
    },
    async delay(value) {
      if (!Number.isFinite(value)) throw new RangeError(t('player:invalidSubtitleDelay'));
      milliseconds = value;
      await original?.delay(value);
      await overlay?.delay(value);
    },
  }, async destroy() {
    signal.removeEventListener('abort', abort);
    abort();
    try { await pending.catch(() => {}); await overlay?.destroy(); }
    finally { await session.destroy(); }
  } };
  const initial = original?.selected();
  if (initial !== undefined && embedded.some(track => track.id === initial)) {
    try { await result.captions!.select(initial); }
    catch (error) { if (!signal.aborted) onError(String(error)); }
  }
  return result;
}
