import { message as t } from '@mediamanager/i18n';
import type { createAssOverlay } from '@mediamanager/libmedia-custom/ass-overlay';
import type { LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import type { FilePlayback } from './file-player';

export function withStyledCaptions(session: FilePlayback, container: HTMLElement, files: readonly LocalCaption[],
  signal: AbortSignal): FilePlayback {
  if (!files.length) return session;
  const original = session.captions;
  const first = Math.max(-1, ...(original?.tracks.map(track => track.id) ?? [])) + 1;
  const tracks = files.map((file, i) => ({ id: first + i, label: file.label }));
  let active: AbortController | undefined, overlay: Awaited<ReturnType<typeof createAssOverlay>> | undefined;
  let selected = -1, milliseconds = 0, pending = Promise.resolve();
  function abort() { active?.abort(); }
  signal.addEventListener('abort', abort, { once: true });

  return { ...session, captions: {
    tracks: [...(original?.tracks ?? []), ...tracks],
    selected: () => selected !== -1 ? selected : original?.selected() ?? -1,
    select(id) {
      abort();
      const request = active = new AbortController();
      pending = pending.catch(() => {}).then(async () => {
        await overlay?.destroy();
        overlay = undefined; selected = -1;
        if (request.signal.aborted || signal.aborted) return;
        const file = files[id - first];
        if (!file) { await original?.select(id); return; }
        await original?.select(-1);
        const [{ createAssOverlay }, subtitles] = await Promise.all([
          import('@mediamanager/libmedia-custom/ass-overlay'), file.input.text(),
        ]);
        if (request.signal.aborted || signal.aborted) return;
        const video = container.querySelector('video');
        const target = video ? { video } : { surface: { container, frame() {
          const stats = session.statistics();
          return { time: session.state().time, width: stats.width ?? 0, height: stats.height ?? 0 };
        } } };
        try {
          overlay = await createAssOverlay({ ...target, subtitles, signal: request.signal });
          await overlay.delay(milliseconds);
          if (!request.signal.aborted) selected = id;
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
}
