import { localeTables } from './locale.ts';
import { fieldValueError, isInputField } from './ui-values.ts';
export { AdminPathGrants, adminPathKind } from './admin-paths.ts';
export { imageAttachment, maxImageBytes, validImageAttachment, validImagePreview } from './image-data.ts';
import { validExtensions, validFileLimit } from './file-data.ts';
export { attachmentBytes, fileAttachment, filePayload, maxFileBytes } from './file-data.ts';
import { validMediaLinkRule, type MediaLinkRule } from './media-links.ts';
export { isMediaAddress, matchMediaLink, scopedMediaLink, type MediaLinkRule } from './media-links.ts';
export { matchesBrowserRecord, readableBrowserPath } from './browser-address.ts';

export type * from './playback-filters.ts';
import type { SourceRemoteControls, SourceRemoteInput } from './remote-input.ts';
export * from './remote-input.ts';
import type { SourceDisplaySettings, SourcePresentationContract } from './presentation.ts';
export type * from './presentation.ts';

export type PluginSlot = 'source' | 'danmaku' | 'video-mask' | 'spatial-depth' | 'video-shader' | 'playback-filter' | 'workspace';

export type HostCapability =
  | 'rawHttpHeaders'
  | 'tvRemote'
  | 'sidecarProcess'
  | 'vulkanFp16'
  | 'tfliteGpu'
  | 'webgl2'
  | 'webgpu'
  | 'playbackFilter'
  | 'videoShader'
  | 'crossSourceSyncHub'
  | 'localFilesystem'
  | 'webEngine';

export type SourceDomainCapability =
  | 'catalog'
  | 'metadata'
  | 'search'
  | 'onlineVideo'
  | 'playback'
  | 'vfs'
  | 'urlResolver'
  | 'streamExtractor'
  | 'qualitySelection'
  | 'transferTest'
  | 'externalMatroskaProxy'
  | 'deviceSignIn'
  | 'connectionFlow'
  | 'approveDeviceSignIn'
  | 'liveTvDvr'
  | 'manageRecordings'
  | 'reader'
  | 'offlineDownload'
  | 'photos'
  | 'music'
  | 'instantMix'
  | 'musicGenres'
  | 'audiobooks'
  | 'syncPlay'
  | 'devicePlayback'
  | 'audioCasting'
  | 'profileLock'
  | 'userState'
  | 'crossSourceSyncHub'
  | 'declarativeAccount'
  | 'declarativeItemAdmin'
  | 'declarativeAdmin';

export type SourcePluginErrorCode = 'address' | 'unauthorized' | 'forbidden' | 'unsupported' | 'response' | 'request';

/** Multi-choice values are option IDs, key-value tables are string maps and path rules preserve row order. */
export type UiFieldValue = string | number | boolean | readonly string[] | Readonly<Record<string, string>> | readonly UiPathRule[]
  | readonly Readonly<Record<string, string>>[];
export type SourcePluginFieldValues = Readonly<Record<string, UiFieldValue | undefined>>;
export { defaultValuesForSchema, restoreSchemaValues, isInputField, isUiFieldVisible, isUiFieldEnabled, schemaInputError, schemaInputIssue, pluginInputValues, fieldValueError, fieldValueIssue, type FieldValueIssue, validRuleText, httpOrigins,
  isStringMap, isPathRuleList, isRecordList, ruleFileLimit } from './ui-values.ts';

export interface SourceRequestInit extends RequestInit {
  timeoutMs?: number;
  /** Hint for small, fixed-length responses. A host may deliver the complete
   * body with the headers. Always validate the received bytes independently. */
  bufferResponseBytes?: number;
  /** Source-issued values only. Never read or write an ambient cookie jar. */
  sessionCookies?: Readonly<Record<string, string>>;
}

export type SourceFetch = (input: Parameters<typeof fetch>[0], options?: SourceRequestInit) => ReturnType<typeof fetch>;

export interface SourcePluginConnectContext {
  /** Present only after a user invokes the matching guide action. */
  guideTopic?: string;
  /** Host-selected connection address, including the saved address on restore. */
  address?: string;
  /** Aborted if the host retires the slot before activation finishes. */
  signal?: AbortSignal;
  deviceId: string;
  appVersion: string;
  /** The installed host will supply this package's declared native API identity. */
  nativeApi?: boolean;
  /** This host can consume indexed Matroska windows. Individual playback
   * requests still opt in according to the active decoder and content. */
  supportsMatroskaWindows?: boolean;
  locale: string;
  /** Optional device display conventions, independent of the interface language. */
  formatLocale?: string;
  hourCycle?: 'auto' | 'h12' | 'h23';
  storage: ScopedStorage;
  /** Optional SHA-256 service for workers without native SubtleCrypto. */
  sha256?(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
  /** HTTP transport scoped to this connection and the package’s declared HTTPS origins. */
  fetch?: SourceFetch;
  /** Desktop-only metadata extraction. A host-approved external program receives
   * one HTTP(S) URL. The provider owns interpretation of the resulting JSON. */
  extractMedia?(url: string): Promise<Record<string, unknown>>;
  webEngine?: WebEngineController;
}

/** Text-only presentation hints for connection flows. No HTML, asset URLs or event handlers. */
export interface ConnectionBlock {
  readonly kind: 'text' | 'identity' | 'path' | 'fact' | 'note' | 'warning' | 'success';
  readonly label?: string;
  readonly text: string;
}

export interface ConnectionChoiceHint {
  readonly icon: 'plus' | 'server' | 'library' | 'history' | 'folder' | 'edit' | 'settings' | 'user' | 'check' | 'download' | 'link';
  readonly description?: string;
  /** Show a concise action in the footer. Omit description on this option. */
  readonly primary?: boolean;
}

/** A pre-sign-in step. Omit both submitLabel and schema on a terminal page. */
export interface SourceConnectionPage {
  readonly title: string;
  /** Optional, nonessential information. Decisions must be clear without expanding this text. */
  readonly details?: { readonly label: string; readonly text: string };
  /** Close a completed standalone flow and return to the existing sign-in form. */
  readonly returnToSignIn?: boolean;
  /** Present the single required select as direct actions, one per option. */
  readonly choiceButtons?: boolean;
  /** Use this option's value and label for the shared back button on a choice page. */
  readonly backChoice?: string;
  /** One hint per direct action, in option order. At most one may be emphasized. */
  readonly choiceHints?: readonly ConnectionChoiceHint[];
  /** Show the first select's default as submit and its alternative as back.
   * Other fields must be conditional on the default action. */
  readonly formButtons?: boolean;
  /** Fieldless status page. Refresh only through the flow's poll method. */
  readonly pollIntervalMs?: number;
  /** Optional ordered milestones, with a zero-based current index. */
  readonly progress?: { readonly labels: readonly string[]; readonly current: number };
  readonly description?: string;
  /** Optional formatting of description. Join label and text with LF, blocks with two LFs. */
  readonly blocks?: readonly ConnectionBlock[];
  /** Absolute HTTPS address on a terminal page. Opening it always requires user action. */
  readonly externalUrl?: string;
  readonly schema?: UiSchemaDocument;
  readonly submitLabel?: string;
}

/** Separate from authentication. No slot, saved credentials or session are transferred. */
export interface SourceConnectionFlow {
  readonly page: SourceConnectionPage;
  submit(values: SourcePluginFieldValues, signal: AbortSignal): Promise<SourceConnectionPage>;
  /** Read progress without submitting or replaying an action. */
  poll?(signal: AbortSignal): Promise<SourceConnectionPage>;
  dispose?(): void | Promise<void>;
}

export interface SourceDeviceSignIn {
  /** Release local pairing resources when a challenge is abandoned. */
  dispose?(): void | Promise<void>;
  readonly code: string;
  readonly verificationUrl?: string;
  /** HTTPS pairing link for a locally generated QR. Code can be empty in scan-only flows. */
  readonly qrUrl?: string;
  readonly expiresAtMs: number;
  readonly pollIntervalMs: number;
  poll(signal: AbortSignal): Promise<SourceSession | undefined>;
}

/** Rules for a code displayed on another device. Omission allows opaque text up to 64 characters. */
export interface SourceDeviceApproval {
  input: 'text' | 'numeric';
  length?: number;
  ignoreWhitespace?: boolean;
}

export interface SourceChapter {
  start: number;
  title: string;
}

export interface SourceMediaSegment {
  inferredEnd?: boolean;
  kind: 'intro' | 'outro' | 'recap' | 'preview' | 'commercial';
  start: number;
  end: number;
  label?: string;
}

export type SourceTimelinePreview =
  | { kind: 'tiles'; urlTemplate: string; width: number; height: number; columns: number; rows: number;
      intervalSeconds: number; frameCount: number }
  | { kind: 'images'; aspectRatio: number; frames: readonly { time: number; url: string }[] };

/** Source tracks before any remux or transcode. Indices describe the input
 * and cannot be used to select tracks in the decoder. */
export interface SourceLiveMedia {
  videoCodec?: string;
  width?: number;
  height?: number;
  tracks: readonly SourceTrackSummary[];
}

export interface SourceTrackSummary {
  index: number;
  kind: 'audio' | 'subtitle';
  title?: string;
  language?: string;
  codec?: string;
  channels?: number;
  channelLayout?: string;
  hearingImpaired?: boolean;
  default?: boolean;
  forced?: boolean;
  external?: boolean;
}

export type SourceVideoExtra = 'parts' | 'intros' | 'features' | 'trailers' | 'similar' | 'themes' | 'filmography' | 'genre' | 'studio';
export type SourceVideoTerm = { name: string; id?: string };
export type SourceVideoFilter = 'movie' | 'series' | { seriesId: string } | (SourceVideoTerm & { domain: 'movie' | 'series' });
export interface SourcePersonProfile {
  overview?: string;
  birthDate?: string;
  birthplace?: string;
}
export type SourceVideoExtraPage = import('./presentation.ts').SourceCardPage & { person?: SourcePersonProfile };
export interface SourceVideoArtwork {
  posterUrl?: string;
  thumbUrl?: string;
  backdropUrl?: string;
  logoUrl?: string;
  spoilerHidden?: boolean;
  missing?: boolean;
}
export interface SourceItemEditor {
  /** Opaque entry point into the same source's declarative administration session. */
  metadataPage?: string;
  /** Localized action name for a specialized editor. */
  metadataPageLabel?: string;
}
export interface SourceVideoMetadata extends SourceVideoArtwork, SourceItemEditor {
  contentRating?: string;
  communityRating?: number;
  genres?: readonly string[];
  genreItems?: readonly SourceVideoTerm[];
  studios?: readonly SourceVideoTerm[];
  people?: readonly { id: string; name: string; imageUrl?: string; role?: string }[];
  featureCount?: number;
  trailerCount?: number;
  remoteTrailers?: readonly { url: string; title?: string }[];
}

export interface SourceMediaVersion {
  positionKnown?: boolean;
  tracks?: readonly SourceTrackSummary[];
  videoCodec?: string;
  width?: number;
  height?: number;
  dynamicRange?: string;
  /** Total files in this edition, including the first one. Omit for an unreported or single file. */
  partCount?: number;
  id: string;
  name: string;
  /** Explicit account and item permission for the backing original of this edition. */
  downloadable?: boolean;
  /** Stable key for the original file when it differs from the playback source ID.
   * Used as versionId only for offline storage, downloadSource and openDownload. */
  downloadId?: string;
  duration: number;
  position: number;
  chapters: readonly SourceChapter[];
  segments?: readonly SourceMediaSegment[];
  container?: string;
  bitrate?: number;
}

/** The actual episode layout of one server-side series record. */
export type SourceEpisodeOrder =
  | { kind: 'aired' | 'absolute' | 'dvd' | 'digital' | 'storyArc' | 'production' | 'tv' }
  | { kind: 'group'; id: string };

export interface SourceCatalogEntry extends SourceItemEditor {
  id: string;
  title: string;
  canDownload?: boolean;
  episodeOrder?: SourceEpisodeOrder;
  /** BCP 47 tags for the text actually displayed, independent of audio and subtitles. */
  titleLanguage?: string;
  overviewLanguage?: string;
  year?: number;
  premiereDate?: string;
  latestEpisodeAiredAt?: string;
  overview: string;
  posterUrl?: string;
  duration: number;
  position: number;
  unplayedCount?: number;
  providerIds?: ProviderIds;
}

export type SourceDiscoveryOrder = 'day' | 'week' | 'popular' | 'release';
export interface SourceCatalogPage {
  entries: readonly SourceCatalogEntry[];
  next: number | null;
  /** Source row count before hiding inaccessible cards, when known. */
  total?: number;
}

/** A visible server record, independent of the language of the discovery card. */
export interface SourceCatalogMatch {
  id: string;
  title: string;
  providerIds: ProviderIds;
  episodeOrder?: SourceEpisodeOrder;
}

export interface SourceCatalogMatches {
  entries: readonly SourceCatalogMatch[];
  /** Absolute offset of the next page, or null when all matches are returned. */
  next: number | null;
  /** Total matches for this identity query across all pages, when known. */
  total?: number;
}

/** Details returned by a discovery provider without a playable edition. */
export interface SourceCatalogDetail extends SourceCatalogEntry, SourceVideoMetadata {
  seasons?: readonly SourceSeasonEntry[];
  episodeCount?: number;
}

export interface SourceSeasonEntry extends SourceVideoArtwork {
  id: string;
  name: string;
  number?: number;
  year?: number;
  overview?: string;
  episodeCount?: number;
  played?: boolean;
  /** Only opt in when setPlayed accepts this server-owned season ID. */
  canSetPlayed?: boolean;
  unplayedCount?: number;
}

export interface SourceSeriesDetail extends SourceVideoMetadata {
  /** The source can list unavailable episodes independently of the playback queue. */
  missingEpisodeScope?: 'series' | 'series-and-season';
  episodeOrder?: SourceEpisodeOrder;
  display?: import('./presentation.ts').SourceLibraryViewConfig['seriesDisplay'];
  episodeCount?: number;
  favorite?: boolean;
  played?: boolean;
  id: string;
  title: string;
  year?: number;
  premiereDate?: string;
  overview: string;
  unplayedCount?: number;
  providerIds?: ProviderIds;
  seasons: readonly SourceSeasonEntry[];
}

export interface SourceMissingEpisodeQuery {
  seasonId?: string;
  includeSpecials: boolean;
  includeUnaired: boolean;
  offset: number;
}

/** Metadata only. A provider may have no local item or playback identity. */
export interface SourceMissingEpisode {
  title?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  premiereDate?: string;
  overview?: string;
  thumbUrl?: string;
  spoilerHidden?: boolean;
}

export interface SourceMissingEpisodePage {
  entries: readonly SourceMissingEpisode[];
  next: number | null;
}

export interface SourceEpisodeEntry extends SourceVideoArtwork {
  favorite?: boolean;
  canDownload?: boolean;
  /** Identifiers for the episode itself, independent of series or season order. */
  providerIds?: ProviderIds;
  id: string;
  title: string;
  seriesId?: string;
  seriesName: string;
  seasonId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  overview: string;
  duration: number;
  position: number;
  played?: boolean;
}

export interface SourceNextUpPage {
  entries: readonly SourceEpisodeEntry[];
  next: number | null;
}

/** Metadata for the selected edition. fileName is a display basename, never a delivery URL. */
export interface SourceSpatialVideo {
  packing?: 'half-sbs' | 'full-sbs' | 'half-tab' | 'full-tab' | 'multiview' | 'unknown';
  fileName?: string;
}

export interface SourceVideoDetail extends SourceVideoMetadata {
  /** The source is still writing this recording. Its current length is not a final runtime. */
  growingRecording?: boolean;
  /** Trailers and other supplementary clips play without a cinema pre-roll. */
  isSupplement?: boolean;
  /** Opaque account-local choices for readDanmakuSidecar. Empty means this
   * edition has no XML. Omit for a server lookup by catalog item ID. */
  danmakuSidecars?: readonly { id: string; name: string }[];
  playbackSettings?: import('./presentation.ts').SourcePlaybackSettings;
  positionKnown?: boolean;
  spatialVideo?: SourceSpatialVideo;
  protectedContent?: boolean;
  id: string;
  type: 'movie' | 'episode';
  title: string;
  year?: number;
  overview: string;
  duration: number;
  position: number;
  seriesId?: string;
  seriesName?: string;
  seasonId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  providerIds?: ProviderIds;
  played?: boolean;
  favorite?: boolean;
  versionId: string;
  /** Verified catalog item for the selected edition. Use this for parts when it differs from the stream ID. */
  versionItemId?: string;
  /** Details did not identify a fixed edition. Let prepare resolve it on first playback. */
  versionIdIsPlaceholder?: boolean;
  chapters: readonly SourceChapter[];
  segments?: readonly SourceMediaSegment[];
  versions: readonly SourceMediaVersion[];
  timelinePreview?: SourceTimelinePreview;
}

export interface SourceExternalSubtitle {
  index: number;
  url: string;
  format: 'vtt' | 'srt' | 'ass' | 'ssa' | 'sup' | 'mks' | 'idx' | 'ttml' | 'sami';
  /** Required for IDX. The SUB has its own authorization. Track is the
   * zero-based ordinal among the index sections that actually contain cues. */
  vobSub?: { url: string; track: number };
  title?: string;
  language?: string;
  isDefault: boolean;
  isForced: boolean;
}

export interface SourceAudioTrack {
  index: number;
  title?: string;
  language?: string;
}

/** One server-indexed sidecar. Tracks are in audio demux order, even when other stream types intervene. */
export interface SourceExternalAudioFile {
  /** Source-authorized HTTP(S) URL for the whole sidecar on the stream's origin. */
  url: string;
  format: 'mka' | 'flac' | 'dts';
  tracks: readonly SourceAudioTrack[];
}

/** Unindexed files on the same origin as an original video. The decoder
 * discovers the actual audio streams when the viewer selects a file. */
export interface SourceCompanionAudio {
  url: string;
  title: string;
  format: SourceExternalAudioFile['format'];
}

export interface SourceStreamStripStats {
  deliveryMode: StreamDeliveryMode | 'client-proxy';
  fallbackReason?: string;
  strippedBytes?: number;
  retainedBytes?: number;
  strippedTracks?: number;
}

/** Embedded in the selected edition, or supplied by the source as a fallback.
 * A container's attachment list may omit byte lengths. The reader must bound
 * the response body even then. File names are for matching, never local paths. */
export type SourceSubtitleFont =
  | { url: string; attachment: true; fileName?: string; size?: number }
  | { url: string; attachment?: false; size: number };

/** HTTP response field names for a source that distinguishes original bytes
 * from filtered windows. Names are local to a prepared stream or a download session. They never
 * grant request headers, disclose browser credentials or change CORS. */
export interface SourceMediaRangeHeaders {
  /** Source extent in Content-Range syntax and its decimal byte count. */
  windowRange: string;
  rawBytes: string;
  /** Source validators refer to the unmodified file. */
  sourceTag: string;
  sourceModified: string;
  /** Optional response field identifying the final storage origin behind a relay.
   * Its opaque ID is 32 bytes encoded as unpadded base64url. It cannot authorize a resume. */
  storageOrigin?: string;
  /** Ordered track numbers, optional sparse layout and normalized delivery mode. */
  tracks: string;
  layout: string;
  delivery: string;
  /** Full-stream statistics must not appear on an indexed window. */
  retainedBytes: string;
  removedBytes: string;
  removedTracks: string;
}

export function validMediaRangeHeaders(value: unknown): value is SourceMediaRangeHeaders {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys: (keyof SourceMediaRangeHeaders)[] = ['windowRange', 'rawBytes', 'sourceTag', 'sourceModified',
    'tracks', 'layout', 'delivery', 'retainedBytes', 'removedBytes', 'removedTracks'];
  if ('storageOrigin' in value) keys.push('storageOrigin');
  if (Object.keys(value).length !== keys.length) return false;
  const seen = new Set(['accept-ranges', 'content-range', 'content-length', 'content-type', 'content-encoding',
    'etag', 'last-modified', 'date', 'location', 'set-cookie', 'authorization', 'cookie']);
  return keys.every(key => {
    const name = (value as Record<string, unknown>)[key];
    if (!Object.hasOwn(value, key) || typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,126}$/u.test(name)
      || seen.has(name.toLowerCase())) return false;
    seen.add(name.toLowerCase());
    return true;
  });
}

/** A missing field supports older relays. An invalid or repeated ID cannot identify a route. */
export function mediaStorageOrigin(headers: Headers, fields?: Readonly<SourceMediaRangeHeaders>) {
  const id = fields?.storageOrigin ? headers.get(fields.storageOrigin) : null;
  return id === null || /^[\w-]{42}[AEIMQUYcgkosw048]$/u.test(id) ? id : undefined;
}

/** Whole documents may be transparently decompressed. Classify their media
 * type separately from the identity representation required for byte ranges.
 * Generic XML can carry timed text. DASH and TTML have their own MIME types. */
export function singleMediaContentType(value: string | null, { allowXml = false } = {}) {
  if (value === null) return true;
  // Fetch joins repeated Content-Type fields. Accept commas only inside
  // quoted parameters, including codec lists with escaped quotes.
  const base = /^([!#$%&'*+.^_\x60|~\w-]+\/[!#$%&'*+.^_\x60|~\w-]+)[ \t]*/u.exec(value);
  if (!base) return false;
  const parameter = /;[ \t]*(?:[!#$%&'*+.^_\x60|~\w-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\.)*"|[!#$%&'*+.^_\x60|~\w-]+)[ \t]*)?/uy;
  parameter.lastIndex = base[0].length;
  while (parameter.lastIndex < value.length) if (!parameter.test(value)) return false;
  const type = base[1]!.toLowerCase();
  return !type.startsWith('multipart/')
    && !/^(?:application|text)\/(?:[^/]+\+)?json$/u.test(type)
    && !/^(?:text\/html|application\/(?:xhtml|problem)\+xml)$/u.test(type)
    && (allowXml || !/^(?:text|application)\/xml$/u.test(type));
}

export function singleMediaBody(headers: Headers) {
  return (headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity'
    && singleMediaContentType(headers.get('Content-Type'));
}

/** Only delivery hints and a zero removed-byte count can accompany original file bytes. */
export function unfilteredMedia(headers: Headers, fields?: Readonly<SourceMediaRangeHeaders>) {
  if (!fields) return true;
  return mediaStorageOrigin(headers, fields) !== undefined && /^0+$/u.test(headers.get(fields.removedBytes) ?? '0')
    && ![fields.rawBytes, fields.retainedBytes, fields.removedTracks, fields.tracks, fields.windowRange,
      fields.layout, fields.sourceTag, fields.sourceModified].some(name => headers.has(name));
}

export interface SourceMatroskaWindows {
  /** Base stream URL returned by the source's negotiated delivery route. */
  endpoint: string;
  /** Expiration of a renewable window ticket. Requires renewMatroskaWindows
   * even for the first read. Omit for a route that needs no separate renewal. */
  expiresAtMs?: number;
  fallbackEndpoint?: string;
  /** Optional constraint on the final URL of redirected Cluster requests.
   * A fixed HTTP(S) URL has no ticket query. Null requires in-place delivery
   * of both filtered Clusters and the reader's original file ranges. */
  windowRedirect?: string | null;
  /** Distinct, unused query keys for the inclusive byte window and the
   * comma-separated EBML track numbers. Keep the keys stable across renewals. */
  windowParameter: string;
  tracksParameter: string;
  /** Query key accepting "sparse" for windows with indexed relative block offsets. */
  layoutParameter?: string;
}

export function validMatroskaWindows(value: unknown, ticket?: SourceMatroskaWindows): value is SourceMatroskaWindows {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const route = value as SourceMatroskaWindows;
  const names = [route.windowParameter, route.tracksParameter];
  if (route.layoutParameter !== undefined) names.push(route.layoutParameter);
  if (names.some(name => typeof name !== 'string' || !/^[\w.~-]+$/u.test(name))) return false;
  const keys = new Set(names.map(name => name.toLowerCase()));
  if (keys.size !== names.length || (route.expiresAtMs !== undefined
    && (!Number.isSafeInteger(route.expiresAtMs) || route.expiresAtMs <= 0))) return false;
  try {
    const addresses = [route.endpoint];
    if (route.windowRedirect != null) {
      if (typeof route.windowRedirect !== 'string' || /[?#\\\s]/u.test(route.windowRedirect)) return false;
      const redirect = new URL(route.windowRedirect);
      if (!['http:', 'https:'].includes(redirect.protocol) || redirect.username || redirect.password ||
          redirect.href !== route.windowRedirect || new URL(route.endpoint).protocol === 'https:' && redirect.protocol !== 'https:') return false;
    }
    if (route.fallbackEndpoint !== undefined) addresses.push(route.fallbackEndpoint);
    for (const address of addresses) {
      if (typeof address !== 'string' || address.includes('#')) return false;
      const url = new URL(address);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      for (const name of url.searchParams.keys()) if (keys.has(name.toLowerCase())) return false;
    }
    if (!ticket) return true;
    const before = new URL(ticket.endpoint), after = new URL(route.endpoint);
    return route.expiresAtMs !== undefined && route.expiresAtMs > Date.now()
      && (ticket.expiresAtMs === undefined || route.expiresAtMs >= ticket.expiresAtMs)
      && before.origin === after.origin && before.pathname === after.pathname
      && ticket.windowRedirect === route.windowRedirect
      && ticket.windowParameter === route.windowParameter && ticket.tracksParameter === route.tracksParameter
      && ticket.layoutParameter === route.layoutParameter;
  } catch { return false; }
}

/** A video-only representation synchronized with the audio resource of a prepared stream. */
export interface SourceVideoRepresentation {
  qualityId: string;
  url: string;
  extension: string;
}

export interface SourcePreparedStream {
  /** Opt in to bounded VOD recovery. After local recovery and a fresh prepare,
   * the host may request these opaque alternatives in order for the same edition.
   * Each successful prepare replaces the list. An audio transcode may request
   * one same-quality refresh on HTTP 408 or 5xx by declaring an empty list.
   * Never put URLs or tokens here. */
  recovery?: { alternatives: readonly string[] };
  /** For split delivery, url is the continuous audio resource. Each video maps
   * to a preencoded quality. The player can swap these without a new session. */
  separateVideo?: readonly SourceVideoRepresentation[];
  /** Track position represented by decoder time zero in a server-trimmed audio stream. */
  timelineStartMs?: number;
  /** Optional cues on the full audio track clock, in seconds. Return only cues
   * for this authorized edition, including when preparing the next track. */
  segments?: readonly SourceMediaSegment[];
  /** Playback choices for these cues. Inferred ends always require confirmation. */
  segmentSettings?: import('./presentation.ts').SegmentSettings;
  spatialVideo?: SourceSpatialVideo;
  /** Absolute deadline of this source-issued playback authorization, when limited. */
  expiresAtMs?: number;
  /** Nonblank playback occurrence ID. Keep it unique within this account
   * across all active streams, including prefetch and pending stops. */
  id: string;
  /** Secure output only. Hosts must bypass frame sampling and shader presentation. */
  protectedContent?: boolean;
  isLive?: boolean;
  mediaSourceId?: string;
  url: string;
  fallbackUrl?: string;
  contentType?: string;
  extension?: string;
  hasAudio: boolean;
  /** Unique source indices in decoder track order. Leave empty when the
   * embedded track mapping cannot be determined. Exclude sidecars. */
  audioIndices: readonly number[];
  subtitleIndices: readonly number[];
  /** Why two independently selectable subtitles cannot be obtained from
   * this rendition, even when the original edition lists several tracks. */
  subtitlePairLimit?: 'burned' | 'delivery';
  /** Source-selected subtitle in the current edition. -1 disables subtitles.
   * Omit for decoder-managed tracks or an unavailable selection. */
  subtitleIndex?: number;
  /** Named subtitle streams, including embedded tracks whose names a decoder may omit. */
  subtitleTracks?: readonly { index: number; title: string }[];
  /** A provider-selected full dialogue track for temporary rewind captions. */
  rewindSubtitles?: { fullIndex: number; forcedIndices: readonly number[] };
  audioIndex?: number;
  audioTracks: readonly SourceAudioTrack[];
  externalAudio?: readonly SourceExternalAudioFile[];
  /** Raw direct play only. Do not mix with server track indices or externalAudio.
   * Main tracks come from the decoder. Keep file order stable across renewals.
   * Sidecar subtitle indices start at 0x40000000 in this mode. */
  decoderTracks?: { audioFiles: readonly SourceCompanionAudio[] };
  /** Listed external tracks available through a new source negotiation. */
  serverAudioSelection?: boolean;
  externalSubtitles: readonly SourceExternalSubtitle[];
  playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode';
  isHls: boolean;
  qualities: readonly QualityOption[];
  selectedQualityId: string;
  streamStripStats?: SourceStreamStripStats;
  /** Required with matroskaWindows. Also guards original video, chapter,
   * font and subtitle ranges when a prepared source bypasses filtering. */
  rangeHeaders?: SourceMediaRangeHeaders;
  matroskaWindows?: SourceMatroskaWindows;
}

/** Optional host preference. Explicit user selections always take priority. */
export type SourceQualityTier = 'original' | 'ultra' | 'high' | 'medium' | 'low';

/** Result of reading an uncached test object, with no media session or side effects.
 * A tier is optional and its value is the actual video target in bits per second. */
export interface SourceTransferSample {
  bytes: number;
  videoBitrates?: Partial<Record<Exclude<SourceQualityTier, 'original'>, number>>;
}

export interface SourceTrackOptions {
  /** Duration of the queued track, when the catalog has one. The requested position remains absolute. */
  trackDurationMs?: number;
  preferredTier?: SourceQualityTier;
  positionMs: number;
  /** Reauthorize this occurrence's stable edition on resume or prefetch.
   * Never substitute another edition or use a delivery URL as its identity. */
  mediaSourceId?: string;
  qualityId?: string;
}

export interface SourceQualityRequest {
  trackDurationMs?: number;
  /** Audio-only requests carry the negotiated music output profiles. */
  audioProfiles?: readonly SourceDirectAudioProfile[];
  itemId: string;
  supported: readonly string[];
  useDecoder: boolean;
  /** selectQuality supplies the option ID separately and supersedes any automatic tier. */
  options: Omit<SourcePrepareOptions, 'qualityId' | 'preferredTier'>;
}

export interface SourcePrepareOptions {
  /** Prefer an available live read of the recording while the writer is active.
   * An explicit mediaSourceId still selects that exact source. */
  growingRecording?: boolean;
  /** An opaque alternative advertised by the last prepared stream. */
  recoveryId?: string;
  /** Source track index. -1 explicitly disables subtitles. */
  subtitleStreamIndex?: number;
  /** Prefer an unburned picture with independently selectable subtitles.
   * Secondary track identity and delays stay on the playback device. */
  preferSeparateSubtitles?: boolean;
  preferredTier?: SourceQualityTier;
  /** Opaque provider option, independent of the edition and any measured bitrate. */
  qualityId?: string;
  supportsExternalAudio?: boolean;
  /** The consumer can reconstruct seekable Matroska from compact Cluster windows. */
  supportsMatroskaWindows?: boolean;
  mediaSourceId?: string;
  audioStreamIndex?: number;
  directVideoProfiles?: readonly SourceDirectVideoProfile[];
  videoLimits?: SourceVideoLimits;
}

export interface SourceVideoLimits {
  videoCodecs: readonly string[];
  maxWidth: number;
  maxHeight: number;
  maxFrameRate: number;
  maxBitDepth: number;
}

export interface SourceDirectVideoProfile {
  extension: string;
  containers: readonly string[];
  videoCodecs: readonly string[];
  audioCodecs: readonly string[];
}

export interface SourceDirectAudioProfile {
  contentType: string;
  containers: readonly string[];
  audioCodecs: readonly string[];
}

export type SourceAccountKind = 'user' | 'admin-api-key' | 'anonymous';

export interface SourceVfsEntry {
  /** Absolute, decoded, slash-separated path within this account. Never a URL. */
  path: string;
  name: string;
  kind: 'directory' | 'file';
  size?: number;
  mimeType?: string;
  modifiedAt?: string;
  /** Stable content identity when available. Never a bearer credential. */
  revision?: string;
}

/** Rechecked direct children of the same directory. The source remains
 * responsible for authorizing each resource before releasing any bytes. */
export interface SourceVfsVideo {
  file: SourceVfsEntry;
  audio: readonly SourceVfsEntry[];
  subtitles: readonly { file: SourceVfsEntry; data?: SourceVfsEntry }[];
  comments: readonly SourceVfsEntry[];
  artwork: readonly SourceVfsEntry[];
}

export interface SourceArtistEntry extends SourceItemEditor {
  id: string;
  title: string;
  posterUrl?: string;
}

export interface SourceMusicGenreEntry extends SourceItemEditor {
  id: string;
  title: string;
  posterUrl?: string;
  /** This particular genre can seed an instant mix. */
  canMix?: boolean;
}

export interface SourceMusicPage<T> {
  entries: readonly T[];
  next: number | null;
}

export interface SourceAlbumEntry extends SourceItemEditor {
  id: string;
  title: string;
  artist?: string;
  year?: number;
  premiereDate?: string;
  posterUrl?: string;
  trackCount?: number;
  providerIds?: ProviderIds;
}

export interface SourceTrackEntry extends SourceItemEditor {
  id: string;
  /** Ephemeral artwork for the current authorized listing. */
  posterUrl?: string;
  albumId?: string;
  title: string;
  artist?: string;
  albumTitle?: string;
  trackNumber?: number;
  discNumber?: number;
  duration: number;
  position: number;
  streamUrl?: string;
  contentType?: string;
  replayGainDb?: number;
  peak?: number;
  isAudiobook?: boolean;
  /** Sole source-selected starting point within a spoken album listing. */
  continueHere?: boolean;
  chapters?: readonly SourceChapter[];
}

export interface SourceLyricLine {
  /** Seconds on the audio timeline. Plain text lines have no start time. */
  start?: number;
  end?: number;
  text: string;
  /** UTF-16 offsets into text, with an exclusive end offset. */
  cues?: readonly { from: number; to: number; start: number; end?: number }[];
}

export interface SourceBookManifest {
  /** Publication direction, independent of the language of the controls. */
  readingDirection?: 'ltr' | 'rtl';
  id: string;
  title: string;
  format: 'epub' | 'cbz' | 'cbr' | 'cb7' | 'cbt' | 'pdf';
  url: string;
  /** Zero-based page for fixed layout or normalized fraction for EPUB. */
  position?: number;
  finished?: boolean;
  /** False when the source has no usable duration and cannot safely store reading progress. */
  durationKnown?: boolean;
  posterUrl?: string;
}

export interface SourceBookProgressInput {
  page?: number;
  fraction?: number;
  finished?: boolean;
}

export interface SourceDownloadRequest {
  /** Playback identity of the selected edition, independent of the offline file key. */
  mediaSourceId?: string;
  /** A byte offset is only sent together with the original representation's validator. */
  resume?: { offset: number; validator: string };
  signal: AbortSignal;
}

export interface SourcePhotoEntry extends SourceItemEditor {
  kind: 'photo';
  id: string;
  title: string;
  imageUrl: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  takenAt?: string;
  createdAt?: string;
  cameraMake?: string;
  cameraModel?: string;
  apertureValue?: number;
  shutterSpeedValue?: number;
  exposureSeconds?: number;
  focalLengthMm?: number;
  iso?: number;
  software?: string;
}

export interface SourcePhotoAlbumEntry extends SourceItemEditor {
  kind: 'album';
  id: string;
  title: string;
  thumbnailUrl?: string;
}

export interface SourcePhotoPage {
  entries: readonly (SourcePhotoEntry | SourcePhotoAlbumEntry)[];
  next: number | null;
}

export interface SourceChannelEntry {
  id: string;
  number?: string;
  name: string;
  streamUrl?: string;
  logoUrl?: string;
  /** Omit when the account cannot read a channel's favorite state. */
  favorite?: boolean;
  currentProgramTitle?: string;
}

export type SourceGuideSettings = Pick<SourceDisplaySettings, 'guideOrder' | 'guideChannelStyle' | 'showGuideChannelNumber'>;
export interface SourceChannelTag { id: string; name: string }
/** Tag identities are scoped to this source account. Apply any selected tag
 * together with the favorite filter before slicing the channel page. */
export type SourceChannelQuery = SourceGuideSettings & { tagIds?: readonly string[] };

export interface SourceEpgProgram {
  id: string;
  channelId: string;
  title: string;
  overview?: string;
  startIso: string;
  endIso: string;
  isSeries?: boolean;
  category?: 'kids' | 'sports' | 'news' | 'movie' | 'series';
  indicators?: Partial<Record<'live' | 'premiere' | 'new' | 'repeat', boolean>>;
  recording?: boolean;
  timerId?: string;
  seriesTimerId?: string;
}

export interface SourceProgramFilter {
  when: 'now' | 'upcoming';
  category?: SourceEpgProgram['category'];
}

export interface SourceGuideRange {
  startIso: string;
  endIso: string;
}

export interface SourceSuggestedProgram extends SourceEpgProgram {
  channel: SourceChannelEntry;
}

export interface SourceRecordingEntry extends SourceCatalogEntry {
  inProgress: boolean;
  /** This recording ID can be resolved through details() immediately before playback. */
  hasVideoDetails?: boolean;
  canPlay: boolean;
  /** Offer timer management only when the source can verify this recording's current link. */
  timerId?: string;
  episodeTitle?: string;
  channelName?: string;
  recordedAt?: string;
}
export interface SourceRecordingsPage {
  entries: readonly SourceRecordingEntry[];
  next: number | null;
}

export interface SourceRecordingScheduleRequest {
  programId: string;
  channelId: string;
  series: boolean;
  recordAnyTime: boolean;
  startIso?: string;
  endIso?: string;
  options?: { defaults: SourceRecordingDefaults; changes: Omit<SourceRecordingEdit, 'expected'> };
}

/** Omit a setting when the source cannot express it as a single switch. */
export interface SourceSeriesRecordingOptions {
  recordAnyChannel?: boolean;
  recordNewOnly?: boolean;
  skipEpisodesInLibrary?: boolean;
}

export interface SourceRecordingDefaults extends SourceSeriesRecordingOptions {
  series: boolean;
  days?: readonly string[];
  /** The recorder supports an independent day filter in its advertised time basis. */
  editableDays?: boolean;
  recordAnyTime?: boolean;
  minimumPaddingSeconds?: number;
  keepUpTo?: number;
  prePaddingSeconds: number;
  postPaddingSeconds: number;
}

export interface SourceRecordingTimer extends SourceRecordingDefaults {
  id: string;
  title: string;
  /** When opened from a growing file, recheck the link before cancellation. */
  recordingId?: string;
  canEdit?: boolean;
  channelId?: string;
  channelName?: string;
  programId?: string;
  startIso?: string;
  endIso?: string;
  status?: string;
}

export interface SourceRecordingEdit extends SourceSeriesRecordingOptions {
  /** The original values shown to the user. Re-read before writing and merge only changed fields. */
  expected?: SourceRecordingTimer;
  days?: readonly string[];
  keepUpTo?: number;
  prePaddingSeconds: number;
  postPaddingSeconds: number;
  recordAnyTime?: boolean;
}

export interface SourceSyncGroup {
  groupId: string;
  name: string;
  participants: readonly string[];
  state: 'playing' | 'paused' | 'waiting' | 'idle';
}

/** An occurrence belongs to exactly one server queue, including repeated copies of one item. */
export interface SyncQueueEntry { queueId: string; itemId: string }
export type SyncRepeat = 'none' | 'one' | 'all';
export type SyncAction =
  | { type: 'setQueue'; itemIds: readonly string[]; index: number; position: number }
  | { type: 'append'; itemIds: readonly string[]; next?: boolean }
  | { type: 'select' | 'next' | 'previous' | 'remove'; queueId: string }
  | { type: 'move'; queueId: string; index: number }
  | { type: 'play' | 'pause' | 'stop' }
  | { type: 'seek'; position: number }
  | { type: 'ready' | 'buffering'; queueId: string; position: number; playing: boolean; serverTimeMs: number }
  | { type: 'ping'; milliseconds: number }
  | { type: 'repeat'; mode: SyncRepeat }
  | { type: 'shuffle' | 'ignoreWait'; enabled: boolean };

export interface SyncCommand {
  type: 'command';
  groupId: string;
  queueId?: string;
  operation: 'play' | 'pause' | 'seek' | 'stop';
  position: number;
  atMs: number;
  emittedAtMs: number;
}

export type SyncEvent =
  | { type: 'joined'; group: SourceSyncGroup }
  | { type: 'left' | 'participants'; groupId: string }
  | { type: 'error'; groupId?: string; reason: 'missing' | 'denied' | 'not-member' }
  | { type: 'state'; groupId: string; state: SourceSyncGroup['state'] }
  | { type: 'queue'; groupId: string; entries: readonly SyncQueueEntry[]; currentId?: string;
      position: number; prepare: boolean; repeat: SyncRepeat; shuffled: boolean }
  | SyncCommand;

export interface SourceAdminState {
  schema: UiSchemaDocument;
  /** A read-only query form. Applying it reloads this page with the visible inputs. */
  readonly query?: {
    readonly section: string;
    readonly results: string;
    readonly applyLabel: string;
    readonly resetLabel: string;
  };
  /** While this status page is visible, re-read it on matching invalidations or after the indicated silence. */
  readonly live?: { readonly topic: string; readonly refreshSeconds: number };
  /** A sandbox-html-link value names a requiresHtml page in this view. Only the provider can supply its document. */
  pages?: readonly (UiSchemaOption & { requiresHtml?: boolean; carryQuery?: boolean })[];
  document?: {
    origin: string;
    title: string;
    html: string;
    adapterScript: string;
    valueField: string;
  };
  values: Readonly<Record<string, unknown>>;
  baselineSnapshot: Readonly<Record<string, unknown>>;
  editableFields?: readonly string[];
  /** Editable switches or selects that determine the controls of this section.
   * Previewing sends only these inputs. Keep their IDs and section stable
   * across previews and echo the selection in values without saving it. */
  previewFields?: readonly string[];
  /** Field ID to opaque, session-stable key for non-secret action inputs.
   * Never reuse a key for another record or a different option identity.
   * A browsed path may be retained, but requires fresh grants on each revision. */
  actionDraftKeys?: Readonly<Record<string, string>>;
  asymmetricProtectedFields?: readonly string[];
}

/** Display conventions for a form. Server values and identifiers remain in their original representation. */
export type SourceAdminFormats = Pick<SourcePluginConnectContext, 'formatLocale' | 'hourCycle'>;

/** Supplied only for actions that explicitly support cancellation. */
export interface SourceAdminOperation {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface SourceAdminActionResult {
  readonly outcome: 'completed' | 'blocked';
  readonly message: string;
  /** Explicitly requested, transient disclosure. Never include it in a message, draft or snapshot. */
  readonly secret?: string;
  /** Stable contract term. The host retains the plugin message for unknown terms. */
  readonly messageCode?: string;
  /** Set false if success makes an immediate refresh impossible, such as a server shutdown. */
  readonly refresh?: boolean;
  /** After creating or removing a record, reload its parent list if no other draft would be lost. */
  readonly returnToParent?: boolean;
  /** After verifying removal of the item, close its editor and discard obsolete detail views for this slot. */
  readonly itemRemoved?: boolean;
}

export interface CrossSourceWatchEvent {
  eventId: string;
  originServerId: string;
  originProfileId: string;
  originItemId: string;
  domain: MediaDomain;
  providerIds: ProviderIds;
  editionKey: string;
  kind?: 'playback' | 'favorite';
  positionSeconds: number;
  durationSeconds: number;
  played: boolean;
  favorite?: boolean;
  updatedAt: number;
}

export interface CrossSourceWatchState {
  originServerId: string;
  originProfileId: string;
  originItemId: string;
  domain: MediaDomain;
  providerIds: ProviderIds;
  editionKey: string;
  updatedAt: number;
  playback?: Pick<CrossSourceWatchEvent, 'eventId' | 'updatedAt' | 'played' | 'positionSeconds' | 'durationSeconds'>;
  favorite?: { eventId: string; updatedAt: number; value: boolean };
}

/** Observed player gain in percent and mute state. Omit unsupported channels. */
export interface SourcePlaybackOutput {
  volume?: number;
  muted?: boolean;
}

/** Queue entries belong to this playback's source and account. Repeated items have distinct queue IDs. */
export interface SourcePlaybackQueue {
  readonly index: number;
  readonly entries: readonly { readonly itemId: string; readonly queueId: string }[];
  readonly repeat?: 'none' | 'one' | 'all';
  readonly shuffled?: boolean;
}

export interface SourcePlaybackReport extends SourcePlaybackOutput {
  readonly queue?: SourcePlaybackQueue;
}

export interface SourceReceiverControls {
  volume: boolean;
  mute: boolean;
  /** The current foreground surface can open music and spoken audio. */
  audioPlayback?: boolean;
  audioTracks?: boolean;
  subtitleTracks?: boolean;
  /** The receiver can repeat the active selection or queue and restore the original order after shuffling. */
  queueModes?: boolean;
  /** Queue edits refer to occurrence IDs issued by this receiver. */
  queueEdits?: boolean;
  /** The foreground receiver can present plain, non-interactive notices. */
  messages?: boolean;
  /** While idle the receiver can display a catalog item from this account. */
  itemPreviews?: boolean;
  /** Available only while the current video owns the corresponding overlay. */
  statistics?: boolean;
  onScreenDisplay?: boolean;
  /** The current player can switch between inline and fullscreen presentation. */
  fullscreen?: boolean;
}

/** Only for the receiving surface. Never a media control or an outgoing command. */
export interface SourceReceiverMessage {
  type: 'message';
  title?: string;
  text: string;
  /** If absent the viewer dismisses the notice explicitly. */
  timeoutMs?: number;
}

export type SourceQueueEditCommand =
  | { type: 'select-entry'; queueId: string }
  | { type: 'move-entry'; queueId: string; index: number }
  | { type: 'remove-entries'; queueIds: readonly string[] };
export type SourceReceiverCommand = SourceDeviceCommand | SourceQueueEditCommand;
/** A controller may identify an item. Only the receiving source supplies its content. */
export interface SourceReceiverPreview { type: 'preview'; itemId: string }
export type SourceDeviceRequest = SourceDeviceCommand | SourceRemoteInput | (SourceReceiverPreview & { media?: SourceDeviceMedia });
/** These events target a live video surface. They cannot navigate the application or synthesize input. */
export type SourceReceiverOverlay = { type: 'toggle-stats' } | { type: 'toggle-osd' } | { type: 'toggle-fullscreen' };
export type SourceReceiverEvent = SourceReceiverCommand | SourceReceiverMessage | SourceReceiverPreview | SourceReceiverOverlay;
/** Resolve a remote item under the receiving account. No playback grant is
 * issued until the host chooses the appropriate preparation method. */
export type SourceReceiverMedia =
  | { kind: 'audio'; track: SourceTrackEntry; versionId?: string }
  | { kind: 'video'; movie: SourceVideoDetail };

/** A reviewed remote queue. Identifiers are opaque and local to this review. */
export interface SourceDeviceQueue {
  revision: string;
  index: number;
  entries: readonly { queueId: string; title: string }[];
  /** Replacing a queue may restart the current item. Disclose it before sending. */
  select?: 'direct' | 'restart';
  move?: 'direct' | 'restart';
  remove?: boolean;
}

export interface SourceDeviceSound extends SourcePlaybackOutput {
  setVolume: boolean;
  up: boolean;
  down: boolean;
  mute?: 'mute' | 'unmute' | 'toggle-mute';
}

export interface SourcePlaybackDevice {
  id: string;
  name: string;
  client: string;
  /** The idle receiver can show details without starting playback. */
  canPreview?: boolean;
  /** Available even when idle. Always pass the revision back with a key or text. */
  remote?: SourceRemoteControls;
  playing?: { itemId: string; title: string; paused: boolean; position: number; duration?: number; canSeek: boolean;
    /** The source can forward a signed skip interval to the receiver. */
    relativeSeek?: boolean;
    /** A source-local revision, invalidated on a different playback or device. */
    revision?: string; sound?: SourceDeviceSound;
    /** The receiver accepts insertion and relative navigation even when it omits queue details. */
    queueControls?: boolean;
    /** Omit each setting unless both its state and its command are supported. */
    repeat?: SourcePlaybackQueue['repeat'];
    shuffled?: boolean;
    /** Zero-based occurrence within a queue reported by this receiver. */
    queue?: { index: number; length: number };
    /** Selectable tracks for this playback. The receiver resolves their source indices locally. */
    tracks?: readonly SourceTrackSummary[]; audio?: number; subtitle?: number };
}

export type SourceTrackCommand =
  | { type: 'audio-track'; index: number }
  | { type: 'subtitle-track'; index: number };

export type SourceSoundCommand =
  | { type: 'volume'; level: number }
  | { type: 'volume-up' }
  | { type: 'volume-down' }
  | { type: 'mute' }
  | { type: 'unmute' }
  | { type: 'toggle-mute' };

export type SourceQueueModeCommand =
  | { type: 'repeat'; mode: 'none' | 'one' | 'all' }
  | { type: 'shuffle'; enabled: boolean };

/** The source must confirm support for the requested media again before sending. */
export type SourceDeviceMedia = 'video' | 'audio';

export type SourceDeviceCommand =
  | SourceQueueModeCommand
  | SourceSoundCommand
  | SourceTrackCommand
  | { type: 'play'; itemId: string; versionId?: string; position: number; audio?: number; subtitle?: number; media?: SourceDeviceMedia;
      /** Ordered source items. The selected ID equals itemIds[index]. Track and resume choices apply to that occurrence only. */
      queue?: { readonly itemIds: readonly string[]; readonly index: number } }
  | { type: 'enqueue'; placement: 'next' | 'last'; itemIds: readonly string[]; media?: SourceDeviceMedia }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'rewind' }
  | { type: 'fast-forward' }
  /** Signed offset in seconds against the receiver's current playback clock. */
  | { type: 'seek-relative'; offset: number }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'toggle' }
  | { type: 'stop' }
  | { type: 'seek'; position: number };

export interface SourceRealtimeConnection {
  /** Socket URL for this authenticated source. May include per-session credentials. */
  readonly url: string;
  readonly messageTypeField: string;
  /** After an established connection closes with one of these codes, read the
   * account again over the authenticated transport. Close reasons stay private. */
  readonly accessReviewCloseCodes?: readonly number[];
  /** Request a private review while subscribed when the server omits some
   * grant changes. An integer from 30,000 to 86,400,000 milliseconds. */
  readonly accessReviewIntervalMs?: number;
  /** Map server events to affected views. No event payload is shared between views. */
  readonly invalidationTypes: Readonly<Record<string, 'catalog' | 'user-state' | 'configuration-changed' | 'recordings-changed' | 'playback-settings'>>;
  /** Named subscriptions for administration views. Omit both frames when the
   * server pushes the event unconditionally. Only invalidations leave the socket owner. */
  readonly adminFeeds?: Readonly<Record<string, {
    readonly event: string;
    /** Additional server messages that invalidate this topic without a separate subscription. */
    readonly additionalEvents?: readonly string[];
  } & ({ readonly start: string; readonly stop: string } | { readonly start?: never; readonly stop?: never })>>;
  /** Forward just these message types to the originating session's group event decoder. */
  readonly syncMessageTypes?: readonly string[];
  /** Decoded only by the originating source while a receiver is active. */
  readonly deviceMessageTypes?: readonly string[];
  readonly keepAlive?: {
    readonly requestType: string;
    readonly timeoutField: string;
    readonly reply: string;
  };
}

export interface SourceSession extends Partial<SourcePresentationContract> {
  /** Public settings for an anonymous discovery catalog, keyed by its input schema. */
  readonly discoverySettings?: SourcePluginFieldValues;
  /** Scoped settings record the provider can read to reuse a key after verifying the endpoint. */
  readonly discoveryCredentialKey?: string;
  /** Exposed only when this connection is configured to read comment sidecars. */
  readDanmakuSidecar?(reference: string, signal?: AbortSignal): Promise<string>;
  readonly serverId: string;
  readonly serverName: string;
  readonly address?: string;
  readonly userId?: string;
  readonly username?: string;
  readonly playable: boolean;
  /** Current playback grant. A media account can retain catalog access and DVR
   * management when this is false. Omit to defer authorization to playback commands. */
  readonly playbackAllowed?: boolean;
  /** Providers interpret their own identity format. User IDs are opaque to the host. */
  readonly accountKind?: SourceAccountKind;
  readonly isApiKeyAdmin?: boolean;
  readonly deliveryModes?: readonly StreamDeliveryMode[];
  readonly websocketUrl?: string;
  readonly realtime?: SourceRealtimeConnection;
  /** Re-read this connection's delivery policy after a playback-settings
   * invalidation. Socket payloads never become transport credentials. */
  refreshPlaybackSettings?(): Promise<void>;
  /** Opaque cache partition for this account's visible media. Change it when
   * prior catalog identities may no longer be valid. Never use credentials. */
  readonly catalogScope?: string;
  /**
   * Re-read this account after a configuration notification or reconnect.
   * Request a fresh restore only if the existing session's grants changed.
   * Credentials and provider policy values stay inside the source.
   */
  reviewAccess?(signal: AbortSignal): Promise<{ reload: boolean; username?: string; catalogChanged?: boolean }>;
  /** Omission selects video. Only sources with audioCasting receive audio requests. */
  listPlaybackDevices?(media?: SourceDeviceMedia): Promise<readonly SourcePlaybackDevice[]>;
  /** Optional for audioCasting. Omission keeps this surface a video-only receiver. */
  receiverMedia?(itemId: string, versionId?: string): Promise<SourceReceiverMedia>;
  /** Read an item for display without preparing playback or changing watch state. */
  receiverPreview?(itemId: string, signal?: AbortSignal): Promise<import('./presentation.ts').SourceMediaCard>;
  /** Fetch only when the viewer opens a queue. Recheck the device revision. */
  readDeviceQueue?(device: string, revision: string): Promise<SourceDeviceQueue>;
  /** Re-read the ordered entries before accepting any edit of a reviewed queue. */
  editDeviceQueue?(device: string, revision: string, queueRevision: string, edit: SourceQueueEditCommand, signal?: AbortSignal): Promise<void>;
  /** Local protection for an authenticated account. Never use the PIN as a sign-in credential. */
  profileLockEnabled?(): Promise<boolean>;
  setProfileLock?(enabled: boolean): Promise<void>;
  verifyProfilePin?(pin: string): Promise<'accepted' | 'rejected' | 'unconfigured' | 'unsupported'>;
  /** Recheck cancellation between discovery and the command. A revoked grant cannot publish a new command. */
  sendDeviceCommand?(device: string, command: SourceDeviceRequest, revision?: string, signal?: AbortSignal): Promise<void>;
  setPlaybackReceiver?(enabled: boolean, controls?: SourceReceiverControls, signal?: AbortSignal): Promise<void>;
  decodeDeviceCommand?(message: unknown): SourceReceiverEvent | undefined | Promise<SourceReceiverEvent | undefined>;
  approveDeviceSignIn?(code: string, signal?: AbortSignal): Promise<void>;
  /** Resolve one explicitly chosen URL under this connection. The result uses
   * an opaque ID and can be reopened through details without publishing URLs. */
  resolveMediaLink?(address: string): Promise<SourceCatalogEntry>;
  browseMovies?(search: string, offset: number, resumeOnly?: boolean, metadataLocale?: string, order?: SourceDiscoveryOrder, signal?: AbortSignal): Promise<SourceCatalogPage>;
  browseSeries?(search: string, offset: number, metadataLocale?: string, order?: SourceDiscoveryOrder, signal?: AbortSignal): Promise<SourceCatalogPage>;
  /** On-demand identity lookup for a personal playback account. Return only
   * records sharing at least one requested ID and no conflicting shared ID. */
  matchCatalog?(domain: 'movie' | 'series', ids: ProviderIds, offset: number, signal?: AbortSignal): Promise<SourceCatalogMatches>;
  browseTrending?(window: 'day' | 'week', offset: number, metadataLocale?: string, signal?: AbortSignal): Promise<{
    entries: readonly (SourceCatalogEntry & { domain: 'movie' | 'series' })[]; next: number | null;
  }>;
  /** Public metadata. Movie and series IDs can overlap within a discovery source. */
  catalogDetails?(domain: 'movie' | 'series', itemId: string, metadataLocale?: string, signal?: AbortSignal): Promise<SourceCatalogDetail>;
  seriesSeasons?(seriesId: string, signal?: AbortSignal): Promise<SourceSeriesDetail>;
  missingEpisodes?(seriesId: string, query: SourceMissingEpisodeQuery, signal?: AbortSignal): Promise<SourceMissingEpisodePage>;
  seasonEpisodes?(seriesId: string, seasonId?: string, metadataLocale?: string, signal?: AbortSignal): Promise<readonly SourceEpisodeEntry[]>;
  nextUp?(offset: number, signal?: AbortSignal): Promise<SourceNextUpPage>;
  details?(itemId: string, selectedVersionId?: string, revealSpoilers?: boolean, signal?: AbortSignal): Promise<SourceVideoDetail>;
  /** Parts and intros form an ordered playback sequence. For those two kinds return
   * contiguous pages with the next absolute offset or null. Parts exclude the first file. */
  videoExtras?(itemId: string, kind: SourceVideoExtra, offset?: number, filter?: SourceVideoFilter, signal?: AbortSignal): Promise<SourceVideoExtraPage>;
  prepare?(
    itemId: string,
    position: number,
    supported: readonly string[],
    useDecoder?: boolean,
    options?: SourcePrepareOptions,
  ): Promise<SourcePreparedStream>;
  /** Negotiate a replacement after the outgoing playback has stopped. */
  selectQuality?(optionId: string, positionMs: number, request: SourceQualityRequest): Promise<SourcePreparedStream>;
  /** Only on explicit user request. Consume the entire body within the account
   * boundary and return the observed byte count. Honor cancellation while reading. */
  sampleTransfer?(bytes: number, signal: AbortSignal): Promise<SourceTransferSample>;
  /** Renew the current authorization without allocating a new playback session.
   * Keep the same id, edition, quality, track selection and protection. Return
   * the complete stream with new URLs and a later absolute expiresAtMs. */
  refreshStream?(sessionId: string): Promise<SourcePreparedStream>;
  /** Recheck this slot's approval and return the current ticket, renewing near expiry.
   * initialEndpoint identifies the original selection across both renewal methods.
   * Keep the same origin, path and query keys. A replacement cannot shorten the ticket lifetime. */
  renewMatroskaWindows?(sessionId: string, initialEndpoint: string): Promise<SourceMatroskaWindows | undefined>;
  /** Original edition attachments followed by optional fallback fonts.
   * Called only for an active, unprotected on-demand video. Return links
   * for this session and its current authorization, under the connected
   * source base. Discard old links on renewal or stop. Sizes are in bytes. */
  subtitleFonts?(sessionId: string): Promise<readonly SourceSubtitleFont[]>;
  /** Read the approved stream base, set it for this profile, or withdraw consent with null.
   * For account settings, declare externalMatroskaProxy and supply prepare and renewMatroskaWindows. */
  matroskaProxyBase?(value?: string | null): Promise<string | null>;
  /** Enumerate all immediate children, starting at /. The host grants further
   * navigation from this listing and matches sidecars across the whole folder. */
  listDirectory?(virtualPath: string, signal?: AbortSignal): Promise<readonly SourceVfsEntry[]>;
  /** Bind a verified file group to a stable account-local ID understood by
   * details, prepare, refreshStream and, when supported, readDanmakuSidecar. */
  selectVfsVideo?(selection: SourceVfsVideo, signal?: AbortSignal): Promise<string>;
  browseArtists?(search: string, offset: number, signal?: AbortSignal): Promise<SourceMusicPage<SourceArtistEntry>>;
  browseMusicGenres?(search: string, offset: number, signal?: AbortSignal): Promise<SourceMusicPage<SourceMusicGenreEntry>>;
  browseGenreTracks?(genreId: string, search: string, offset: number, signal?: AbortSignal): Promise<SourceMusicPage<SourceTrackEntry>>;
  browseAlbums?(search: string, offset: number, artistId?: string, signal?: AbortSignal): Promise<SourceMusicPage<SourceAlbumEntry>>;
  browseAudiobooks?(search: string, offset: number, signal?: AbortSignal): Promise<SourceMusicPage<SourceTrackEntry>>;
  browseTracks?(search: string, offset: number, artistId?: string, signal?: AbortSignal): Promise<SourceMusicPage<SourceTrackEntry>>;
  albumTracks?(albumId: string, signal?: AbortSignal): Promise<readonly SourceTrackEntry[]>;
  /** One source-ordered mix for a track, album, artist, eligible genre or playlist in this account.
   * Return up to 200 tracks, including any seed in its intended position.
   * An empty result leaves the current queue intact. No playback is started here. */
  instantMix?(seedId: string, signal?: AbortSignal): Promise<readonly SourceTrackEntry[]>;
  /** Authorize one queued track without retiring the active stream. Its session ID must be unique.
   * Honor mediaSourceId when a queued occurrence has a saved edition.
   * The first start promotes the reservation. Stop without start cancels it. */
  prepareNextTrack?: SourceSession['prepareTrack'];
  prepareTrack?(trackId: string, profiles: readonly SourceDirectAudioProfile[], options?: SourceTrackOptions): Promise<SourcePreparedStream>;
  lyrics?(trackId: string, mediaSourceId?: string): Promise<readonly SourceLyricLine[]>;
  browseBooks?(search: string, offset: number, signal?: AbortSignal): Promise<SourceCatalogPage>;
  /** One open owns the manifest and its progress. Honor revocation before publishing local state. */
  bookManifest?(itemId: string, signal?: AbortSignal): Promise<SourceBookManifest>;
  /** Declare transformation metadata for both native and streamed original-file downloads. */
  readonly downloadRangeHeaders?: SourceMediaRangeHeaders;
  /** One short-lived request for a native transfer. Never persist these transport credentials. */
  downloadSource?(itemId: string, versionId: string, mediaSourceId?: string): Promise<{ url: string; headers: Record<string, string> }>;
  /** Open the authorized original for this edition, preserving status, byte headers and streaming body. */
  openDownload?(itemId: string, versionId: string, request: SourceDownloadRequest): Promise<Response>;
  reportBookProgress?(itemId: string, progress: SourceBookProgressInput, signal?: AbortSignal): Promise<void>;
  /** Resolve a photo card by ID, independently of album browsing. Optional for refreshing a photo from a page. */
  photo?(id: string): Promise<SourcePhotoEntry>;
  /** Declare photos to expose the gallery. Include a usable imageUrl for every photo on the page. */
  browsePhotos?(search: string, offset: number, albumId?: string, signal?: AbortSignal): Promise<SourcePhotoPage>;
  /** Fixed series times can match a UTC weekday and time, a UTC time on any day, or a server-defined schedule. */
  readonly seriesTimeBasis?: 'utc' | 'utc-time' | 'server';
  listChannels?(offset?: number, limit?: number, settings?: SourceChannelQuery, signal?: AbortSignal): Promise<readonly SourceChannelEntry[]>;
  /** Offer only if both channel lists support tag filtering. Search is applied before paging. */
  listChannelTags?(offset: number, limit: number, search: string, signal?: AbortSignal): Promise<readonly SourceChannelTag[]>;
  /** Page the account's favorites at the source, before applying the page limit. */
  listFavoriteChannels?: SourceSession['listChannels'];
  epgGrid?(startIso: string, endIso: string, channelIds?: readonly string[], signal?: AbortSignal): Promise<readonly SourceEpgProgram[]>;
  /** Resolve one airing and its channel in this account without opening a stream. */
  programDetails?(programId: string, signal?: AbortSignal): Promise<SourceSuggestedProgram>;
  guideRange?(signal?: AbortSignal): Promise<SourceGuideRange>;
  listSuggestedPrograms?(filter: SourceProgramFilter, offset: number, limit: number, signal?: AbortSignal):
    Promise<{ entries: readonly SourceSuggestedProgram[]; next: number | null }>;
  /** Stop new allocations on cancellation. Drain any outstanding allocation and release its handle before rejecting. */
  prepareLiveChannel?(channelId: string, supported: readonly string[], useDecoder: boolean, signal?: AbortSignal): Promise<SourcePreparedStream>;
  /** Called before the player first requests stream bytes, so teardown can also release a pending encoding. */
  beginLiveStreamRead?(sessionId: string): void | Promise<void>;
  /** Inspect only the active live input. Never open another tuner to probe it. */
  liveMedia?(sessionId: string): Promise<SourceLiveMedia | undefined>;
  recordingDefaults?(request: Omit<SourceRecordingScheduleRequest, 'options'>, signal?: AbortSignal): Promise<SourceRecordingDefaults>;
  /** Recheck cancellation between a recorder preflight and its write. Never replay a lost response. */
  scheduleRecording?(request: SourceRecordingScheduleRequest, signal?: AbortSignal): Promise<{ timerId?: string; utcWindowNotice: boolean }>;
  listRecordings?(offset?: number, limit?: number, signal?: AbortSignal): Promise<SourceRecordingsPage>;
  /** Resolve the active, viewable copy of this exact airing without starting playback or managing its timer. */
  recordingForProgram?(airing: SourceEpgProgram, signal?: AbortSignal): Promise<SourceRecordingEntry | undefined>;
  listRecordingTimers?(signal?: AbortSignal): Promise<readonly SourceRecordingTimer[]>;
  /** Fetch one existing recording or series rule by its account-local identity. */
  recordingTimer?(id: string, series: boolean, recordingId?: string, signal?: AbortSignal): Promise<SourceRecordingTimer>;
  editRecordingTimer?(id: string, series: boolean, edit: SourceRecordingEdit, signal?: AbortSignal): Promise<void>;
  cancelRecordingTimer?(id: string, series: boolean, expected?: SourceRecordingTimer, signal?: AbortSignal): Promise<void>;
  searchSyncItems?(term: string, offset: number, seriesId?: string): Promise<import('./presentation.ts').SourceCardPage>;
  canCreateSyncGroup?(): Promise<boolean>;
  listSyncGroups?(): Promise<readonly SourceSyncGroup[]>;
  getSyncGroup?(groupId: string): Promise<SourceSyncGroup>;
  createSyncGroup?(name: string): Promise<SourceSyncGroup>;
  joinSyncGroup?(groupId: string): Promise<void>;
  leaveSyncGroup?(): Promise<void>;
  syncClock?(): Promise<{ receivedMs: number; sentMs: number }>;
  sendSyncAction?(action: SyncAction): Promise<void>;
  decodeSyncEvent?(message: unknown): SyncEvent | undefined | Promise<SyncEvent | undefined>;
  /** Forms for the signed-in person. These grants are separate from server and item administration. */
  loadAccountState?(page?: string, uiLocale?: string, formats?: SourceAdminFormats): Promise<SourceAdminState>;
  readAccountImage?(baseline: Readonly<Record<string, unknown>>, fieldId: string): Promise<string>;
  saveAccountState?(changes: Readonly<Record<string, unknown>>, baseline: Readonly<Record<string, unknown>>): Promise<SourceAdminState>;
  performAccountAction?(actionId: string, values: Readonly<Record<string, unknown>>, baseline: Readonly<Record<string, unknown>>,
    operation?: SourceAdminOperation): Promise<SourceAdminActionResult>;
  /** Native forms use the same provider-owned configuration grant without loading page HTML. */
  loadAdminState?(page?: string, presentation?: 'form', uiLocale?: string, formats?: SourceAdminFormats,
    query?: Readonly<Record<string, unknown>>): Promise<SourceAdminState>;
  /** Item-only accounts never receive a server settings entry point. Revalidate every page and operation. */
  loadItemAdminState?(page: string, presentation?: 'form', uiLocale?: string, formats?: SourceAdminFormats): Promise<SourceAdminState>;
  /** List roots, or children of a directory previously offered for this field and slot. Values are opaque to the renderer. */
  browseAdminDirectory?(baseline: Readonly<Record<string, unknown>>, fieldId: string, parent?: string): Promise<readonly SourceAdminPathEntry[]>;
  readAdminResource?(baseline: Readonly<Record<string, unknown>>, reference: string, kind: 'script' | 'style'): Promise<string>;
  /** Resolve one image-preview field of this revision. Return JPEG/PNG data or a public HTTP(S) URL. */
  readAdminImage?(baseline: Readonly<Record<string, unknown>>, fieldId: string): Promise<string>;
  /** Recalculate a dependent form without committing any change. Return a
   * fresh private revision. Saving still receives all unsaved edits together. */
  previewAdminState?(selection: Readonly<Record<string, unknown>>,
    baselineSnapshot: Readonly<Record<string, unknown>>): Promise<SourceAdminState>;
  saveAdminState?(
    changes: Readonly<Record<string, unknown>>,
    baselineSnapshot: Readonly<Record<string, unknown>>,
  ): Promise<SourceAdminState>;
  performAdminAction?(actionId: string, values: Readonly<Record<string, unknown>>, baseline?: Readonly<Record<string, unknown>>,
    operation?: SourceAdminOperation): Promise<SourceAdminActionResult>;
  ingestCrossSourceWatchEvents?(events: readonly CrossSourceWatchEvent[]): Promise<{ accepted: number }>;
  listCrossSourceWatchStates?(domain: MediaDomain, providerIds: ProviderIds, offset: number): Promise<{
    entries: readonly CrossSourceWatchState[]; next: number | null;
  }>;
  setFavorite?(itemId: string, favorite: boolean): Promise<void>;
  update?(
    sessionId: string,
    event: 'start' | 'progress' | 'stop',
    position: number,
    paused: boolean,
    tracks?: { audio?: number; subtitle?: number },
    /** True only for a stop after reaching the end of the actual stream. */
    ended?: boolean,
    /** Finite duration in seconds from the playing decoder, when known for an on-demand item. */
    duration?: number,
    output?: SourcePlaybackReport,
  ): Promise<void>;
  signOut(): Promise<void>;
  /** Release the local runtime while keeping the persisted login valid. */
  dispose?(): void | Promise<void>;
}

export interface SourcePlugin {
  readonly manifest: PluginManifest;
  connect(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<SourceSession>;
  restore?(context: SourcePluginConnectContext): Promise<SourceSession>;
  beginDeviceSignIn?(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<SourceDeviceSignIn>;
  /** Receives only the selected endpoint and ephemeral, private storage. */
  beginConnectionFlow?(context: SourcePluginConnectContext): Promise<SourceConnectionFlow>;
}

export interface DanmakuComment {
  timeSeconds: number;
  text: string;
  mode?: 'scroll' | 'top' | 'bottom';
  color?: string;
  source?: string;
  level?: number;
}

export interface DanmakuFingerprint {
  title: string;
  fileName?: string;
  durationSeconds?: number;
  prefixMd5?: string;
  fileSizeBytes?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  sidecarXmlText?: string;
}

export interface DanmakuFilterRule {
  id: string;
  kind: 'keyword' | 'regex' | 'mode' | 'source' | 'below-level';
  pattern: string;
  enabled: boolean;
}

export interface DanmakuMatch {
  id: string;
  label: string;
  shiftSeconds?: number;
}

export interface DanmakuMatches {
  exact: boolean;
  /** The provider verified a single metadata match without a file hash. */
  verifiedMetadata?: boolean;
  matches: readonly DanmakuMatch[];
}

export interface DanmakuPlugin {
  readonly manifest: PluginManifest;
  findMatches?(
    fingerprint: DanmakuFingerprint,
    context: SourcePluginConnectContext,
    values: SourcePluginFieldValues,
    method: 'match' | 'search',
  ): Promise<DanmakuMatches>;
  fetchComments(
    fingerprint: DanmakuFingerprint,
    context: SourcePluginConnectContext,
    values?: SourcePluginFieldValues,
    match?: DanmakuMatch,
  ): Promise<readonly DanmakuComment[]>;
  filterComments?(
    comments: readonly DanmakuComment[],
    rules: readonly DanmakuFilterRule[],
  ): readonly DanmakuComment[] | Promise<readonly DanmakuComment[]>;
}

export interface VideoMaskDescriptor {
  modelAsset?: string;
  /** Local model inventory containing the file name, byte length, SHA-256 and tensor shapes. */
  modelMetadataAsset?: string;
  /** Index in the model's confidence masks. A single-channel model uses zero. */
  foregroundChannel?: number;
  shaderAssets?: readonly string[];
  inputWidth: number;
  inputHeight: number;
  desktopHz: number;
  mobileHz: number;
  confidenceThreshold: number;
  featherRadiusPx: number;
  temporalAlpha: number;
  outputFormat: 'r8-alpha';
}

export interface VideoMaskPlugin {
  readonly manifest: PluginManifest;
  describeMask(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<VideoMaskDescriptor> | VideoMaskDescriptor;
}

export interface SpatialDepthDescriptor {
  /** All role paths are relative to the package root and must occur in manifest.assets.
   * Quest ncnn metadata pins licenseAsset/licenseSha256 and both graph and weights
   * (file, bytes, sha256). Each member names a bundled asset or a raw DEFLATE slice
   * (offset, deflateBytes) of ncnn.archiveUrl with the declared archiveBytes. */
  modelMetadataAsset: string;
  /** Vulkan compute, 8×8. Set 0 binds the sampled image and three contiguous float32 planes.
   * The shader supplies the model's RGB/BGR channel order and preprocessing range.
   * Push constants are (uvec2 size, vec2 cropOffset, vec2 cropScale, uint transfer). */
  preprocessShaderAsset: string;
  /** GLES fragment pass with currentGrid and previousGrid samplers (16×9) and a 17×1 summary. */
  sceneShaderAsset: string;
  /** packedDepth (two FP16 samples per RGBA8 texel), previousDepth, depthRange and boolean hasHistory. */
  normalizeShaderAsset: string;
  /** Full-resolution picture and normalized earlier/later depths with temporalMix and signed eyeStrength (−1…1). */
  dibrShaderAsset: string;
  /** The Quest preprocessing buffer is NCHW. */
  inputLayout?: 'nchw' | 'nhwc';
  inputWidth: number;
  inputHeight: number;
  /** Quest consumes one direct scalar plane at input resolution. Packed 2×2 tiles require a different backend. */
  outputLayout: 'nhwc-2x2-unshuffle' | 'nchw-direct';
  relativeInverseDepth: boolean;
  sceneCutReset: boolean;
  /** Quest delays the picture, audio and spatial subtitles by one decoded frame period. */
  targetDelayFrames: number;
}

export interface SpatialDepthPlugin {
  readonly manifest: PluginManifest;
  describeDepth(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<SpatialDepthDescriptor> | SpatialDepthDescriptor;
}

/** WebGPU computeMain, 8x8 workgroup. Group 0 binds these inputs in order,
 * followed by one write-only rgba16float storage texture. Numeric inputs
 * reference earlier stages. The optional frame uniform is a u32 counter. */
export interface VideoShaderStage {
  asset: string;
  inputs: readonly (number | 'source' | 'sampler' | 'frame')[];
  scale?: 1 | 2;
  pixelsPerInvocation?: 1 | 2;
}

export interface VideoShaderPassDescriptor {
  id: string;
  name: string;
  localizedNames?: Readonly<Record<string, string>>;
  category: 'upscale' | 'sharpen' | 'denoise' | 'deband' | 'crop' | 'temporal';
  tier: 'fast' | 'medium' | 'hq';
  wgslAsset?: string;
  glslAsset?: string;
  /** Ordered mpv hook files and WebGPU graph for the same selectable effect. */
  glslAssets?: readonly string[];
  stages?: readonly VideoShaderStage[];
  scaleFactor?: number;
  desktopOnly?: boolean;
  hdrDowngradeToSdr?: boolean;
}

export interface VideoShaderPlugin {
  readonly manifest: PluginManifest;
  listPasses(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<readonly VideoShaderPassDescriptor[]> | readonly VideoShaderPassDescriptor[];
}

export interface DeclarativeGpuPlugin {
  readonly manifest: PluginManifest;
  readonly modelAsset?: string;
  readonly shaderAssets?: readonly string[];
}

export type WebEngineBackendKind = 'system-webview' | 'custom-chromium';

export interface WebEngineProfile {
  profileId: string;
  label: string;
  ephemeral: boolean;
  builtInDefault?: boolean;
  /** Cleanup was interrupted. Only a retry of deleteProfile is available. */
  removalPending?: true;
}

export type WebContentMode = 'auto' | 'mobile' | 'desktop' | 'hybrid-watch';
export interface PageMatch { query: string; found?: boolean; current?: number; total?: number }

export interface WebAuthProbe {
  origin: string;
  cookieNames: readonly string[];
}

export interface WebEngineTabViewport {
  /** Presence only, scoped to this view's site and profile. */
  authenticated?: boolean | 'unknown';
  matches?: PageMatch;
  activeScriptCount?: number;
  matchingScriptIds?: readonly string[];
  sleeping?: boolean;
  contentMode?: WebContentMode;
  tabId: string;
  parentTabId?: string;
  profileId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  adblockPaused: boolean;
  certificateWarning?: boolean;
  scriptsPaused: boolean;
  crashed?: boolean;
  video?: {
    mediaKey?: string; status: 'available' | 'protected' | 'unavailable'; target?: 'webgpu-canvas' | 'openxr-surface';
    /** Available geometry of the host's unprotected SDR display. No access to its surface or pixels. */
    spatial?: { width: number; height: number };
  };
}

export interface WebEngineUserscriptRegistration {
  id?: string;
  /** Full source including its UserScript metadata block. */
  code: string;
}

export interface WebEngineUserscript extends WebEngineUserscriptRegistration {
  id: string;
  sourceUrl?: string;
  name: string;
  version?: string;
  enabled: boolean;
  matches: readonly string[];
  connectDomains: readonly string[];
  grants: readonly string[];
  runAt: 'document-start' | 'document-end' | 'document-idle';
}

export type WebDataKind = 'all' | 'cookies' | 'storage' | 'cache';

/** Per-origin restrictions on ordinary web actions. These never grant device access. */
export interface WebSitePermissions {
  origin: string;
  popups: boolean;
  downloads: boolean;
}

export interface WebDataRemoval {
  readonly kinds: readonly WebDataKind[];
  readonly recent: readonly WebDataKind[];
  readonly bySite: readonly WebDataKind[];
  readonly siteScope: 'record' | 'origin' | 'domain' | 'none';
}

/** Only display metadata crosses the workspace boundary. The platform owns
 * selection, copying the unpacked resources and confirming requested access. */
export interface WebExtensionItem {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  hasAction: boolean;
  error?: string;
}
export type WebExtensionCommand = { kind: 'list' | 'install' }
  | { kind: 'enable' | 'disable' | 'remove'; id: string }
  | { kind: 'perform'; id: string; tabId: string };

export interface WebsiteLanguages {
  followInterface: boolean;
  tags: readonly string[];
}

/** Only metadata and the user's own rules cross the workspace boundary. */
export interface WebFilterState {
  count: number;
  enabled: boolean;
  nextCheck: number;
  busy: boolean;
  failed: boolean;
  userRules: string;
  userRulesEnabled: boolean;
  sources: readonly {
    id: string; title: string; host: string; url: string; enabled: boolean; automatic: boolean; regional: boolean;
    updated?: number; checked?: number; version?: string; failed: boolean;
  }[];
}

export type WebFilterCommand =
  | { kind: 'protection'; enabled: boolean }
  | { kind: 'refresh'; dueOnly?: boolean }
  | { kind: 'subscribe' | 'remove'; id: string }
  | { kind: 'enable'; id: string; enabled: boolean }
  | { kind: 'edit'; rules: string };

export interface WebEngineController {
  browserPerformance?(input: { energy: 'off' | 'low' | 'unplugged'; preload: 'off' | 'standard' | 'extended'; activeTab?: string }):
    Promise<{ battery: boolean; preload: boolean; saving: boolean; hardware?: boolean }>;
  canSleepTab?(tabId: string, url: string): Promise<boolean>;
  readonly userAgents?: Readonly<Record<'mobile' | 'desktop', string>>;
  readonly defaultContentMode?: 'mobile' | 'desktop';
  readonly backend: WebEngineBackendKind;
  readonly namedProfiles: boolean;
  readonly privateProfiles: boolean;
  readonly privateWindow?: boolean;
  readonly dataRemoval?: WebDataRemoval;
  readonly downloadTargets?: 'http' | 'same-origin';
  setSitePermissions(profileId: string, rules: readonly WebSitePermissions[]): Promise<void>;
  listWebDataSites(profileId: string): Promise<readonly string[]>;
  clearWebData(profileId: string, selection: { kind: WebDataKind; site?: string; hours?: 1 | 24 | 168 | 672 }): Promise<void>;
  listProfiles(): Promise<readonly WebEngineProfile[]>;
  ensureProfile(profileId: string, options?: { label?: string; ephemeral?: boolean }): Promise<WebEngineProfile>;
  deleteProfile(profileId: string): Promise<void>;
  getProfileValue(profileId: string, key: string): Promise<string | null>;
  setProfileValue(profileId: string, key: string, value: string | null): Promise<void>;
  listDownloads(profileId: string): Promise<readonly WorkspaceDownloadItem[]>;
  downloadFiles?(profileId: string, ids: readonly string[]): Promise<readonly WorkspaceDownloadFile[]>;
  forgetDownload(profileId: string, id: string): Promise<void>;
  openTab(input: { profileId?: string; url: string; contentMode?: WebContentMode; originalPage?: boolean; userAgent?: string; hardwareAcceleration?: boolean }): Promise<WebEngineTabViewport>;
  navigateTab(tabId: string, url: string): Promise<WebEngineTabViewport>;
  readTab(tabId: string): Promise<{ view: WebEngineTabViewport; popups: readonly string[]; scriptLink?: string;
    contextMenu?: { link?: string; media?: string } }>;
  controlTab(tabId: string, command: 'back' | 'forward' | 'reload' | 'stop' | 'find' | 'clearMatches', text?: string, backwards?: boolean): Promise<void>;
  closeTab(tabId: string): Promise<void>;
  hibernateInactiveProfiles(activeProfileId: string): Promise<void>;
  setDomainShields?(tabId: string, shields: { adblockPaused?: boolean; scriptsPaused?: boolean }): Promise<WebEngineTabViewport>;
  contentFilters?(command?: WebFilterCommand): Promise<WebFilterState>;
  browserLanguages?(tags?: readonly string[]): Promise<WebsiteLanguages>;
  webExtensions?(profileId: string, command: WebExtensionCommand): Promise<readonly WebExtensionItem[]>;
  listUserscripts?(profileId: string): Promise<readonly WebEngineUserscript[]>;
  registerUserscript?(profileId: string, script: WebEngineUserscriptRegistration): Promise<WebEngineUserscript>;
  setUserscriptEnabled?(profileId: string, id: string, enabled: boolean): Promise<void>;
  removeUserscript?(profileId: string, id: string): Promise<void>;
  /** Attach the host's frame controls. Only the player can approve an
   * SDR conversion or choose a pass. No pixels or handles reach the plugin. */
  setFrameCaptureTarget?(tabId: string, target: 'none' | 'webgpu-canvas' | 'openxr-surface'): Promise<{ active: boolean; protectedContentBypassed: boolean }>;
}

export interface WorkspaceBookmark {
  id: string;
  profileId: string;
  title: string;
  url: string;
  folder?: string;
  folderPath?: readonly string[];
  importOrder?: number;
  createdAt: number;
}

export interface WorkspaceBookmarkFolder {
  path: readonly string[];
  importOrder?: number;
  toolbar: boolean;
  createdAt: number;
  modifiedAt: number;
}

export interface WorkspaceHistoryItem {
  id: string;
  profileId: string;
  title: string;
  url: string;
  visitedAt: number;
}

export interface WorkspaceDownloadFile {
  id: string;
  fileName: string;
  receivedBytes: number;
  playableInClient: boolean;
  readableInClient?: boolean;
}

export interface WorkspaceDownloadItem extends WorkspaceDownloadFile {
  profileId: string;
  url: string;
  mimeType?: string;
  totalBytes?: number;
  status: 'downloading' | 'completed' | 'cancelled' | 'failed' | 'missing';
  startedAt?: number;
}

export const workspaceIconIds = [
  'home', 'back', 'forward', 'reload', 'stop', 'search', 'close', 'plus', 'tabs', 'bookmark', 'bookmark-filled',
  'history', 'reopen', 'download', 'find', 'shield', 'shield-off', 'script', 'desktop', 'mobile', 'theater', 'shader',
  'vr-headset', 'user', 'incognito', 'trash', 'settings', 'more', 'external', 'lock', 'unlock', 'warning',
  'play', 'book-open', 'copy', 'folder', 'filter', 'globe', 'print', 'camera', 'devtools', 'moon',
] as const;
export type WorkspaceIconId = typeof workspaceIconIds[number];

/** Data-only controls. Only the owning plugin interprets actions and field names. */
export interface WorkspaceAction {
  shortcut?: string;
  icon?: WorkspaceIconId;
  badge?: number | string;
  danger?: boolean;
  emphasis?: boolean;
  disabledReason?: string;
  input?: 'button' | 'switch' | 'radio';
  id: string;
  label: string;
  payload?: Readonly<Record<string, unknown>>;
  disabled?: boolean;
  pressed?: boolean;
  confirmation?: string;
  /** The host writes the displayed address only after a direct user gesture. */
  copyAddress?: string;
  /** A host-confirmed native download, restricted to the last hit in the current document. */
  pageDownload?: { tabId: string; url: string };
  /** Resolved by the host on a user gesture, never by a worker RPC. */
  download?: { profileId: string; id: string; operation: 'play' | 'read' | 'delete' };
}

export interface WorkspaceForm {
  key: string;
  fields: readonly { name: string; label: string; value?: string; required?: boolean; focus?: boolean; multiline?: boolean; invalid?: string }[];
  submit: WorkspaceAction;
  remove?: WorkspaceAction;
}

export interface WorkspaceChrome {
  savingPower?: boolean;
  mode: 'browser' | 'site-workspace';
  preferences?: {
    settingsId?: string; title: string; bar: WorkspaceAction; bookmarks: WorkspaceAction; home: WorkspaceAction;
    homeButton: 'hidden' | 'before' | 'after'; address: 'auto' | 'host' | 'full'; suggestions: boolean;
    newTabBookmarks: boolean; newTabHistory: boolean;
    sections: readonly { label: string; icon: WorkspaceIconId; items: readonly (WorkspaceAction |
      { languages: WebsiteLanguages; submit: WorkspaceAction } |
      { startup: {
        choices: readonly WorkspaceAction[];
        pages: readonly { url: string; edit: WorkspaceAction; remove: WorkspaceAction; up: WorkspaceAction; down: WorkspaceAction }[];
        current: WorkspaceAction; add: WorkspaceAction; save: string; cancel: string; address: string; invalid: string; duplicate: string;
      } } |
      { agent: { label: string; original: string; value: string; invalid: string; reset: string; cancel: string; submit: WorkspaceAction } } |
      { label: string; detail?: string; choices: readonly WorkspaceAction[] } |
      { label: string; field: { value: string; placeholder: string; invalid?: string; submit: WorkspaceAction } })[] }[];
  };
  title: string;
  contentMode: WebContentMode;
  omnibox?: {
    displayHost: string; fullUrl: string; loading: boolean;
    security: 'https' | 'http' | 'blank'; bookmarked: boolean;
    shieldState: 'active' | 'paused' | 'unavailable'; activeScriptCount: number;
    searchEngine: string; engines: readonly WorkspaceAction[];
  };
  primaryActions: readonly (WorkspaceAction & { icon: WorkspaceIconId })[];
  overflowSections: readonly { label: string; actions: readonly WorkspaceAction[] }[];
  activeSheet?: 'tabs' | 'bookmarks' | 'history' | 'downloads' | 'shields' | 'scripts' | 'script-editor' | 'extensions'
    | 'permissions' | 'privacy' | 'profiles' | 'context-menu' | 'shaders' | 'new' | 'settings' | 'bookmark-editor' | 'recovery';
  findBar?: { open: boolean; query: string; result?: PageMatch; previous: WorkspaceAction; close: WorkspaceAction };
  mediaAccessory?: { status: 'available' | 'protected' | 'unavailable'; shaderActive: boolean; spatialCaptureAvailable: boolean; action: WorkspaceAction };
  tabs?: readonly { tabId: string; label: string; depth: number; status: 'active' | 'loading' | 'sleeping' | 'crashed' | 'ready';
    statusLabel?: string; select: WorkspaceAction; close: WorkspaceAction }[];
  newTab?: WorkspaceAction;
  tabMenu?: { duplicate: string; earlier: string; later: string };
  reopenTab?: WorkspaceAction;
  recentlyClosed?: {
    title: string; restoreAll?: WorkspaceAction;
    items: readonly { key: string; site?: string; url?: string; restore: WorkspaceAction; remove?: WorkspaceAction }[];
  };
  startPage?: { title: string; shortcuts: readonly WorkspaceAction[] };
  linkMenu?: { background: string; copy: string; edit: string; bookmark: string; remove: string; removeHistory: string; delete: string };
  historyUndo?: { message: string; action: WorkspaceAction };
  bookmarkUndo?: WorkspaceChrome['historyUndo'];
  closedTabUndo?: { title: string; message: string; action: WorkspaceAction };
  profile?: WorkspaceAction;
  bookmark?: WorkspaceAction;
  siteActions?: readonly WorkspaceAction[];
  scriptMenu?: { title: string; master: WorkspaceAction; items: readonly WorkspaceAction[]; manage: WorkspaceAction };
  find?: WorkspaceAction;
  /** Ordered by the provider. Absent when the next back belongs to the host. */
  back?: WorkspaceAction;
}

export interface WorkspaceControls {
  chrome?: WorkspaceChrome;
  leading?: readonly WorkspaceAction[];
  primary?: WorkspaceForm;
  actions: readonly WorkspaceAction[];
  tools?: WorkspaceForm;
  panel?: {
    title: string;
    scriptImport?: { url: string; finish: WorkspaceAction };
    bookmarkImport?: WorkspaceAction;
    removal?: {
      range: string; limited: string; manage: string; status?: string;
      ranges: readonly { label: string; value: number; confirm: string }[];
      submit: WorkspaceAction;
    };
    filterLists?: string;
    actions: readonly WorkspaceAction[];
    forms?: readonly WorkspaceForm[];
    rows: readonly { key: string; title: string; detail?: string; notes?: string; depth?: number; actions: readonly WorkspaceAction[] }[];
    empty?: string;
  };
}

export interface WorkspaceSnapshot {
  controls?: WorkspaceControls;
  activeProfileId: string;
  profiles: readonly WebEngineProfile[];
  tabs: readonly WebEngineTabViewport[];
  activeTabId?: string;
  bookmarks: readonly WorkspaceBookmark[];
  bookmarkFolders?: readonly WorkspaceBookmarkFolder[];
  history: readonly WorkspaceHistoryItem[];
  downloads: readonly WorkspaceDownloadItem[];
  searchQuery?: string;
}

/**
 * To display a localized validation failure, reject with an Error named
 * "WorkspaceMessage". Its message must be safe to display as plain text in
 * context.locale. Other exceptions receive a host-localized fallback.
 */
export interface WorkspaceSession {
  getSnapshot(): Promise<WorkspaceSnapshot>;
  executeAction(action: string, payload?: Readonly<Record<string, unknown>>): Promise<WorkspaceSnapshot>;
  dispose(): Promise<void>;
}

export interface WorkspacePlugin {
  readonly manifest: PluginManifest;
  openWorkspace(values: SourcePluginFieldValues, context: SourcePluginConnectContext): Promise<WorkspaceSession>;
}

export interface WebViewportMatchRule {
  contentModes?: readonly Exclude<WebContentMode, 'auto'>[];
  matches: readonly string[];
  cssAssets?: readonly string[];
  /** Matched scripts receive pluginLocale as a lexical BCP 47 string, never a host or account object. */
  jsAssets?: readonly string[];
  /** One declared script can register a site adapter with the document's core player. */
  playerAdapter?: string;
  /** HTTPS CDN suffixes for page-authorized media, scoped to this adapter's document matches. */
  mediaHosts?: readonly string[];
  runAt?: 'document-start' | 'document-end';
}

export type MediaDomain = 'movie' | 'series' | 'episode' | 'album' | 'track' | 'book' | 'photo' | 'channel';

export interface ProviderIds {
  tmdb?: string;
  imdb?: string;
  tvdb?: string;
  musicbrainz?: string;
  anilist?: string;
}

export interface QualityOption {
  id: string;
  label: string;
  bitrate?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  hdr?: string;
  tierHint?: 'audio' | 'low' | 'medium' | 'high' | 'ultra' | 'original' | 'auto';
  deliveryKind?: 'original' | 'transcode' | 'rendition' | 'preencoded';
  codec?: string;
  original: boolean;
  auto?: boolean;
}

export type StreamDeliveryMode = 'server' | 'proxy-via-server' | 'redirect-302' | 'redirect-proxy';

const uiFieldKinds = [
  'text', 'secret', 'number', 'switch', 'select', 'multiselect', 'key-value-table', 'record-list',
  'path-rules', 'directory-picker', 'file-picker', 'status-card', 'image-preview', 'danger-action', 'rule-io', 'sandbox-html-link',
] as const;
export type UiFieldKind = (typeof uiFieldKinds)[number];

export interface UiSchemaOption {
  value: string;
  label: string;
  labelKey?: string;
  /** Additional public search terms such as aliases. Raw option values are never searched implicitly. */
  keywords?: string;
  disabled?: boolean;
}

/** Directory entries are navigable. A file can only be selected by a file picker. */
export interface SourceAdminPathEntry extends UiSchemaOption {
  /** Omitted by directory-only providers. */
  kind?: 'file' | 'directory';
}

export interface UiFieldCondition {
  effect: 'visible' | 'enabled';
  fieldId: string;
  operator: 'equal' | 'notEqual' | 'greater' | 'greaterOrEqual' | 'less' | 'lessOrEqual' | 'isNull' | 'hasValue';
  value?: string | number | boolean | null;
}

export interface UiPathRule {
  path: string;
  value: string;
}

/** One string cell in an ordered record. Options restrict it to a single listed value. */
export interface UiRecordColumn {
  id: string;
  label: string;
  labelKey?: string;
  /** Fixed lists can reserve cells whose values belong to the source. */
  readOnly?: boolean;
  required?: boolean;
  options?: readonly UiSchemaOption[];
}

export interface UiSchemaField {
  id: string;
  kind: UiFieldKind;
  label: string;
  labelKey?: string;
  description?: string;
  descriptionKey?: string;
  required?: boolean;
  /** http-origins accepts one HTTP(S) origin per line in a multiline text field. */
  format?: 'url' | 'http-origins';
  multiline?: boolean;
  /** rule-io exchanges JSON documents by default, or one regular expression per line. */
  ruleFormat?: 'json' | 'regex';
  autocomplete?: 'username' | 'current-password' | 'new-password';
  /** Confirm a preceding new password in the same section without sending mismatched values. */
  confirmSecret?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: readonly UiSchemaOption[];
  /** Multiselect entries are unique. Preserve the user's explicit priority
   * order and provide reordering controls when this is true. */
  ordered?: boolean;
  /** Only record-list fields declare columns. Duplicates and row order are significant. */
  columns?: readonly UiRecordColumn[];
  /** Optional non-display row identity. The source supplies a unique opaque
   * token per existing record. New rows carry an empty string. */
  recordKey?: string;
  /** Keep exactly the row identities in defaultValue, while allowing reordering. */
  fixedRows?: boolean;
  confirmMessage?: string;
  confirmMessageKey?: string;
  /** Repeat the visible read-only status cards from this section in the confirmation. */
  confirmVisibleStatus?: boolean;
  /** After confirmation the action receives an image data URI or a file
   * encoded as extension:base64 under the action ID, outside the draft. */
  attachment?: 'image' | 'file';
  /** Required for files. Lowercase extensions without a dot. */
  extensions?: readonly string[];
  /** Smaller per-action limit on the decoded file, in bytes. */
  maxBytes?: number;
  /** Expose a cancel command for this action while the provider is working. */
  cancellable?: boolean;
  /** Optional translation for a read-only status, independent of the stored value. */
  statusKey?: string;
  /** Values for declared message parameters. Never interpreted as message templates. */
  textParameters?: Readonly<Record<string, string | number>>;
  defaultValue?: unknown;
  visibleWhen?: { fieldId: string; equals: string | number | boolean };
  /** All conditions for an effect must hold, including conditions inherited from a group. */
  conditions?: readonly UiFieldCondition[];
}

export interface UiSchemaSection {
  id: string;
  title: string;
  titleKey?: string;
  fields: readonly UiSchemaField[];
}

export interface UiSchemaDocument {
  version: 1;
  sections: readonly UiSchemaSection[];
  i18n?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Readable before connecting. Examples are display-only, never actions or links. */
export interface SourceConnectionGuide {
  readonly title: string;
  /** Start optional instructions at this shared step in each topic. */
  readonly details?: { readonly label: string; readonly from: string };
  readonly topics: readonly { readonly id: string; readonly title: string; readonly steps: readonly string[];
    readonly action?: { readonly label: string } }[];
  readonly steps: Readonly<Record<string, { readonly text: string; readonly example?: string }>>;
  /** Translation keys are title, details, topic.<id>, action.<id> and step.<id>. */
  readonly i18n?: UiSchemaDocument['i18n'];
}

export function localizeConnectionGuide(guide: SourceConnectionGuide, locale: string) {
  return {
    title: resolveSchemaText(guide, 'title', guide.title, locale),
    topics: guide.topics.map(topic => ({
      id: topic.id, title: resolveSchemaText(guide, 'topic.' + topic.id, topic.title, locale),
      ...guide.details && { details: { at: topic.steps.indexOf(guide.details.from),
        label: resolveSchemaText(guide, 'details', guide.details.label, locale) } },
      ...topic.action && { action: {
        label: resolveSchemaText(guide, 'action.' + topic.id, topic.action.label, locale) } },
      steps: topic.steps.map(id => {
        const { text, example } = guide.steps[id]!;
        return { id, text: resolveSchemaText(guide, 'step.' + id, text, locale), example };
      }),
    })),
  };
}

export interface PluginManifest {
  id: string;
  name: string;
  /** Optional BCP 47 display names. Identity, persistence and permissions always use id. */
  localizedNames?: Readonly<Record<string, string>>;
  version: string;
  slot: PluginSlot;
  entry?: string;
  defaultEnabled?: boolean;
  sourceCapabilities?: readonly SourceDomainCapability[];
  deviceApproval?: SourceDeviceApproval;
  connectionGuide?: SourceConnectionGuide;
  /** One monochrome path in a 24-unit square, or the application symbol. No SVG markup. */
  sourceMark?: string;
  /** Public product names, read relative to the entered address without account or device data. */
  serverProbe?: {
    path: string; names: readonly string[]; alternatePrefix?: string;
    /** A literal false at setupComplete on a product match requests initial setup. */
    info?: { path: string; product: string; name: string; setupComplete?: string };
  };
  requiredHostCapabilities?: readonly HostCapability[];
  /** Fixed HTTPS API origins in addition to the user's configured connection endpoints. */
  networkOrigins?: readonly string[];
  /** A GET for one resource ID below the HTTPS prefix may be delivered by a CDN.
   * Only list transient signature headers that a browser may forward to the CDN. */
  deliveryRedirects?: readonly { prefix: string; headers: readonly string[] }[];
  /** Lowercase extension headers, in addition to the SDK's standard HTTP request fields. */
  requestHeaders?: readonly string[];
  /** Native HTTP only. Cookie names are scoped to one declared HTTPS origin. */
  sessionCookies?: { origin: string; names: readonly string[] };
  /** Public origin sent as the media referrer for the current playlist entry. */
  mediaReferrer?: string;
  /** Compiled into the native player from bundled sources only. Never an API request header. */
  nativeMediaUserAgent?: string;
  /** Fixed source API identity. Only applied after the native host authorizes the request. */
  nativeApiUserAgent?: string;
  /** Additional response fields to expose over the native HTTP bridge. */
  responseHeaders?: readonly string[];
  assets?: readonly string[];
  /** Optional source picture aspect requirement of a spatial-depth model, width then height. */
  sourceAspectRatio?: readonly [number, number];
  webMatches?: readonly WebViewportMatchRule[];
  /** Matched locally for direct navigation or identifier-only catalog lookup. */
  mediaLinks?: readonly MediaLinkRule[];
  authProbe?: WebAuthProbe;
  uiSchema?: UiSchemaDocument;
}

export interface ScopedStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
}

const VALID_SLOTS = new Set<string>(['source', 'danmaku', 'video-mask', 'spatial-depth', 'video-shader', 'playback-filter', 'workspace']);
const VALID_HOST_CAPS = new Set<string>([
  'rawHttpHeaders', 'tvRemote', 'sidecarProcess', 'vulkanFp16', 'tfliteGpu', 'webgl2', 'webgpu', 'videoShader', 'playbackFilter', 'crossSourceSyncHub', 'localFilesystem', 'webEngine',
]);
const VALID_SOURCE_CAPS = new Set<string>([
  'offlineDownload',
  'manageRecordings',
  'catalog', 'metadata', 'search', 'onlineVideo', 'playback', 'vfs', 'urlResolver', 'streamExtractor',
  'qualitySelection', 'transferTest', 'externalMatroskaProxy', 'deviceSignIn', 'connectionFlow', 'approveDeviceSignIn', 'liveTvDvr', 'reader', 'photos', 'music', 'instantMix', 'musicGenres', 'audiobooks',
  'syncPlay', 'devicePlayback', 'audioCasting', 'profileLock', 'userState', 'crossSourceSyncHub', 'declarativeAdmin', 'declarativeItemAdmin', 'declarativeAccount',
]);
const VALID_UI_KINDS = new Set<string>(uiFieldKinds);
const PORTABLE_ENTRY_EXT = /\.(?:mjs|js)$/i;
const PORTABLE_ASSET_EXT = /\.(?:js|mjs|json|css|tflite|onnx|ncnn|param|bin|glsl|wgsl|vert|frag|comp)$/i;
const CSS_ASSET_EXT = /\.css$/i;
const JS_ASSET_EXT = /\.(?:js|mjs)$/i;
const HTTPS_MATCH_PATTERN_RE = /^https:\/\/(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/[^\s#]*$/;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;

function isSafeRelativePath(path: string): boolean {
  if (!path || /[\x00-\x1f\x7f?#\\]/.test(path)) return false;
  if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  const parts = path.split('/');
  return parts.every(part => part !== '' && part.trim() === part && part !== '.' && part !== '..');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateOptions(field: Record<string, unknown>, errors: string[]) {
  if (!Array.isArray(field.options) || ((field.kind === 'select' || field.kind === 'multiselect') && !field.options.length)) {
    errors.push(`Field ${String(field.id)} requires non-empty options.`);
  } else {
    const optionValues = new Set<string>();
    for (const rawOption of field.options) {
      if (!isPlainRecord(rawOption) || typeof rawOption.value !== 'string'
        || (!rawOption.value.trim() && !(rawOption.value === '' && field.kind === 'select' && field.required === false))
        || (rawOption.disabled !== undefined && typeof rawOption.disabled !== 'boolean')
        || (rawOption.keywords !== undefined && typeof rawOption.keywords !== 'string')
        || typeof rawOption.label !== 'string' || !rawOption.label.trim()) {
        errors.push(`Field ${String(field.id)} contains an invalid option entry.`);
        continue;
      }
      if (rawOption.labelKey !== undefined && (typeof rawOption.labelKey !== 'string' || !rawOption.labelKey.trim())) {
        errors.push(`Field ${String(field.id)} option ${rawOption.value} has an invalid labelKey.`);
      }
      if (optionValues.has(rawOption.value)) {
        errors.push(`Field ${String(field.id)} contains duplicate option value: ${rawOption.value}`);
      } else {
        optionValues.add(rawOption.value);
      }
    }
  }
}

export function validateUiSchema(input: unknown): { valid: true; schema: UiSchemaDocument } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainRecord(input)) return { valid: false, errors: ['UI schema must be an object.'] };
  const doc = input;
  if (doc.version !== 1) errors.push('UI schema version must be 1.');
  if (!Array.isArray(doc.sections) || !doc.sections.length) {
    errors.push('UI schema must contain at least one section.');
  } else {
    const sectionIds = new Set<string>();
    const fieldIds = new Set<string>();
    for (const rawSection of doc.sections) {
      if (!isPlainRecord(rawSection)) { errors.push('Section must be an object.'); continue; }
      const section = rawSection;
      if (typeof section.id !== 'string' || !section.id.trim()) errors.push('Section requires a non-empty id.');
      else if (sectionIds.has(section.id)) errors.push(`Duplicate section id: ${section.id}`);
      else sectionIds.add(section.id);
      if (typeof section.title !== 'string' || !section.title.trim()) errors.push(`Section ${String(section.id)} requires a title.`);
      if (!Array.isArray(section.fields)) { errors.push(`Section ${String(section.id)} requires a fields array.`); continue; }
      const newPasswords = new Set<string>();
      for (const rawField of section.fields) {
        if (!isPlainRecord(rawField)) { errors.push('Field must be an object.'); continue; }
        const field = rawField;
        if (typeof field.id !== 'string' || !field.id.trim()) errors.push('Field requires a non-empty id.');
        else if (fieldIds.has(field.id)) errors.push(`Duplicate field id: ${field.id}`);
        else fieldIds.add(field.id);
        if (typeof field.kind !== 'string' || !VALID_UI_KINDS.has(field.kind)) {
          errors.push(`Unsupported UI field kind: ${String(field.kind)}`);
        }
        if (typeof field.label !== 'string' || !field.label.trim()) errors.push(`Field ${String(field.id)} requires a label.`);
        for (const key of ['labelKey', 'descriptionKey', 'confirmMessageKey', 'statusKey']) {
          const value = field[key];
          if (value !== undefined && (typeof value !== 'string' || !value.trim() || (key === 'statusKey' && field.kind !== 'status-card'))) {
            errors.push(`Field ${String(field.id)} has an invalid ${key}.`);
          }
        }
        if (field.textParameters !== undefined && (!isPlainRecord(field.textParameters)
          || Object.values(field.textParameters).some(value => typeof value !== 'string' && !Number.isFinite(value)))) {
          errors.push(`Field ${String(field.id)} has invalid translation parameters.`);
        }
        if (field.kind === 'record-list') {
          if (field.fixedRows !== undefined && (typeof field.fixedRows !== 'boolean'
            || field.fixedRows && (!field.recordKey || !Array.isArray(field.defaultValue)))) {
            errors.push('Invalid fixed records for ' + String(field.id) + '.');
          }
          if (!Array.isArray(field.columns) || !field.columns.length || field.options !== undefined) {
            errors.push(`Field ${String(field.id)} requires non-empty columns and per-column options.`);
          } else {
            const ids = new Set<string>();
            if (field.recordKey !== undefined) {
              if (typeof field.recordKey !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(field.recordKey)
                || ['constructor', 'prototype'].includes(field.recordKey)) {
                errors.push('Invalid record identity for ' + String(field.id) + '.');
              } else ids.add(field.recordKey);
            }
            for (const column of field.columns) {
              if (!isPlainRecord(column) || typeof column.id !== 'string' || !column.id.trim() || ids.has(column.id)
                || typeof column.label !== 'string' || !column.label.trim()
                || column.labelKey !== undefined && (typeof column.labelKey !== 'string' || !column.labelKey.trim())
                || column.readOnly !== undefined && (typeof column.readOnly !== 'boolean' || column.readOnly && !field.fixedRows)
                || column.required !== undefined && typeof column.required !== 'boolean') {
                errors.push(`Field ${String(field.id)} contains an invalid or duplicate column.`);
                continue;
              }
              ids.add(column.id);
              if (column.options !== undefined) {
                validateOptions({ ...column, kind: 'select' }, errors);
                if (Array.isArray(column.options) && !column.options.some(option => isPlainRecord(option) && !option.disabled)) {
                  errors.push(`Column ${column.id} requires a selectable option.`);
                }
              }
            }
          }
        } else if (field.columns !== undefined || field.recordKey !== undefined || field.fixedRows !== undefined) {
          errors.push('Unexpected columns for ' + String(field.id) + '.');
        }
        if (field.ordered !== undefined && (field.kind !== 'multiselect' || typeof field.ordered !== 'boolean')) {
          errors.push('Invalid selection order for ' + String(field.id) + '.');
        }
        if (field.kind === 'select' || field.kind === 'multiselect' || field.options !== undefined) {
          validateOptions(field, errors);
        }
        if (field.format !== undefined && field.format !== 'url'
          && !(field.format === 'http-origins' && field.kind === 'text' && field.multiline === true)) {
          errors.push(`Unsupported field format: ${String(field.format)}`);
        }
        if (field.ruleFormat !== undefined && (field.kind !== 'rule-io' || !['json', 'regex'].includes(String(field.ruleFormat)))) {
          errors.push(`Unsupported rule format: ${String(field.ruleFormat)}`);
        }
        if (field.kind === 'number' && ([field.min, field.max, field.step].some(n => n !== undefined && !Number.isFinite(n)) ||
          (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) ||
          (typeof field.step === 'number' && field.step <= 0))) errors.push(`Invalid numeric constraints for ${String(field.id)}.`);
        const typed = field as unknown as UiSchemaField;
        if (isInputField(typed) && typed.defaultValue !== undefined && !errors.length) {
          const issue = fieldValueError({ ...typed, required: false }, typed.defaultValue);
          if (issue) errors.push(`Invalid default for ${typed.id}: ${issue}`);
        }
        if (field.confirmSecret !== undefined && (field.autocomplete !== 'new-password' || !field.required ||
            typeof field.confirmSecret !== 'string' || !newPasswords.has(field.confirmSecret))) {
          errors.push(`Invalid password confirmation on ${String(field.id)}.`);
        }
        if (field.autocomplete === 'new-password') {
          if (field.kind !== 'secret' || field.multiline || field.defaultValue !== undefined)
            errors.push(`Invalid new password field: ${String(field.id)}.`);
          else if (field.required && !field.confirmSecret && typeof field.id === 'string') newPasswords.add(field.id);
        } else if (field.autocomplete !== undefined && field.autocomplete !== 'username' && field.autocomplete !== 'current-password') {
          errors.push(`Unsupported field autocomplete: ${String(field.autocomplete)}`);
        }
        if (field.confirmVisibleStatus !== undefined && (field.kind !== 'danger-action' ||
          typeof field.confirmVisibleStatus !== 'boolean' || field.attachment)) {
          errors.push(`Field ${String(field.id)} cannot use confirmVisibleStatus.`);
        }
        if (field.kind === 'danger-action' && (typeof field.confirmMessage !== 'string' || !field.confirmMessage.trim())) {
          errors.push(`Danger action ${String(field.id)} requires a confirmMessage.`);
        }
        if ((field.attachment !== undefined && (field.kind !== 'danger-action' || (field.attachment !== 'image' && field.attachment !== 'file')))
          || (field.attachment === 'file' ? !validExtensions(field.extensions) : field.extensions !== undefined)
          || (field.maxBytes !== undefined && (field.attachment !== 'file' || !validFileLimit(field.maxBytes)))) {
          errors.push(`Invalid action attachment for ${String(field.id)}.`);
        }
        if (field.cancellable !== undefined && (field.kind !== 'danger-action' || typeof field.cancellable !== 'boolean')) {
          errors.push(`Invalid action cancellation setting for ${String(field.id)}.`);
        }
        if (field.visibleWhen !== undefined && (!isPlainRecord(field.visibleWhen)
          || typeof field.visibleWhen.fieldId !== 'string' || !field.visibleWhen.fieldId.trim()
          || !['string', 'number', 'boolean'].includes(typeof field.visibleWhen.equals))) {
          errors.push(`UI field ${String(field.id)} has an invalid visibility condition.`);
        }
        if (field.conditions !== undefined && (!Array.isArray(field.conditions) || field.conditions.length > 128 ||
          field.conditions.some(rule => !isPlainRecord(rule) || !['visible', 'enabled'].includes(String(rule.effect)) ||
            typeof rule.fieldId !== 'string' || !rule.fieldId.trim() ||
            !(['isNull', 'hasValue'].includes(String(rule.operator)) ||
              (['equal', 'notEqual'].includes(String(rule.operator)) && (rule.value === null || ['string', 'boolean', 'number'].includes(typeof rule.value))) ||
              (['greater', 'greaterOrEqual', 'less', 'lessOrEqual'].includes(String(rule.operator)) && Number.isFinite(rule.value)))))) {
          errors.push(`UI field ${String(field.id)} has an invalid condition.`);
        }
      }
    }
  }
  if (doc.i18n !== undefined) {
    if (!isPlainRecord(doc.i18n)) {
      errors.push('UI schema i18n must be an object mapping locale tags to message maps.');
    } else {
      for (const [locale, table] of Object.entries(doc.i18n)) {
        if (!locale.trim() || !isPlainRecord(table)) {
          errors.push(`UI schema i18n entry for ${locale} must be a string map.`);
          continue;
        }
        for (const [msgKey, msgVal] of Object.entries(table)) {
          if (!msgKey.trim() || typeof msgVal !== 'string') {
            errors.push(`UI schema i18n entry ${locale}.${msgKey} must be a string.`);
          }
        }
      }
    }
  }
  return errors.length ? { valid: false, errors } : { valid: true, schema: doc as unknown as UiSchemaDocument };
}

const reservedHeader = /^(?:(?:access-control-|proxy-|sec-|x-forwarded-|x-original-|x-rewrite-).*|connection|content-length|cookie2?|expect|forwarded|host|keep-alive|origin|referer|set-cookie2?|te|trailer|transfer-encoding|upgrade|via|x-real-ip|x-http-method(?:-override)?|x-method-override)$/;

export function isPluginHeader(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(name) && !reservedHeader.test(name);
}

function validConnectionGuide(guide: unknown) {
  const only = (item: unknown, names: string[]): item is Record<string, unknown> =>
    isPlainRecord(item) && Object.keys(item).every(key => names.includes(key));
  const identifier = (key: unknown): key is string => typeof key === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(key);
  const text = (value: unknown, limit: number) => typeof value === 'string' && value.trim().length > 0
    && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2066-\u2069\ufeff]/u.test(value);
  if (!only(guide, ['title', 'topics', 'steps', 'details', 'i18n']) || !text(guide.title, 160)
    || !Array.isArray(guide.topics) || !guide.topics.length || guide.topics.length > 12
    || !isPlainRecord(guide.steps) || Object.keys(guide.steps).length > 96) return false;
  const keys = new Map([['title', 160]]);
  const details = guide.details;
  if (details !== undefined) {
    if (!only(details, ['from', 'label']) || !identifier(details.from) || !text(details.label, 128)) return false;
    keys.set('details', 128);
  }
  const used = new Set<string>();
  const steps = guide.steps;
  for (const topic of guide.topics) {
    if (!only(topic, ['id', 'title', 'steps', 'action']) || !identifier(topic.id) || keys.has('topic.' + topic.id)
      || !text(topic.title, 160) || !Array.isArray(topic.steps) || !topic.steps.length || topic.steps.length > 24
      || details !== undefined && topic.steps.indexOf(details.from) < 1
      || new Set(topic.steps).size !== topic.steps.length) return false;
    keys.set('topic.' + topic.id, 160);
    if (topic.action !== undefined) {
      const action = topic.action;
      if (!only(action, ['label']) || !text(action.label, 128)) return false;
      keys.set('action.' + topic.id, 128);
    }
    for (const id of topic.steps) {
      if (!identifier(id) || !Object.hasOwn(steps, id)) return false;
      used.add(id);
    }
  }
  for (const [id, step] of Object.entries(steps)) {
    if (!used.has(id) || !only(step, ['text', 'example']) || !text(step.text, 1200)) return false;
    if (step.example !== undefined && (typeof step.example !== 'string' || !step.example.trim()
      || step.example.length > 1024 || /[^\x20-\x7e]/u.test(step.example))) return false;
    keys.set('step.' + id, 1200);
  }
  if (guide.i18n === undefined) return true;
  if (!isPlainRecord(guide.i18n) || Object.keys(guide.i18n).length > 64) return false;
  let total = 0;
  for (const [tag, table] of Object.entries(guide.i18n)) {
    if (tag.length > 64 || !/^[a-z]{2,3}(?:-[a-z\d]{1,8})*$/i.test(tag) || !isPlainRecord(table)) return false;
    for (const [key, value] of Object.entries(table)) {
      if (typeof value !== 'string' || !text(value, keys.get(key) ?? 0)) return false;
      total += value.length;
      if (total > 256 * 1024) return false;
    }
  }
  return true;
}

export function validatePluginManifest(input: unknown): { valid: true; manifest: PluginManifest } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainRecord(input)) return { valid: false, errors: ['Manifest must be an object.'] };
  const raw = input;
  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id)) errors.push('Manifest id must be lowercase kebab-case (3–64 chars).');
  if (typeof raw.name !== 'string' || !raw.name.trim()) errors.push('Manifest requires a non-empty name.');
  if (raw.localizedNames !== undefined && (!isPlainRecord(raw.localizedNames)
    || Object.keys(raw.localizedNames).length > 128 || Object.entries(raw.localizedNames).some(([tag, value]) =>
      !/^[a-z]{2,3}(?:-[a-z\d]{1,8})*$/i.test(tag) || tag.length > 64 ||
      typeof value !== 'string' || !value.trim() || value.length > 200))) {
    errors.push('Localized names must map language tags to display names.');
  }
  if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) errors.push('Manifest version must follow semver.');
  if (typeof raw.slot !== 'string' || !VALID_SLOTS.has(raw.slot)) errors.push(`Unsupported plugin slot: ${String(raw.slot)}`);
  if (raw.defaultEnabled !== undefined && typeof raw.defaultEnabled !== 'boolean') {
    errors.push('Manifest defaultEnabled must be a boolean.');
  }
  if (raw.entry !== undefined) {
    if (typeof raw.entry !== 'string' || !isSafeRelativePath(raw.entry) || !PORTABLE_ENTRY_EXT.test(raw.entry)) {
      errors.push('Manifest entry must be a safe relative .mjs or .js path.');
    }
  } else if (raw.slot === 'source' || raw.slot === 'danmaku' || raw.slot === 'workspace' || raw.slot === 'spatial-depth') {
    errors.push(`Slot ${String(raw.slot)} requires a portable ES module entry.`);
  }
  let hasWebEngineCapability = false;
  if (raw.networkOrigins !== undefined && (!Array.isArray(raw.networkOrigins) || raw.networkOrigins.some(value => {
    try { return typeof value !== 'string' || new URL(value).protocol !== 'https:' || new URL(value).origin !== value || value.includes('*'); }
    catch { return true; }
  }))) errors.push('networkOrigins must contain exact HTTPS origins.');
  if (raw.nativeApiUserAgent !== undefined && (raw.slot !== 'source' || typeof raw.nativeApiUserAgent !== 'string'
    || raw.nativeApiUserAgent.length > 200 || !/^[a-zA-Z0-9][a-zA-Z0-9 ._(),;/-]*$/.test(raw.nativeApiUserAgent)
    || raw.nativeApiUserAgent.trim() !== raw.nativeApiUserAgent
    || Array.isArray(raw.requestHeaders) && raw.requestHeaders.includes('user-agent'))) {
    errors.push('Invalid native API user agent.');
  }
  if (raw.nativeMediaUserAgent !== undefined && (raw.slot !== 'source' || typeof raw.nativeMediaUserAgent !== 'string'
    || !raw.nativeMediaUserAgent.length || raw.nativeMediaUserAgent.length > 200
    || /[^a-zA-Z0-9 ._();/-]/.test(raw.nativeMediaUserAgent))) {
    errors.push('Invalid native media user agent.');
  }
  if (raw.sessionCookies !== undefined || raw.mediaReferrer !== undefined) {
    const declared = (origin: unknown) => typeof origin === 'string' && Array.isArray(raw.networkOrigins)
      && raw.networkOrigins.includes(origin);
    if (raw.slot !== 'source' || !Array.isArray(raw.requiredHostCapabilities) || !raw.requiredHostCapabilities.includes('rawHttpHeaders')) {
      errors.push('Session cookies and media referrers require a native HTTP source.');
    }
    if (raw.mediaReferrer !== undefined && !declared(raw.mediaReferrer)) errors.push('Invalid media referrer.');
    const rule = raw.sessionCookies;
    if (rule !== undefined && (!isPlainRecord(rule) || !declared(rule.origin) || !Array.isArray(rule.names)
      || !rule.names.length || rule.names.length > 16 || new Set(rule.names).size !== rule.names.length
      || rule.names.some(value => typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)))) {
      errors.push('Invalid session cookie policy.');
    }
  }
  if (raw.deliveryRedirects !== undefined && (!Array.isArray(raw.deliveryRedirects) || raw.deliveryRedirects.length > 16
    || raw.deliveryRedirects.some(rule => {
      if (typeof rule?.prefix !== 'string' || !Array.isArray(rule.headers)) return true;
      try {
        const url = new URL(rule.prefix);
        return url.protocol !== 'https:' || !Array.isArray(raw.networkOrigins) || !raw.networkOrigins.includes(url.origin)
          || rule.prefix !== url.origin + url.pathname || !/^\/(?:[a-zA-Z0-9_-]+\/)+$/.test(url.pathname)
          || new Set(rule.headers).size !== rule.headers.length
          || rule.headers.some((field: unknown) => !isPluginHeader(field) || !field.startsWith('x-')
            || !Array.isArray(raw.requestHeaders) || !raw.requestHeaders.includes(field));
      } catch { return true; }
    }))) errors.push('Delivery redirects require an exact HTTPS directory and declared signature headers.');
  for (const key of ['requestHeaders', 'responseHeaders'] as const) {
    const headers = raw[key];
    if (headers !== undefined && (!Array.isArray(headers) || headers.length > 32 || new Set(headers).size !== headers.length
      || headers.some(name => !isPluginHeader(name) || (name === 'user-agent' && !(Array.isArray(raw.requiredHostCapabilities)
        && raw.requiredHostCapabilities.includes('rawHttpHeaders')))))) {
      errors.push(key + ' must contain unique permitted lowercase HTTP header names.');
    }
  }
  if (raw.requiredHostCapabilities !== undefined) {
    if (!Array.isArray(raw.requiredHostCapabilities) || raw.requiredHostCapabilities.some(c => typeof c !== 'string' || !VALID_HOST_CAPS.has(c))) {
      errors.push('Manifest contains unknown requiredHostCapabilities.');
    } else {
      hasWebEngineCapability = raw.requiredHostCapabilities.includes('webEngine');
    }
  }
  if (raw.sourceMark !== undefined && (raw.slot !== 'source' || typeof raw.sourceMark !== 'string' ||
    raw.sourceMark !== 'app' && (raw.sourceMark.length > 4096 || !/^[Mm][MmLlHhVvCcQqSsTtAaZz0-9., +\-]+$/.test(raw.sourceMark)))) {
    errors.push('Invalid source mark.');
  }
  if (raw.connectionGuide !== undefined && (raw.slot !== 'source' || !validConnectionGuide(raw.connectionGuide)
    || (raw.connectionGuide as SourceConnectionGuide).topics.some(topic => topic.action) &&
      (!Array.isArray(raw.sourceCapabilities) || !raw.sourceCapabilities.includes('connectionFlow')
        || !raw.sourceCapabilities.includes('declarativeAdmin')))) {
    errors.push('Invalid source connection guide.');
  }
  if (raw.serverProbe !== undefined) {
    const probe = raw.serverProbe;
    const path = (value: unknown) => typeof value === 'string' && value.length <= 160 && /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(value);
    const key = (value: unknown) => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value);
    if (raw.slot !== 'source' || !isPlainRecord(probe) || !path(probe.path)
      || probe.alternatePrefix !== undefined && !path(probe.alternatePrefix)
      || probe.info !== undefined && (!isPlainRecord(probe.info) || !path(probe.info.path) || !key(probe.info.product) || !key(probe.info.name)
        || probe.info.setupComplete !== undefined && !key(probe.info.setupComplete))
      || !Array.isArray(probe.names) || !probe.names.length || probe.names.length > 8
      || probe.names.some(name => typeof name !== 'string' || !name.trim() || name.length > 80)) {
      errors.push('Invalid public server probe.');
    }
  }
  if (raw.sourceCapabilities !== undefined) {
    if (raw.slot !== 'source') errors.push('sourceCapabilities is only valid for source plugins.');
    else if (!Array.isArray(raw.sourceCapabilities) || raw.sourceCapabilities.some(c => typeof c !== 'string' || !VALID_SOURCE_CAPS.has(c))) {
      errors.push('Manifest contains unknown sourceCapabilities.');
    }
  }
  if (raw.deviceApproval !== undefined) {
    const rule = raw.deviceApproval;
    if (raw.slot !== 'source' || !Array.isArray(raw.sourceCapabilities) || !raw.sourceCapabilities.includes('approveDeviceSignIn')
      || !isPlainRecord(rule) || Object.keys(rule).some(key => !['input', 'length', 'ignoreWhitespace'].includes(key))
      || rule.input !== 'text' && rule.input !== 'numeric'
      || rule.length !== undefined && (typeof rule.length !== 'number' || !Number.isInteger(rule.length) || rule.length < 1 || rule.length > 64)
      || rule.ignoreWhitespace !== undefined && typeof rule.ignoreWhitespace !== 'boolean') {
      errors.push('Invalid device sign-in approval rules.');
    }
  }
  if (Array.isArray(raw.requiredHostCapabilities) && raw.requiredHostCapabilities.includes('sidecarProcess')
    && (raw.slot !== 'source' || !Array.isArray(raw.sourceCapabilities)
      || !raw.sourceCapabilities.some(cap => cap === 'urlResolver' || cap === 'streamExtractor'))) {
    errors.push('sidecarProcess requires a source with urlResolver or streamExtractor capability.');
  }
  if (raw.sourceAspectRatio !== undefined && (raw.slot !== 'spatial-depth' || !Array.isArray(raw.sourceAspectRatio)
    || raw.sourceAspectRatio.length !== 2 || !raw.sourceAspectRatio.every(n => Number.isInteger(n) && n > 0 && n <= 0x7fffffff))) {
    errors.push('Spatial depth sourceAspectRatio requires two positive 32-bit integers.');
  }
  if (raw.assets !== undefined) {
    if (!Array.isArray(raw.assets)) errors.push('Manifest assets must be an array.');
    else for (const asset of raw.assets) {
      if (typeof asset !== 'string' || !isSafeRelativePath(asset) || !(PORTABLE_ASSET_EXT.test(asset)
        || /^(?:licen[cs]e|notice|copying)(?:[-_][\w-]+)?(?:\.(?:txt|md))?$/i.test(asset.split('/').pop()!))) {
        errors.push(`Non-portable or unsafe plugin asset: ${String(asset)}`);
      } else if (CSS_ASSET_EXT.test(asset) && !hasWebEngineCapability) {
        errors.push('CSS plugin assets are restricted to webEngine sub-viewport plugins and forbidden in host UI.');
      }
    }
  }
  if (raw.webMatches !== undefined) {
    if (!hasWebEngineCapability) {
      errors.push('Manifest webMatches requires webEngine in requiredHostCapabilities.');
    } else if (!Array.isArray(raw.webMatches) || !raw.webMatches.length) {
      errors.push('Manifest webMatches must be a non-empty array.');
    } else {
      for (const rule of raw.webMatches) {
        if (!isPlainRecord(rule) || !Array.isArray(rule.matches) || !rule.matches.length
          || rule.matches.some(pattern => typeof pattern !== 'string' || pattern.length > 2048 || !HTTPS_MATCH_PATTERN_RE.test(pattern)
            || /\.localhost\//.test(pattern))) {
          errors.push('Each webMatches rule requires HTTPS domain match patterns.');
          continue;
        }
        if (rule.contentModes !== undefined && (!Array.isArray(rule.contentModes) || !rule.contentModes.length ||
            rule.contentModes.some(mode => !['desktop', 'mobile', 'hybrid-watch'].includes(mode)))) {
          errors.push('webMatches contentModes must list supported layouts.');
        }
        if (rule.runAt !== undefined && rule.runAt !== 'document-start' && rule.runAt !== 'document-end') {
          errors.push(`Unsupported webMatches runAt: ${String(rule.runAt)}`);
        }
        if (rule.playerAdapter !== undefined && (typeof rule.playerAdapter !== 'string' ||
            !Array.isArray(rule.jsAssets) || !rule.jsAssets.includes(rule.playerAdapter))) {
          errors.push('webMatches playerAdapter must name a declared script in the same rule.');
        }
        if (rule.mediaHosts !== undefined && (!rule.playerAdapter || !Array.isArray(rule.mediaHosts)
          || !rule.mediaHosts.length || rule.mediaHosts.length > 12 || rule.mediaHosts.some(host =>
            typeof host !== 'string' || host.length > 253 || !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(host)
            || /\.(?:localhost|local|internal)$/.test(host)))) {
          errors.push('webMatches mediaHosts requires a player adapter and explicit CDN domains.');
        }
        for (const css of Array.isArray(rule.cssAssets) ? rule.cssAssets : rule.cssAssets !== undefined ? [null] : []) {
          if (typeof css !== 'string' || !isSafeRelativePath(css) || !CSS_ASSET_EXT.test(css)
            || !Array.isArray(raw.assets) || !raw.assets.includes(css)) {
            errors.push('webMatches cssAssets must be safe relative .css paths.');
          }
        }
        for (const js of Array.isArray(rule.jsAssets) ? rule.jsAssets : rule.jsAssets !== undefined ? [null] : []) {
          if (typeof js !== 'string' || !isSafeRelativePath(js) || !JS_ASSET_EXT.test(js)
            || !Array.isArray(raw.assets) || !raw.assets.includes(js) || js === raw.entry) {
            errors.push('webMatches jsAssets must be safe relative .js or .mjs paths.');
          }
        }
      }
    }
  }
  if (raw.mediaLinks !== undefined) {
    const workspace = raw.slot === 'workspace' && hasWebEngineCapability;
    const source = raw.slot === 'source' && Array.isArray(raw.sourceCapabilities)
      && raw.sourceCapabilities.includes('search') && raw.sourceCapabilities.includes('urlResolver');
    const matches = Array.isArray(raw.webMatches) ? raw.webMatches.flatMap(rule =>
      isPlainRecord(rule) && Array.isArray(rule.matches) ? rule.matches : []) : [];
    if ((!workspace && !source) || !Array.isArray(raw.mediaLinks) || !raw.mediaLinks.length || raw.mediaLinks.length > 32
      || raw.mediaLinks.some(rule => !validMediaLinkRule(rule) || workspace && rule.hosts.some(host =>
        !matches.some(pattern => {
          if (typeof pattern !== 'string') return false;
          const domain = pattern.slice(8).split('/')[0] ?? '';
          return domain.startsWith('*.') ? host === domain.slice(2) || host.endsWith(domain.slice(1)) : host === domain;
        })))) errors.push('Media links require bounded identifier rules and an allowed workspace host or a searchable URL resolver.');
  }
  if (raw.authProbe !== undefined) {
    const probe = raw.authProbe;
    const origin = isPlainRecord(probe) ? probe.origin : undefined;
    const names = isPlainRecord(probe) ? probe.cookieNames : undefined;
    if (raw.slot !== 'workspace' || !hasWebEngineCapability || !isPlainRecord(probe)
      || Object.keys(probe).some(key => key !== 'origin' && key !== 'cookieNames')
      || typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]{1,253}$/.test(origin)
      || !HTTPS_MATCH_PATTERN_RE.test(origin + '/*') || !Array.isArray(raw.webMatches)
      || !raw.webMatches.some(rule => isPlainRecord(rule) && Array.isArray(rule.matches)
        && rule.matches.some(pattern => {
          if (typeof pattern !== 'string') return false;
          const host = pattern.slice(8).split('/')[0] ?? '';
          const target = origin.slice(8);
          return host.startsWith('*.') ? target === host.slice(2) || target.endsWith(host.slice(1)) : target === host;
        }))
      || !Array.isArray(names) || !names.length || names.length > 8 || new Set(names).size !== names.length
      || names.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(name))) {
      errors.push('authProbe requires an allowed HTTPS site origin and one to eight distinct cookie names.');
    }
  }
  if (raw.uiSchema !== undefined) {
    const schemaCheck = validateUiSchema(raw.uiSchema);
    if (!schemaCheck.valid) errors.push(...schemaCheck.errors);
  }
  return errors.length ? { valid: false, errors } : { valid: true, manifest: raw as unknown as PluginManifest };
}

export function resolveSchemaText(
  schema: UiSchemaDocument | SourceConnectionGuide | undefined,
  key: string | undefined,
  fallback: string,
  locale = 'en-US',
): string {
  if (!schema?.i18n || !key) return fallback;
  for (const table of localeTables(schema.i18n, locale)) {
    if (Object.hasOwn(table, key) && table[key]) return table[key]!;
  }
  return fallback;
}

export function checkHostCapabilities(
  manifest: Pick<PluginManifest, 'requiredHostCapabilities'>,
  available: ReadonlySet<HostCapability>,
): { eligible: boolean; missing: HostCapability[] } {
  const missing = (manifest.requiredHostCapabilities ?? []).filter(cap => !available.has(cap));
  return { eligible: missing.length === 0, missing };
}

export interface KeyValueBackend {
  get(fullKey: string): Promise<string | null> | string | null;
  set(fullKey: string, value: string): Promise<void> | void;
  delete(fullKey: string): Promise<void> | void;
  keys(prefix: string): Promise<string[]> | string[];
}

export function createScopedStorage(backend: KeyValueBackend, pluginId: string, instanceSlotId: string): ScopedStorage {
  if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('Invalid pluginId for scoped storage.');
  if (!instanceSlotId || /[:\s]/.test(instanceSlotId)) throw new Error('Invalid instanceSlotId for scoped storage.');
  const prefix = `${pluginId}::${instanceSlotId}::`;
  const qualify = (key: string) => {
    if (!key || key.includes('::')) throw new Error('Invalid storage key.');
    return prefix + key;
  };
  return {
    async get(key) { return await backend.get(qualify(key)); },
    async set(key, value) { await backend.set(qualify(key), value); },
    async delete(key) { await backend.delete(qualify(key)); },
    async listKeys() {
      const fullKeys = await backend.keys(prefix);
      return fullKeys.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    },
  };
}

export function createMemoryBackend(): KeyValueBackend {
  const store = new Map<string, string>();
  return {
    get: key => store.get(key) ?? null,
    set: (key, value) => { store.set(key, value); },
    delete: key => { store.delete(key); },
    keys: prefix => [...store.keys()].filter(k => k.startsWith(prefix)),
  };
}
