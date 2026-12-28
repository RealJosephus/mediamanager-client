import { mediaTrackLabel, message as t } from '@mediamanager/i18n';
import { inspectBitmapSidecar, maxVobSubBytes, readVobSubTracks, type LocalCaption } from '@mediamanager/libmedia-custom/local-library';
import { readRemoteSubtitle, type RemoteSubtitleFormat } from '@mediamanager/libmedia-custom/remote-subtitle';
import type { SourceMediaRangeHeaders } from '@mediamanager/plugin-sdk';
import { subRipToWebVtt } from '@mediamanager/libmedia-custom/subrip';
import { readRemoteSubtitleFonts, readSubtitleFonts } from '@mediamanager/libmedia-custom/subtitle-fonts';
import { parseWebVttCues, readSubtitleText, utf8WebVtt, type TextCue } from '@mediamanager/libmedia-custom/subtitle-text';
import type { CaptionSlot, FilePlayback, TimedCaption } from './file-player';
import { defaultSubtitleLayout, swapSubtitleLayout, validSubtitleLayout, type SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { subtitleFrameClock, type SubtitleInk } from '@mediamanager/libmedia-custom/subtitle-ink';
import { subtitleOutput } from './subtitle-output';
import { createSubtitleScene, type SceneSource } from './subtitle-scene';
import { createCueDelay, createTimedCueReader } from './video-cues';

export { parseWebVttCues, readRemoteSubtitleFonts, readSubtitleFonts };

export interface RemoteCaption {
  rangeHeaders?: SourceMediaRangeHeaders;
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
  const shift = createCueDelay(), read = createTimedCueReader();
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
    text: {
      delegate(value: boolean) { if (!events.signal.aborted) element.track.mode = value ? 'hidden' : 'showing'; },
      read: (time: number, ahead: number) => read(element.track, time, ahead, seconds * 1000),
    },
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
  const timed = cues.map(cue => ({ ...cue, start: cue.start * 1000, end: cue.end * 1000, text: cue.payload ?? cue.text, webvtt: !!cue.payload }));
  let previous: TimedCaption[] = [], delegated = false;
  function read(time: number, ahead: number) {
    const now = time - delaySeconds * 1000;
    let low = 0, high = timed.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (timed[mid]!.start <= now + ahead) low = mid + 1;
      else high = mid;
    }
    const result = [];
    for (let i = low - 1; i >= 0 && maxEnd[i]! * 1000 > now - 350; i--) if (timed[i]!.end > now - 350) result.push(timed[i]!);
    result.reverse();
    if (previous.length !== result.length || result.some((item, i) => previous[i] !== item)) previous = result;
    return previous;
  }
  const raf = subtitleFrameClock(container);
  let delaySeconds = 0, lastText = '', closed = false;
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
      node.hidden = delegated || !active;
    }
    raf.request(render);
  }
  node.hidden = true;
  raf.request(render);
  return {
    text: { read, delegate(value: boolean) { delegated = value; node.hidden = delegated || !lastText; } },
    delay(milliseconds: number) { delaySeconds = milliseconds / 1000; },
    destroy() { closed = true; raf.destroy(); node.remove(); },
  };
}

export async function prepareSubtitleFiles(captions: readonly LocalCaption[], signal: AbortSignal) {
  const plain: LocalCaption[] = [], overlays: LocalCaption[] = [];
  for (const caption of captions) {
    if (!/\.(?:ass|ssa|sup|mks|idx|dvb|dvbsub|ttml|dfxp|smi|sami)$/i.test(caption.input.name)) { plain.push(caption); continue; }
    if (/\.(?:smi|sami)$/i.test(caption.input.name)) {
      const { inspectSami } = await import('@mediamanager/libmedia-custom/document-subtitles');
      const channels = await inspectSami(caption.input, signal).catch(() => []);
      signal.throwIfAborted();
      if (!channels.length) overlays.push(caption);
      for (const [ordinal, track] of channels.entries()) {
        const language = track.language || caption.language;
        const label = track.title ? caption.label + ' · ' + mediaTrackLabel({ title: track.title, language }, ordinal + 1) : caption.label;
        overlays.push({ ...caption, samiChannel: track.channel, label, language });
      }
      continue;
    }
    if (/\.mks$/i.test(caption.input.name) && caption.input.size <= maxVobSubBytes) {
      const tracks = await inspectBitmapSidecar(caption.input, signal).catch(() => []);
      signal.throwIfAborted();
      if (tracks.length > 1) {
        for (const [ordinal, track] of tracks.entries()) {
          const language = track.language || caption.language;
          const label = caption.label + ' · ' + mediaTrackLabel({ title: track.name, language }, ordinal + 1);
          overlays.push({ ...caption, mksTrack: track.number, label, language });
        }
        continue;
      }
    }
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
  signal: AbortSignal, onError: (message: string) => void, remote: readonly RemoteCaption[] = [], documentOutput = true): Promise<FilePlayback> {
  const original = session.captions;
  const embedded = original?.tracks.filter(track => track.styled || track.bitmap || track.document) ?? [];
  const dynamic = !!original?.observeTracks || remote.some(entry => entry.format === 'sami');
  if (!dynamic && !files.length && !embedded.length && !remote.length && (original?.tracks.length ?? 0) < 2) return session;
  // Late video services are assigned engine ids independently of local
  // sidecars. Keep the two namespaces disjoint across the whole playback.
  const first = Math.max(dynamic ? 0x5fffffff : -1, ...(original?.tracks.map(track => track.id) ?? [])) + 1;
  const fileTracks = files.map((file, i) => ({ id: first + i, external: true, label: file.label, language: file.language }));
  const remoteFirst = first + files.length;
  const entries = remote.map((entry, i) => ({ entry, owner: remoteFirst + i, channel: undefined as string | undefined }));
  const remoteTracks: NonNullable<FilePlayback['captions']>['tracks'] = remote.map((entry, i) => ({
    id: remoteFirst + i, index: entry.index, external: true, label: entry.label, language: entry.language,
  }));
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
  let seeking = 0;
  type Overlay = { hold?(active: boolean): void; destroy(): void | Promise<void>; delay(milliseconds: number): void | Promise<void>; text?: CaptionSlot['text'] };
  const tracks: NonNullable<FilePlayback['captions']>['tracks'] = [...(original?.tracks ?? []), ...fileTracks, ...remoteTracks];
  const clock = () => session.video?.currentTime ?? session.subtitleFrame?.().time ?? session.state().time;
  const scene = createSubtitleScene(container, clock);
  let layout: SubtitleLayout = defaultSubtitleLayout;
  let closed = false, paired = false;
  const loaders = new AbortController();
  let fonts: Promise<Uint8Array[]> | undefined;
  const loadFontAttachments = session.loadSubtitleFonts ? async (owner: AbortSignal) => {
    owner.throwIfAborted();
    const result = await (fonts ??= session.loadSubtitleFonts!(loaders.signal).catch(error => { fonts = undefined; throw error; }));
    owner.throwIfAborted();
    return result;
  } : undefined;
  type Slot = 0 | 1;
  const engine = (index: Slot) => index ? original?.secondary : original;
  const createState = (index: Slot) => ({
    index, selected: engine(index)?.selected() ?? -1, milliseconds: original?.delayMs?.(index) ?? 0,
    pending: Promise.resolve(), active: undefined as AbortController | undefined, target: undefined as number | undefined,
    overlay: undefined as Overlay | undefined, ink: undefined as SubtitleInk | undefined, adjusting: false,
  });
  const slots = [createState(0), createState(1)] as const;
  type State = typeof slots[number];
  const stateFor = (index: Slot) => slots.find(s => s.index === index)!;
  function refresh() {
    if (closed || signal.aborted) return;
    paired = slots.every(s => s.selected !== -1);
    const sources = ([0, 1] as const).map(index => {
      const state = stateFor(index), source = engine(index);
      const track = tracks.find(entry => entry.id === state.selected);
      const simple = !state.overlay && state.selected !== -1 && !track?.styled && !track?.bitmap;
      const text = state.overlay?.text ?? (simple ? source?.text : undefined);
      source?.text?.delegate(paired && simple);
      state.overlay?.text?.delegate(paired);
      return { ink: () => state.ink, delay: () => state.milliseconds, text, label: track?.label ?? '', language: track?.language };
    });
    scene.configure(paired ? sources as [SceneSource, SceneSource] : undefined, layout);
  }

  async function release(state: State) {
    const { overlay, selected } = state;
    state.overlay = state.ink = undefined;
    state.selected = -1;
    if (embedded.some(track => track.id === selected && track.styled)) engine(state.index)?.ass?.delegate(false);
    await overlay?.destroy();
  }

  async function mount(state: State, id: number, request: AbortController) {
    const current = () => engine(state.index);
    const live = () => state.active === request && !request.signal.aborted && !signal.aborted && !closed;
    const onInk = (value?: SubtitleInk) => {
      if (!live()) return;
      state.ink = value;
      scene.invalidate();
    };
    const reportUnreadable = (label: string) => {
      if (!live()) return;
      // An HTML track can fail after it has already been attached. Detach
      // this slot before refreshing, or delegation could show it again.
      request.abort();
      void release(state).catch(() => {});
      refresh();
      onError(t('player:subtitleReadFailed', { name: label }));
    };
    await release(state);
    if (!live()) return;
    const file = id >= first && id < remoteFirst ? files[id - first] : undefined;
    const binding = id >= remoteFirst ? entries[id - remoteFirst] : undefined;
    const remoteEntry = binding?.entry;
    const track = tracks.find(track => track.id === id);
    // Resolve the current slot for every packet. An atomic exchange moves an
    // already-running decoder, worker, font set and clock without reloading.
    const feed = track?.styled && current()?.ass ? {
      read: (generation: number, count: number) => current()?.ass?.read(generation, count) ?? null,
      delegate: (value: boolean) => current()?.ass?.delegate(value),
    } : undefined;
    const bitmaps = track?.bitmap && current()?.readBitmaps ?
      (generation: number) => current()?.readBitmaps?.(generation) ?? null : undefined;
    const internal = !file && !remoteEntry;
    if (internal && id !== -1 && !current()) throw Error(t('player:subtitleUnavailable'));
    await current()?.select(internal ? id : -1, request.signal);
    if (!live()) return;
    // A manifest rendition's transport may become known only after the
    // selected channel returns its first segment.
    const document = internal && id !== -1 ? current()?.documentFormat?.() : undefined;
    if (internal && !feed && !bitmaps && !document) {
      state.selected = current()?.selected() ?? -1;
      return;
    }
    const video = session.video;
    const surface = { container, frame: session.subtitleFrame ?? (() => ({ time: session.state().time, width: 0, height: 0 })) };
    let overlay: Overlay | undefined;
    try {
      if (document && track) {
        const { createDocumentOverlay } = await import('@mediamanager/libmedia-custom/document-subtitles');
        if (!live()) return;
        overlay = await createDocumentOverlay({ ...surface, video, format: document, language: track.language,
          read: generation => current()?.readDocuments?.(generation) ?? null, signal: request.signal, onInk,
          onError: () => {
            if (!live()) return;
            void current()?.select(-1).catch(() => undefined);
            reportUnreadable(track.label);
          } });
      } else if (bitmaps && track) {
        const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
        if (request.signal.aborted || signal.aborted) return;
        overlay = await createBitmapOverlay({ ...surface, onInk, video, signal: request.signal, read: bitmaps,
          onError: () => {
            if (request.signal.aborted) return;
            void current()?.select(-1).catch(() => undefined);
            reportUnreadable(track.label);
          } });
      } else if (file && /\.(?:smi|sami|ttml|dfxp)$/i.test(file.input.name)) {
        const { createDocumentOverlay } = await import('@mediamanager/libmedia-custom/document-subtitles');
        if (!live()) return;
        overlay = await createDocumentOverlay({ ...surface, video, file: file.input, language: file.language,
          channel: file.samiChannel, signal: request.signal, onInk, onError: () => reportUnreadable(file.label) });
      } else if (binding && remoteEntry && (remoteEntry.format === 'sami' || remoteEntry.format === 'ttml')) {
        const [{ createDocumentOverlay, inspectSami }, input] = await Promise.all([
          import('@mediamanager/libmedia-custom/document-subtitles'),
          cachedRemote.get(binding.owner) ?? readRemoteSubtitle(remoteEntry.url, remoteEntry.format, request.signal, remoteEntry.rangeHeaders),
        ]);
        if (!live()) return;
        remember(binding.owner, input);
        if (remoteEntry.format === 'sami' && binding.channel === undefined) {
          const channels = await inspectSami(input, request.signal);
          if (!live()) return;
          const preferred = remoteEntry.language?.toLowerCase().split('-')[0];
          const chosen = channels.find(t => preferred && t.language?.toLowerCase().split('-')[0] === preferred) ?? channels[0]!;
          // A single authorized file can contain several language classes.
          // Only the original stream has an upstream selection identifier.
          if (binding.channel === undefined) {
            binding.channel = chosen.channel;
            for (const [ordinal, track] of channels.entries()) {
              const own = track.channel === chosen.channel;
              const sami = { index: remoteEntry.index, channel: track.channel };
              const language = track.language || remoteEntry.language;
              const label = track.title ? remoteEntry.label + ' · ' + mediaTrackLabel({ title: track.title, language }, ordinal + 1) : remoteEntry.label;
              if (own) {
                Object.assign(remoteTracks[id - remoteFirst]!, { language, label, sami });
              } else {
                remoteTracks.push({ id: remoteFirst + entries.length, external: true, language, label, sami });
                entries.push({ owner: binding.owner, entry: { ...remoteEntry, label, language }, channel: track.channel });
              }
            }
            updateTracks();
          }
        }
        overlay = await createDocumentOverlay({ ...surface, video, file: input, language: remoteEntry.language,
          channel: binding.channel, signal: request.signal, onInk, onError: () => reportUnreadable(remoteEntry.label) });
      } else if (remoteEntry?.format === 'idx') {
        const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
        const { url, vobSub } = remoteEntry;
        if (!vobSub || new URL(url).origin !== new URL(vobSub.url).origin) throw Error('Invalid VobSub file pair');
        const index = cachedRemote.get(url) ?? await readRemoteSubtitle(url, 'idx', request.signal, remoteEntry.rangeHeaders);
        const entry = (await readVobSubTracks(index, request.signal))[vobSub.track];
        if (!entry) throw Error('VobSub track unavailable');
        const data = cachedRemote.get(vobSub.url) ?? await readRemoteSubtitle(vobSub.url, 'sub', request.signal, remoteEntry.rangeHeaders,
          undefined, fetch, maxVobSubBytes - index.size);
        if (request.signal.aborted || signal.aborted) return;
        if (data.size + index.size > maxVobSubBytes) throw Error('VobSub file pair exceeds size limit');
        remember(url, index);
        remember(vobSub.url, data);
        overlay = await createBitmapOverlay({ ...surface, onInk, video, signal: request.signal, file: entry.input, vobSubData: data,
          onError: () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); } });
      } else if (remoteEntry && (remoteEntry.format === 'sup' || remoteEntry.format === 'mks')) {
        const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
        if (request.signal.aborted || signal.aborted) return;
        const cached = cachedRemote.get(id);
        if (cached) remember(id, cached);
        overlay = await createBitmapOverlay({ ...surface, onInk, video, signal: request.signal,
          ...(cached ? { file: cached } : { remote: { url: remoteEntry.url, format: remoteEntry.format, rangeHeaders: remoteEntry.rangeHeaders } }),
          onComplete: file => { if (!request.signal.aborted && !signal.aborted) remember(id, file); },
          onError: () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); } });
      } else if (remoteEntry) {
        const remoteFile = cachedRemote.get(id) ?? await readRemoteSubtitle(remoteEntry.url, remoteEntry.format, request.signal, remoteEntry.rangeHeaders);
        if (request.signal.aborted || signal.aborted) return;
        remember(id, remoteFile);
        if (remoteEntry.format === 'vtt' || remoteEntry.format === 'srt') {
          const vttFile = remoteEntry.format === 'srt' ? await subRipToWebVtt(remoteFile) : await utf8WebVtt(remoteFile);
          if (request.signal.aborted || signal.aborted) return;
          if (video) overlay = createVideoTextOverlay(video, vttFile, remoteEntry.label, remoteEntry.language ?? '',
            () => { if (!request.signal.aborted) reportUnreadable(remoteEntry.label); });
          else overlay = createCanvasTextOverlay(container, surface.frame, parseWebVttCues(await readSubtitleText(vttFile), true));
        } else {
          const [{ createAssOverlay }, subtitles] = await Promise.all([
            import('@mediamanager/libmedia-custom/ass-overlay'), readSubtitleText(remoteFile),
          ]);
          if (request.signal.aborted || signal.aborted) return;
          if (!subtitles) throw Error(t('player:invalidSubtitleHeader'));
          overlay = await createAssOverlay({ ...(video ? { video } : { surface }), subtitles,
            loadFontAttachments, onInk, signal: request.signal, onError: () => reportUnreadable(remoteEntry.label) });
        }
      } else if (file && /\.(?:sup|mks|idx|dvb|dvbsub)$/i.test(file.input.name)) {
        const { createBitmapOverlay } = await import('@mediamanager/libmedia-custom/bitmap-overlay');
        overlay = await createBitmapOverlay({ ...surface, onInk, video, file: file.input, mksTrack: file.mksTrack, vobSubData: file.vobSubData, signal: request.signal,
          onError: () => { if (!request.signal.aborted) reportUnreadable(file.label); } });
      } else {
        const [{ createAssOverlay }, subtitles] = await Promise.all([
          import('@mediamanager/libmedia-custom/ass-overlay'), file ? readSubtitleText(file.input) : feed?.read(-1, 0)?.header,
        ]);
        if (request.signal.aborted || signal.aborted) return;
        if (!subtitles) throw Error(t('player:invalidSubtitleHeader'));
        overlay = await createAssOverlay({ ...(video ? { video } : { surface }), subtitles, readDialogues: feed?.read,
          loadFontAttachments, onInk, signal: request.signal, onError: () => reportUnreadable((file ?? track)!.label) });
      }
      if (!live()) { await overlay.destroy(); return; }
      if (state.milliseconds) await overlay.delay(state.milliseconds);
      if (!live()) { await overlay.destroy(); return; }
      if (seeking) overlay.hold?.(true);
      state.overlay = overlay;
      state.selected = id;
      feed?.delegate(true);
    } catch (error) {
      await overlay?.destroy();
      if (!live()) return;
      if (feed || bitmaps || document) await current()?.select(-1);
      if (error instanceof DOMException && error.name === 'NotSupportedError') onError(t('player:subtitleUnavailable'));
      else if (file || remoteEntry || track) reportUnreadable((file ?? remoteEntry ?? track)!.label);
      else throw error;
    }
  }

  function select(index: Slot, id: number, rebind = false): Promise<void> {
    if (closed || signal.aborted) return Promise.resolve();
    if (id !== -1 && !tracks.some(track => track.id === id)) return Promise.reject(Error(t('player:subtitleUnavailable')));
    if (!rebind && id !== -1 && stateFor(index ? 0 : 1).selected === id) return swap();
    const state = stateFor(index);
    // The engine delivers embedded packets once per generation. Reselecting
    // an active track must keep the worker that already owns those packets.
    // Share an in-flight selection too, but never suppress an explicit rebind.
    if (!rebind && state.active && !state.active.signal.aborted && state.target === id) return state.pending;
    state.target = id;
    const previous = state.selected;
    state.active?.abort();
    const request = state.active = new AbortController();
    state.pending = state.pending.catch(() => {}).then(async () => {
      if (request.signal.aborted) return;
      try {
        await mount(state, id, request);
      } catch (reason) {
        if (request.signal.aborted || closed || signal.aborted) return;
        // A rendition fetch may fail before the engine releases its old
        // decoder. Rebind the old renderer or release its still-owned port.
        const actual = engine(index)?.selected() ?? -1;
        if (previous !== -1 && previous !== id) {
          try { await mount(state, previous, request); }
          catch { if (!request.signal.aborted) await engine(index)?.select(-1).catch(() => {}); }
        } else if (actual !== -1) {
          if (embedded.some(track => track.id === actual)) await engine(index)?.select(-1).catch(() => {});
          else state.selected = actual;
        }
        throw reason;
      } finally {
        if (!request.signal.aborted) {
          state.target = state.selected;
          refresh();
        }
      }
    });
    return state.pending;
  }

  async function swap() {
    await Promise.allSettled(slots.map(state => state.pending));
    if (closed || signal.aborted) return;
    if (original?.tracks.length && !original.swap) throw Error(t('player:subtitleUnavailable'));
    await original?.swap?.();
    for (const state of slots) state.index = state.index === 0 ? 1 : 0;
    layout = swapSubtitleLayout(layout);
    refresh();
  }

  function bind(index: Slot): CaptionSlot {
    return {
      selected: () => stateFor(index).selected,
      select: id => select(index, id),
      async delay(value) {
        if (!Number.isFinite(value)) throw new RangeError(t('player:invalidSubtitleDelay'));
        const state = stateFor(index);
        state.pending = state.pending.catch(() => {}).then(async () => {
          if (closed || signal.aborted || state.milliseconds === value) return;
          const source = engine(state.index), overlay = state.overlay;
          state.adjusting = !!overlay?.hold && (!!source?.documentFormat?.()
            || embedded.some(track => track.id === state.selected && track.bitmap));
          if (state.adjusting) overlay?.hold?.(true);
          try {
            await source?.delay(value);
            await overlay?.delay(value);
            state.milliseconds = value;
            scene.reset();
          } catch (reason) {
            await Promise.allSettled([async () => source?.delay(state.milliseconds), async () => overlay?.delay(state.milliseconds)]
              .map(reset => reset()));
            throw reason;
          } finally {
            if (state.adjusting && !seeking && !closed) overlay?.hold?.(false);
            state.adjusting = false;
          }
        });
        return state.pending;
      },
    };
  }
  function abort() {
    loaders.abort();
    for (const state of slots) state.active?.abort();
    scene.destroy();
  }
  function observeSeek() {
    session.video?.addEventListener('seeking', scene.reset, { signal: loaders.signal });
  }
  signal.addEventListener('abort', abort, { once: true });
  observeSeek();
  original?.observeDisabled?.(index => {
    const state = stateFor(index);
    if (!state.overlay && state.selected !== -1) { state.selected = -1; state.target = undefined; refresh(); }
  });
  const listeners = new Set<() => void>();
  function updateTracks() {
    if (closed || loaders.signal.aborted) return;
    const inner = original?.tracks ?? [];
    embedded.splice(0, embedded.length, ...inner.filter(track => track.styled || track.bitmap || track.document));
    tracks.splice(0, tracks.length, ...inner, ...fileTracks, ...remoteTracks);
    for (const listener of listeners) listener();
  }
  const unsubscribe = original?.observeTracks?.(updateTracks);
  loaders.signal.addEventListener('abort', () => {
    unsubscribe?.();
    listeners.clear();
  }, { once: true });
  const dual = (dynamic || tracks.length > 1) && (!original?.tracks.length || !!original.secondary);
  const secondary = dual ? bind(1) : undefined;
  const result: FilePlayback = { ...session,
    ...subtitleOutput(container, session, dual && documentOutput, loaders.signal, onError, () => paired, scene.reset),
    // A listener for future services does not by itself make a single
    // video element eligible for dual-subtitle document PiP.
    canPictureInPicture: () => !!session.pictureInPicture || tracks.length > 1,
    async seek(seconds) {
      // Both workers have independent frame callbacks. Invalidate the pair
      // before advancing the player clock, including for a paused seek.
      if (++seeking === 1) for (const slot of slots) slot.overlay?.hold?.(true);
      scene.reset();
      try { await session.seek(seconds); }
      finally {
        if (!--seeking && !closed) for (const slot of slots) if (!slot.adjusting) slot.overlay?.hold?.(false);
        scene.reset();
      }
    },
    captions: {
      tracks, ...bind(0),
      get secondary() { return tracks.length > 1 ? secondary : undefined; },
      observeTracks: dynamic ? callback => {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      } : undefined,
      delayMs: index => stateFor(index).milliseconds, swap,
      layout: () => ({ ...layout }),
      async setLayout(value) {
        if (!validSubtitleLayout(value)) throw Error(t('player:subtitleUnavailable'));
        layout = { ...value };
        refresh();
      },
      collision: scene.collision,
      async rebind() {
        observeSeek();
        await Promise.all(slots.map(state => state.selected === -1 ? undefined : select(state.index, state.selected, true)));
      },
    },
    async destroy() {
      closed = true;
      signal.removeEventListener('abort', abort);
      abort();
      try {
        await Promise.allSettled(slots.map(async state => {
          await state.pending.catch(() => {});
          await release(state);
        }));
      } finally {
        fonts = undefined;
        cachedRemote.clear();
        cachedBytes = 0;
        await session.destroy();
      }
    },
  };
  for (const state of slots) {
    if (state.selected === -1 || !embedded.some(track => track.id === state.selected) && !engine(state.index)?.documentFormat?.()) continue;
    try { await select(state.index, state.selected, true); }
    catch (error) { if (!signal.aborted) onError(String(error)); }
  }
  return result;
}
