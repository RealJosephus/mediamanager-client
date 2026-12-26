import { mediaTrackLabel, message as t } from '@mediamanager/i18n';
import { maxVobSubBytes, readVobSubTracks, type LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import { readRemoteSubtitle, type RemoteSubtitleFormat } from '@mediamanager/libmedia-custom/remote-subtitle';
import { subRipToWebVtt } from '@mediamanager/libmedia-custom/subrip';
import { readRemoteSubtitleFonts, readSubtitleFonts } from '@mediamanager/libmedia-custom/subtitle-fonts';
import { parseWebVttCues, readSubtitleText, utf8WebVtt, type TextCue } from '@mediamanager/libmedia-custom/subtitle-text';
import type { FilePlayback } from './file-player';
import { createCueDelay } from './video-cues';

export { parseWebVttCues, readRemoteSubtitleFonts, readSubtitleFonts };

export interface RemoteCaption {
  index: number;
  label: string;
  language?: string;
  format: RemoteSubtitleFormat;
  url: string;
  vobSub?: { url: string; track: number };
}

function createVideoTextOverlay(video: HTMLVideoElement, file: File, label: string, language: string, onError?: () => void) {
  const element = video.ownerDocument.createElement('track');
  const url = URL.createObjectURL(file);
  const shift = createCueDelay();
  const events = new AbortController();
  let seconds = 0;
  const apply = () => shift(element.track, seconds);
  element.kind = 'subtitles';
  element.label = label;
  element.srclang = language;
  element.src = url;
  element.addEventListener('load', () => { if (seconds) apply(); }, { signal: events.signal });
  element.addEventListener('error', () => {
    if (events.signal.aborted) return;
    element.track.mode = 'disabled';
    onError?.();
  }, { signal: events.signal });
  video.append(element);
  element.track.mode = 'showing';
  return {
    delay(milliseconds: number) { seconds = milliseconds / 1000; apply(); },
    destroy() {
      events.abort();
      element.track.mode = 'disabled';
      element.remove();
      URL.revokeObjectURL(url);
    },
  };
}

function createCanvasTextOverlay(container: HTMLElement, frame: () => { time: number }, cues: readonly TextCue[]) {
  const node = container.ownerDocument.createElement('div');
  node.className = 'text-subtitle-overlay';
  node.setAttribute('data-plain-captions', '');
  node.setAttribute('aria-hidden', 'true');
  container.append(node);
  // Precompute prefix max end-time so active cue lookup can binary-search start times and stop early.
  const maxEnd = new Float64Array(cues.length);
  let runningMax = -Infinity;
  for (let i = 0; i < cues.length; i++) {
    runningMax = Math.max(runningMax, cues[i]!.end);
    maxEnd[i] = runningMax;
  }
  let delaySeconds = 0, lastText = '', raf = 0, closed = false;
  function activeTextAt(now: number): string {
    if (!cues.length) return '';
    // Binary search last cue with cue.start <= now.
    let low = 0, high = cues.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (cues[mid]!.start <= now) low = mid + 1;
      else high = mid;
    }
    const lines: string[] = [];
    for (let i = low - 1; i >= 0; i--) {
      if (maxEnd[i]! <= now) break;
      const cue = cues[i]!;
      if (now < cue.end) lines.push(cue.text);
    }
    return lines.reverse().join('\n');
  }
  function render() {
    if (closed) return;
    const now = frame().time - delaySeconds;
    const active = activeTextAt(now);
    if (active !== lastText) {
      lastText = active;
      node.textContent = active;
      node.hidden = !active;
    }
    raf = requestAnimationFrame(render);
  }
  node.hidden = true;
  raf = requestAnimationFrame(render);
  return {
    delay(milliseconds: number) { delaySeconds = milliseconds / 1000; },
    destroy() { closed = true; cancelAnimationFrame(raf); node.remove(); },
  };
}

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

export async function withSubtitleOverlays(session: FilePlayback, container: HTMLElement, files: readonly LocalCaption[],
  signal: AbortSignal, onError: (message: string) => void, remote: readonly RemoteCaption[] = []): Promise<FilePlayback> {
  const original = session.captions;
  const embedded = original?.tracks.filter(track => track.styled || track.bitmap) ?? [];
  if (!files.length && !embedded.length && !remote.length) return session;
  const first = Math.max(-1, ...(original?.tracks.map(track => track.id) ?? [])) + 1;
  const fileTracks = files.map((file, i) => ({ id: first + i, external: true, label: file.label, language: file.language }));
  const remoteFirst = first + files.length;
  const remoteTracks = remote.map((entry, i) => ({ id: remoteFirst + i, index: entry.index, external: true, label: entry.label, language: entry.language }));
  const cachedRemote = new Map<number | string, File>();
  let cachedBytes = 0;
  // A playback may expose multiple renditions of one source stream. Cache
  // completed files by the selected option and bound the whole session.
  function remember(id: number | string, file: File) {
    cachedBytes -= cachedRemote.get(id)?.size ?? 0;
    cachedRemote.delete(id);
    cachedRemote.set(id, file);
    cachedBytes += file.size;
    for (const [oldest, entry] of cachedRemote) {
      if (cachedBytes <= maxVobSubBytes && cachedRemote.size <= 16) break;
      cachedBytes -= entry.size;
      cachedRemote.delete(oldest);
    }
  }
  let active: AbortController | undefined;
  let overlay: { destroy(): void | Promise<void>; delay(milliseconds: number): void | Promise<void> } | undefined;
  let selected = -1, milliseconds = 0, pending = Promise.resolve();
  function abort() { active?.abort(); }
  function reportUnreadable(label: string) {
    selected = -1;
    onError(t('player:subtitleReadFailed', { name: label }));
  }
  signal.addEventListener('abort', abort, { once: true });

  const result: FilePlayback = { ...session, captions: {
    tracks: [...(original?.tracks ?? []), ...fileTracks, ...remoteTracks],
    selected: () => selected !== -1 ? selected : original?.selected() ?? -1,
    select(id) {
      abort();
      const request = active = new AbortController();
      pending = pending.catch(() => {}).then(async () => {
        await overlay?.destroy();
        if (embedded.some(track => track.id === selected && track.styled)) original?.ass?.delegate(false);
        overlay = undefined; selected = -1;
        if (request.signal.aborted || signal.aborted) return;
        const file = id >= first && id < remoteFirst ? files[id - first] : undefined;
        const remoteEntry = id >= remoteFirst ? remote[id - remoteFirst] : undefined;
        const track = embedded.find(track => track.id === id);
        const feed = track?.styled ? original?.ass : undefined;
        const bitmaps = track?.bitmap ? original?.readBitmaps : undefined;
        if (!file && !remoteEntry && !feed && !bitmaps) { await original?.select(id); return; }
        await original?.select(feed || bitmaps ? id : -1);
        const video = session.video;
        const surface = { container, frame: session.subtitleFrame ?? (() => ({ time: session.state().time, width: 0, height: 0 })) };
        try {
          if (bitmaps && track) {
            const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
            if (request.signal.aborted || signal.aborted) return;
            overlay = await createBitmapOverlay({ ...surface, video, signal: request.signal, read: bitmaps,
              onError: () => {
                if (request.signal.aborted) return;
                void original?.select(-1).catch(() => undefined);
                reportUnreadable(track.label);
              } });
          } else if (remoteEntry?.format === 'idx') {
            const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
            const { url, vobSub } = remoteEntry;
            if (!vobSub || new URL(url).origin !== new URL(vobSub.url).origin) throw Error('Invalid VobSub file pair');
            const index = cachedRemote.get(url) ?? await readRemoteSubtitle(url, 'idx', request.signal);
            const entry = (await readVobSubTracks(index, request.signal))[vobSub.track];
            if (!entry) throw Error('VobSub track unavailable');
            const data = cachedRemote.get(vobSub.url) ?? await readRemoteSubtitle(vobSub.url, 'sub', request.signal,
              undefined, fetch, maxVobSubBytes - index.size);
            if (request.signal.aborted || signal.aborted) return;
            if (data.size + index.size > maxVobSubBytes) throw Error('VobSub file pair exceeds size limit');
            remember(url, index);
            remember(vobSub.url, data);
            overlay = await createBitmapOverlay({ ...surface, video, signal: request.signal, file: entry.input, vobSubData: data,
              onError: () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); } });
          } else if (remoteEntry && (remoteEntry.format === 'sup' || remoteEntry.format === 'mks')) {
            const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
            if (request.signal.aborted || signal.aborted) return;
            const cached = cachedRemote.get(id);
            if (cached) remember(id, cached);
            overlay = await createBitmapOverlay({ ...surface, video, signal: request.signal,
              ...(cached ? { file: cached } : { remote: { url: remoteEntry.url, format: remoteEntry.format } }),
              onComplete: file => { if (!request.signal.aborted && !signal.aborted) remember(id, file); },
              onError: () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); } });
          } else if (remoteEntry) {
            const remoteFile = cachedRemote.get(id) ?? await readRemoteSubtitle(remoteEntry.url, remoteEntry.format, request.signal);
            if (request.signal.aborted || signal.aborted) return;
            remember(id, remoteFile);
            if (remoteEntry.format === 'vtt' || remoteEntry.format === 'srt') {
              const vttFile = remoteEntry.format === 'srt' ? await subRipToWebVtt(remoteFile) : await utf8WebVtt(remoteFile);
              if (request.signal.aborted || signal.aborted) return;
              if (video) overlay = createVideoTextOverlay(video, vttFile, remoteEntry.label, remoteEntry.language ?? '',
                () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); });
              else overlay = createCanvasTextOverlay(container, surface.frame, parseWebVttCues(await readSubtitleText(vttFile)));
            } else {
              const [{ createAssOverlay }, subtitles] = await Promise.all([
                import('@mediamanager/libmedia-custom/ass-overlay'), readSubtitleText(remoteFile),
              ]);
              if (request.signal.aborted || signal.aborted) return;
              if (!subtitles) throw Error(t('player:invalidSubtitleHeader'));
              overlay = await createAssOverlay({ ...(video ? { video } : { surface }), subtitles,
                loadFontAttachments: session.loadSubtitleFonts, signal: request.signal });
            }
          } else if (file && /\.(?:sup|mks|idx)$/i.test(file.input.name)) {
            const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
            overlay = await createBitmapOverlay({ ...surface, video, file: file.input, vobSubData: file.vobSubData, signal: request.signal,
              onError: () => { if (!request.signal.aborted) reportUnreadable(file.label); } });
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
          if (bitmaps && track) {
            await original?.select(-1);
            reportUnreadable(track.label);
          } else if (error instanceof DOMException && error.name === 'NotSupportedError') {
            if (feed) await original?.select(-1);
            onError(t('player:subtitleUnavailable'));
          } else if (file) reportUnreadable(file.label);
          else if (remoteEntry) reportUnreadable(remoteEntry.label);
          else throw error;
        }
      });
      return pending;
    },
    async delay(value) {
      if (!Number.isFinite(value)) throw new RangeError(t('player:invalidSubtitleDelay'));
      try {
        await original?.delay(value);
        await overlay?.delay(value);
        milliseconds = value;
      } catch (reason) {
        await Promise.allSettled([async () => original?.delay(milliseconds), async () => overlay?.delay(milliseconds)].map(reset => reset()));
        throw reason;
      }
    },
  }, async destroy() {
    signal.removeEventListener('abort', abort);
    abort();
    try { await pending.catch(() => {}); await overlay?.destroy(); }
    finally { cachedRemote.clear(); cachedBytes = 0; await session.destroy(); }
  } };
  const initial = original?.selected();
  if (initial !== undefined && embedded.some(track => track.id === initial)) {
    try { await result.captions!.select(initial); }
    catch (error) { if (!signal.aborted) onError(String(error)); }
  }
  return result;
}
