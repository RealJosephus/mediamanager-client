/** Percent offsets are in picture coordinates. Positive moves a track up. */
export interface SubtitleLayout {
  mode: 'auto' | 'split' | 'original' | 'bar';
  lock: 'none' | 'primary' | 'secondary';
  primaryMargin: number;
  secondaryMargin: number;
}

export const defaultSubtitleLayout: SubtitleLayout = Object.freeze({
  mode: 'auto', lock: 'none', primaryMargin: 0, secondaryMargin: 0,
});

export function validSubtitleLayout(value: unknown): value is SubtitleLayout {
  if (!value || typeof value !== 'object') return false;
  const { mode, lock, primaryMargin, secondaryMargin } = value as SubtitleLayout;
  return ['auto', 'original', 'split', 'bar'].includes(mode)
    && ['none', 'primary', 'secondary'].includes(lock)
    && [primaryMargin, secondaryMargin].every(n => Number.isInteger(n) && Math.abs(n) <= 90);
}

export function swapSubtitleLayout(layout: SubtitleLayout): SubtitleLayout {
  return { mode: layout.mode, primaryMargin: layout.secondaryMargin, secondaryMargin: layout.primaryMargin,
    lock: layout.lock === 'none' ? 'none' : layout.lock === 'primary' ? 'secondary' : 'primary' };
}

type ManifestStream = Pick<import('@mediamanager/plugin-sdk').SourcePreparedStream, 'mediaSourceId' | 'extension' | 'isHls'>;
interface ManifestTrack {
  id: number;
  title?: string | null;
  language?: string | null;
  forced?: boolean;
  hearingImpaired?: boolean;
  captionService?: string;
  external?: boolean;
}

/** In-memory only. A manifest rendition has no provider stream index and
 * the player may assign its old ID to another language on the next load. */
export interface ManifestSubtitle {
  edition: string;
  identity?: string;
}

function adaptive(stream: ManifestStream) {
  return stream.isHls || /^(m3u8|mpd)$/i.test(stream.extension ?? '');
}

function identity(track: ManifestTrack) {
  if (track.external) return;
  const language = track.language?.trim().toLowerCase().replaceAll('_', '-') || '';
  const title = track.title?.trim() || '';
  if ((!language || language === 'und') && !title && !track.captionService) return;
  if (language.length > 64 || title.length > 512 || /[?#]|:\/\/|(?:token|secret|api_key)=/i.test(title + language)) return;
  return JSON.stringify([language, title, track.captionService, !!track.forced, !!track.hearingImpaired]);
}

export function manifestSubtitle(stream: ManifestStream, tracks: readonly ManifestTrack[], id?: number): ManifestSubtitle | undefined {
  if (id === undefined || id === -1 || !adaptive(stream) || !stream.mediaSourceId) return;
  const selected = tracks.find(track => track.id === id);
  if (!selected || selected.external) return;
  const key = identity(selected);
  // Remember ambiguous selections as unavailable, so an unrelated default
  // cannot silently replace the user's choice on re-open.
  return { edition: stream.mediaSourceId, identity: key && tracks.filter(track => identity(track) === key).length === 1 ? key : undefined };
}

export function resolveManifestSubtitle(stream: ManifestStream, tracks: readonly ManifestTrack[], choice: ManifestSubtitle) {
  if (!choice.identity || !adaptive(stream) || stream.mediaSourceId !== choice.edition) return;
  const matching = tracks.filter(track => identity(track) === choice.identity);
  if (matching.length === 1) return matching[0]!.id;
}

/** Indices belong to the negotiated source and edition, never to the renderer. */
export interface SubtitlePair {
  primary: number;
  secondary: number;
  primaryDelay: number;
  secondaryDelay: number;
  layout: SubtitleLayout;
}

export function checkedSubtitlePair(value: unknown): SubtitlePair | undefined {
  if (!value || typeof value !== 'object') return;
  const { primary, secondary, primaryDelay, secondaryDelay, layout } = value as SubtitlePair;
  if (!Number.isSafeInteger(primary) || primary < -1 || !Number.isSafeInteger(secondary) || secondary < 0 ||
    primary === secondary || ![primaryDelay, secondaryDelay].every(n => Number.isInteger(n) && Math.abs(n) <= 100000) ||
    !validSubtitleLayout(layout)) return;
  const { mode, lock, primaryMargin, secondaryMargin } = layout;
  return { primary, secondary, primaryDelay, secondaryDelay, layout: { mode, lock, primaryMargin, secondaryMargin } };
}

/** A playback URL, query string or arbitrary title must never become part
 * of a stored preference. This non-secret checksum distinguishes catalog
 * labels when a library rescan reuses a stream index for a different track. */
function labelId(value: unknown) {
  const name = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619);
  return hash >>> 0;
}

type Edition = Pick<import('@mediamanager/plugin-sdk').SourcePreparedStream, 'externalSubtitles' | 'subtitleIndices' | 'subtitleTracks' |
  'rewindSubtitles'>;
export function subtitleCatalog(stream: Edition) {
  const result = new Map<number, number>();
  for (const index of new Set(stream.subtitleIndices)) {
    const remote = stream.externalSubtitles.filter(track => track.index === index);
    const named = stream.subtitleTracks?.filter(track => track.index === index) ?? [];
    if (!Number.isSafeInteger(index) || index < 0 || stream.subtitleIndices.indexOf(index) !== stream.subtitleIndices.lastIndexOf(index)
      || remote.length > 1 || named.length > 1) continue;
    const external = remote[0];
    result.set(index, labelId([named[0]?.title ?? external?.title, external?.language, external?.format, external?.vobSub?.track,
      external?.isForced ?? stream.rewindSubtitles?.forcedIndices.includes(index)]));
  }
  return result;
}

export function subtitlePairStore(store: Pick<import('@mediamanager/plugin-sdk').ScopedStorage, 'get' | 'set' | 'delete'>,
  account: readonly (string | undefined)[], catalog: Map<number, number>) {
  // Scope is derived in the host from the active playback binding. Never
  // accept an account, item, version or storage key supplied by a view.
  const key = 'subtitle-pair.v1.' + encodeURIComponent(JSON.stringify(account));
  const signature = (value: SubtitlePair) => [value.primary, value.secondary].map(index => index === -1 ? -1 : catalog.get(index));
  return async (next?: SubtitlePair | null) => {
    if (account.some(id => id && (id.length > 512 || /[?#]|:\/\/|(?:token|secret|api_key)=/i.test(id)))) return;
    if (next === null) { await store.delete(key); return; }
    const saved = next === undefined ? JSON.parse(await store.get(key) ?? 'null') : undefined;
    const value = checkedSubtitlePair(next ?? saved?.value);
    if (!value) return;
    const ids = signature(value);
    if (ids.includes(undefined)) return;
    if (next === undefined) {
      if (!ids.every((id, i) => id === saved?.ids?.[i])) return;
    } else await store.set(key, JSON.stringify({ value, ids }));
    return value;
  };
}
