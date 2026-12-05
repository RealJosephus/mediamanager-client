import { message as t } from '@mediamanager/i18n';
import type { createAssOverlay } from '@mediamanager/libmedia-custom/ass-overlay';
import type { LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import type { FilePlayback } from './file-player';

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

export async function withStyledCaptions(session: FilePlayback, container: HTMLElement, files: readonly LocalCaption[],
  signal: AbortSignal, onError: (message: string) => void): Promise<FilePlayback> {
  const original = session.captions;
  const embedded = original?.tracks.filter(track => track.styled) ?? [];
  if (!files.length && !embedded.length) return session;
  const first = Math.max(-1, ...(original?.tracks.map(track => track.id) ?? [])) + 1;
  const tracks = files.map((file, i) => ({ id: first + i, label: file.label }));
  let active: AbortController | undefined, overlay: Awaited<ReturnType<typeof createAssOverlay>> | undefined;
  let selected = -1, milliseconds = 0, pending = Promise.resolve();
  function abort() { active?.abort(); }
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
        const [{ createAssOverlay }, subtitles] = await Promise.all([
          import('@mediamanager/libmedia-custom/ass-overlay'), file ? file.input.text() : feed?.read(-1, 0)?.header,
        ]);
        if (request.signal.aborted || signal.aborted) return;
        if (!subtitles) throw Error(t('player:invalidSubtitleHeader'));
        const video = container.querySelector('video');
        const target = video ? { video } : { surface: { container, frame() {
          const stats = session.statistics();
          return { time: session.state().time, width: stats.width ?? 0, height: stats.height ?? 0 };
        } } };
        try {
          overlay = await createAssOverlay({ ...target, subtitles, readDialogues: feed?.read, loadFontAttachments: session.loadSubtitleFonts, signal: request.signal });
          if (milliseconds) await overlay.delay(milliseconds);
          if (!request.signal.aborted) { selected = id; feed?.delegate(true); }
        } catch (error) {
          if (!request.signal.aborted) throw error;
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
