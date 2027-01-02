import type { SourceCatalogEntry, SourceChapter, SourceGuideRange, SourceMediaSegment, UiSchemaOption } from './index.ts';

export type SourceCardKind = 'movie' | 'series' | 'episode' | 'season' | 'video' | 'trailer' | 'collection' | 'playlist'
  | 'artist' | 'album' | 'track' | 'audiobook' | 'book' | 'photo' | 'photo-album' | 'folder' | 'library' | 'channel' | 'program'
  | 'recording' | 'genre' | 'tag' | 'studio' | 'person' | 'author';
export type SourceCardShape = 'poster' | 'landscape' | 'square' | 'list' | 'banner';
export type SourceLibraryTab = 'movies' | 'series' | 'episodes' | 'suggestions' | 'favorites' | 'collections' | 'genres' | 'studios'
  | 'playlists' | 'persons' | 'upcoming' | 'tags' | 'albums' | 'album-artists' | 'artists' | 'songs' | 'folders' | 'books'
  | 'authors' | 'photos' | 'photo-albums' | 'videos' | 'music-videos' | 'mixed' | 'on-now' | 'guide' | 'channels' | 'recordings'
  | 'schedule' | 'series-timers' | 'audiobooks' | 'trailers';
export type SourceLibraryKind = 'movies' | 'series' | 'music' | 'books' | 'audiobooks' | 'photos' | 'home-videos' | 'music-videos'
  | 'collections' | 'playlists' | 'live-tv' | 'folders' | 'mixed';
export type SourceLibrarySort = 'title' | 'date-added' | 'release' | 'year' | 'rating' | 'recent' | 'duration' | 'random' | 'order';

export interface SourceMediaCard extends SourceCatalogEntry {
  kind: SourceCardKind;
  /** Recording cards backed by an ordinary video use details() for current state and editions. */
  hasVideoDetails?: boolean;
  /** Recording-only sources can declare a completed recording without a video catalog. */
  recordingInProgress?: boolean;
  childCount?: number;
  endYear?: number;
  versionId?: string;
  parentId?: string;
  seriesId?: string;
  seriesName?: string;
  seasonId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  channelId?: string;
  /** Original time slot when a suggestion or search result refers to one airing. */
  broadcast?: SourceGuideRange;
  thumbUrl?: string;
  backdropUrl?: string;
  logoUrl?: string;
  played?: boolean;
  favorite?: boolean;
  activityAt?: string;
  communityRating?: number;
  dateAdded?: string;
  missing?: boolean;
  spoilerHidden?: boolean;
  playable: boolean;
  canDownload?: boolean;
  canSetPlayed?: boolean;
  canHideFromResume?: boolean;
  canAddToCollection?: boolean;
  segments?: readonly SourceMediaSegment[];
  /** Chapters carried from a spoken title into its playback queue. */
  chapters?: readonly SourceChapter[];
}
export interface SourceCardPage {
  entries: readonly SourceMediaCard[];
  next: number | null;
  /** Ordered subsets of a complete suggestions page. A title may belong to several groups. */
  suggestionGroups?: readonly {
    id: string;
    label: string;
    items: readonly Pick<SourceMediaCard, 'id' | 'versionId'>[];
  }[];
  /** One-use permission to clear all recent searches on this account, including older entries outside the page. */
  historyRevision?: string;
  total?: number;
  start?: number;
  alphabet?: 'filter' | 'jump';
  /** Ordered, distinct jump or filter labels for the entire filtered selection. */
  prefixes?: readonly string[];
}

export type SourceLibraryResolution = 'sd' | 'hd' | '720p' | '1080p' | '4k';
export type SourceLibraryFeature = 'subtitles' | 'trailers' | 'extras' | 'themeAudio' | 'themeVideo' | 'stereoscopic';
export type SourceSeriesStatus = 'continuing' | 'ended' | 'unreleased';
export type SourceEpisodeFilter = 'specials' | 'missing' | 'unaired';
export interface SourceLibraryView {
  id: string;
  name: string;
  kind: SourceLibraryKind;
  tabs: readonly SourceLibraryTab[];
  defaultLandingTab: SourceLibraryTab;
  landingConfigured?: boolean;
  defaultSort: SourceLibrarySort;
  defaultViewShape: SourceCardShape;
  /** A source offering 'ungroup' can expose separate items or follow the
   * server setting, but cannot force a collection card for this account. */
  collectionGrouping: 'server' | 'optional' | 'ungroup' | 'none';
  /** Mixed pages have per-library shelves and account shelves shared across libraries of this kind. */
  suggestionScope?: 'account' | 'library' | 'mixed';
  posterUrl?: string;
  thumbUrl?: string;
  excludeFromHome: boolean;
  canSetLanding?: boolean;
  canListFilters?: boolean;
  canFilterHdr?: boolean;
  canFilterLyrics?: boolean;
  /** Per-tab metadata predicates available for this account, with localized field names. */
  metadataFilters?: Partial<Record<SourceLibraryTab, {
    fields: readonly { value: string; label: string }[];
    lock?: boolean;
  }>>;
  /** Tabs that can identify distinct copies within their own visible library. */
  duplicateTabs?: readonly SourceLibraryTab[];
  seriesStatuses?: readonly SourceSeriesStatus[];
  multipleSeriesStatuses?: boolean;
  episodeFilters?: readonly SourceEpisodeFilter[];
  resolutions?: readonly SourceLibraryResolution[];
  videoFeatures?: readonly SourceLibraryFeature[];
  canHide?: boolean;
  canRefresh?: boolean;
  canScan?: boolean;
  hidden?: boolean;
}
export interface SourceLibraryViewConfig {
  views: readonly SourceLibraryView[];
  spoilerPolicy: 'none' | 'hide-unplayed-media-and-overview';
  inlineSpecials: boolean;
  autoJumpSingleFolder: boolean;
  seriesDisplay: 'episodes' | 'single-season' | 'seasons';
  hideMissingEpisodes: boolean;
}

export type SourceHomeKind = 'libraries' | 'resume-video' | 'resume-audio' | 'resume-book' | 'latest' | 'next-up'
  | 'on-now' | 'active-recordings' | 'collections' | 'playlists' | 'collection' | 'playlist' | 'items'
  | 'movie-releases' | 'episode-releases' | 'downloads' | 'information';
export type SourceHomeView = 'spotlight' | 'tiles' | 'buttons' | 'landscape-cards' | 'poster-cards' | 'square-cards'
  | 'list' | 'text' | 'content' | 'notice';
export interface SourceHomeSection {
  id: string;
  originId: string;
  kind: SourceHomeKind;
  title?: string;
  text?: string;
  viewType: SourceHomeView;
  imagePreference: 'auto' | 'thumb' | 'primary';
  direction: 'auto' | 'horizontal' | 'vertical';
  libraryId?: string;
  libraryName?: string;
  /** Latest items that can instead be queried by movie release or individual episode air date. */
  releaseCategory?: 'movies' | 'series';
  temporary?: boolean;
}
export interface SourceHomeLayout {
  sections: readonly SourceHomeSection[];
  format: 'fixed' | 'dynamic';
  allDisabled: boolean;
}
export type SourceHomeChoice = SourceHomeKind | 'library-buttons' | 'none' | 'default';
export type SourceHomeFacet = 'genres' | 'tags' | 'studios';
export type SourceHomeLookup = SourceHomeFacet | 'collection' | 'playlist';
export interface SourceHomeCriteria {
  types?: readonly SourceLibraryTab[];
  libraries?: readonly SourceLibraryKind[];
  sort?: SourceLibrarySort;
  descending?: boolean;
  played?: boolean;
  favorite?: boolean;
  resumable?: boolean;
  genres?: readonly string[];
  tags?: readonly string[];
  studios?: readonly string[];
}
export interface SourceHomeCriteriaOptions {
  types: readonly SourceLibraryTab[];
  libraries: readonly SourceLibraryKind[];
  sorts: readonly SourceLibrarySort[];
  flags: readonly ('played' | 'favorite' | 'resumable')[];
}
export interface SourceHomeCandidateRequest {
  group: SourceHomeLookup;
  offset: number;
  search?: string;
  types?: readonly SourceLibraryTab[];
  /** Resolve up to 32 saved choices in this editor. Sources without a lookup by ID can return normal pages. */
  saved?: readonly string[];
}
export interface SourceHomeCandidatePage {
  entries: readonly { value: string; label: string }[];
  next: number | null;
}
export interface SourceHomeBlock {
  id: string;
  title?: string;
  value: SourceHomeChoice | 'unknown';
  defaultValue?: SourceHomeChoice;
  /** The source treats an explicit choice matching this position's default as a reset. */
  implicitDefault?: boolean;
  viewType?: SourceHomeView;
  imagePreference?: SourceHomeSection['imagePreference'];
  direction?: SourceHomeSection['direction'];
  display?: 'always' | 'television' | 'standard';
  excludedLibraries?: readonly string[];
  parentId?: string;
  parentTitle?: string;
  includeNextUp?: boolean;
  criteria?: SourceHomeCriteria;
}
export interface SourcePresentationAccess {
  /** Grouping, ordering, visibility and home exclusions. Landing tabs are independent. */
  libraryOrganizationReadOnly?: boolean;
  /** Display the current values without offering unavailable account writes. */
  readOnlySettings?: readonly (keyof SourceDisplaySettings)[];
}
export interface SourceHomeEditor extends SourcePresentationAccess {
  revision: string;
  blocks: readonly SourceHomeBlock[];
  choices: readonly SourceHomeChoice[];
  /** Available filters on a custom items section. IDs belong to this editor revision. */
  criteria?: SourceHomeCriteriaOptions;
  lookups?: readonly SourceHomeLookup[];
  /** Omit for sources supporting a library parent on every non-list section. */
  libraryParents?: readonly SourceHomeChoice[];
  views: readonly SourceLibraryView[];
  /** Original libraries remain selectable even when several share a single visible view. */
  groupingOptions?: readonly { id: string; name: string; grouped: boolean }[];
  /** Available playback preferences by field. An empty selection means any language. */
  trackLanguages?: Partial<Record<'audioLanguage' | 'subtitleLanguage', readonly UiSchemaOption[]>>;
  /** Omit to use the standard single-service subtitle modes. */
  subtitleModes?: readonly NonNullable<SourceDisplaySettings['subtitleMode']>[];
  readOnly: boolean;
  resetsWhenEmpty: boolean;
}
export type SourceHomeEdit = { action: 'replace'; values: readonly SourceHomeBlock['value'][] }
  | { action: 'move'; id: string; index: number } | { action: 'delete'; id: string }
  | { action: 'save'; block: SourceHomeBlock };

export type SegmentAction = 'never' | 'ask' | 'automatic';
export type SegmentSettings = Partial<Record<`${SourceMediaSegment['kind']}Skip`, SegmentAction>>;
export interface SourcePlaybackSettings extends SegmentSettings {
  skipBackSeconds: number;
  skipForwardSeconds: number;
  showSubtitlesOnSkipBack?: boolean;
}
export interface SourceDisplaySettings extends SourcePlaybackSettings {
  autoplayNext: boolean;
  hidePlayedInLatest: boolean;
  useEpisodeImages?: boolean;
  showMissingEpisodes?: boolean;
  showSpecialsWithinSeasons?: boolean;
  /** Device preferences scoped to the current source account. The age limit applies only to the home shelf. */
  enableRewatching?: boolean;
  maxDaysForNextUp?: number;
  hideSpoilers?: boolean;
  logoAsTitle?: boolean;
  segmentStorage?: 'account' | 'device';
  resumeRewindSeconds?: number;
  enableFocusPreviews?: boolean;
  showGuideChannelNumber?: boolean;
  guideChannelStyle?: 'image' | 'name' | 'both';
  guideOrder?: 'default' | 'number' | 'recent' | 'name' | 'favorites' | 'favorite-number' | 'favorite-name';
  audioLanguage?: string;
  subtitleLanguage?: string;
  /** Each present list enables ordered alternatives after the corresponding
   * primary language. An empty primary and empty list mean any language. */
  audioLanguageFallbacks?: readonly string[];
  subtitleLanguageFallbacks?: readonly string[];
  subtitleMode?: 'Default' | 'Always' | 'OnlyForced' | 'None' | 'Smart' | 'HearingImpaired';
  playDefaultAudio?: boolean;
  rememberAudio?: boolean;
  rememberSubtitles?: boolean;
  seriesDisplay?: SourceLibraryViewConfig['seriesDisplay'];
}
export type SourceSearchGroup = 'movies' | 'series' | 'seasons' | 'episodes' | 'collections' | 'persons' | 'studios' | 'artists' | 'albums'
  | 'songs' | 'books' | 'photos' | 'videos' | 'channels' | 'programs';
export interface SourceSearchRequest {
  group?: SourceSearchGroup;
  excludeGroups?: readonly SourceSearchGroup[];
  text: string;
  offset: number;
  limit: number;
}
export interface SourcePresentation extends SourcePresentationAccess {
  playlists?: boolean;
  collectionEditing?: { onlineMetadata: boolean };
  search?: { groups: readonly SourceSearchGroup[]; empty: 'recent' | 'suggestions' | 'none'; shortTermHint: boolean };
  revision: string;
  home: SourceHomeLayout;
  library: SourceLibraryViewConfig;
  settings: SourceDisplaySettings;
  administrator: boolean;
}
export interface SourcePresentationRequest {
  television: boolean;
  /** Size of the candidate page when merging video libraries across servers. */
  videoShelfLimit?: number;
  overflow?: boolean;
  locale?: string;
}
/** Values are local to the account, view and tab that returned the choices. */
export type SourceLibraryFacet = 'years' | 'genres' | 'tags' | 'studios' | 'ratings' | 'audioLanguages' | 'subtitleLanguages' | 'discFormats'
  | 'containers' | 'audioCodecs' | 'audioLayouts' | 'videoCodecs' | 'videoRanges' | 'subtitleCodecs';
export type SourceLibraryFacets = Partial<Record<SourceLibraryFacet, readonly { value: string; label: string }[]>>;
export interface SourceLibraryScope {
  viewId: string;
  tab: SourceLibraryTab;
  parentId?: string;
}
export interface SourceLibraryRequest extends SourceLibraryScope {
  offset: number;
  limit: number;
  /** Request just this part of a mixed suggestions page. Omission requests the whole page. */
  suggestionScope?: 'account' | 'library';
  sort?: SourceLibrarySort;
  descending?: boolean;
  filters?: {
    played?: boolean; favorite?: boolean; resumable?: boolean; groupCollections?: boolean;
    genreId?: string; studioId?: string; tagId?: string; personId?: string; artistId?: string;
    resolution?: SourceLibraryResolution;
    lyrics?: boolean;
    duplicates?: boolean;
    /** Every listed field must match. A field cannot be both present and missing. */
    hasMetadata?: readonly string[];
    missingMetadata?: readonly string[];
    metadataLocked?: boolean;
    /** A series must match any of the selected states. */
    seriesStatuses?: readonly SourceSeriesStatus[];
    /** Request the episodes tab. Specials constrain the selected air and availability states. */
    episodeFilters?: readonly SourceEpisodeFilter[];
    /** Each selected feature must be present. */
    videoFeatures?: readonly SourceLibraryFeature[];
    hdr?: boolean;
  } & Partial<Record<SourceLibraryFacet, readonly string[]>>;
  search?: string;
  letter?: string;
  /** Request a source-specific index when the selection exceeds this many entries. */
  prefixThreshold?: number;
}
export interface SourcePresentationPatch {
  settings?: Partial<SourceDisplaySettings>;
  orderedViews?: readonly string[];
  hiddenViews?: readonly string[];
  excludedViews?: readonly string[];
  groupedViews?: readonly string[];
  landing?: Readonly<Record<string, SourceLibraryTab>>;
}

export type SourceRefreshMode = 'scan' | 'missing' | 'all';
export interface SourceItemRefreshRequest {
  mode: SourceRefreshMode;
  replaceAllImages?: boolean;
}

/** Only data crosses the source boundary. Page plans and authorization remain in the session that issued the revision. */
export interface SourcePresentationContract extends SourcePlaylistContract, SourceCollectionContract {
  presentation(request: SourcePresentationRequest, signal?: AbortSignal): Promise<SourcePresentation>;
  fetchPage(revision: string, sectionId: string, offset: number, order?: SourceLibrarySort, descending?: boolean, signal?: AbortSignal): Promise<SourceCardPage>;
  libraryPage(revision: string, query: SourceLibraryRequest, signal?: AbortSignal): Promise<SourceCardPage>;
  libraryFilters?(revision: string, scope: SourceLibraryScope, signal?: AbortSignal): Promise<SourceLibraryFacets>;
  /** The caller can retire one query without closing the slot or cancelling another search. */
  searchCatalog(revision: string, query: SourceSearchRequest, signal?: AbortSignal): Promise<SourceCardPage>;
  recordSearch(revision: string, ids: readonly string[]): Promise<void>;
  clearSearchHistory?(revision: string, historyRevision: string, signal?: AbortSignal): Promise<void>;
  homeEditor(revision: string): Promise<SourceHomeEditor>;
  homeCandidates?(revision: string, request: SourceHomeCandidateRequest): Promise<SourceHomeCandidatePage>;
  /** Check cancellation after each asynchronous review and before every write, including local preferences. */
  editHome(revision: string, change: SourceHomeEdit, signal?: AbortSignal): Promise<SourcePresentation>;
  updatePresentation(revision: string, patch: SourcePresentationPatch, signal?: AbortSignal): Promise<SourcePresentation>;
  refreshItem?(revision: string, itemId: string, options: SourceItemRefreshRequest, signal?: AbortSignal): Promise<void>;
  setPlayed(itemId: string, played: boolean): Promise<void>;
  hideFromResume(itemId: string, hide: boolean): Promise<void>;
}

/** Playlist occurrences retain their entry IDs. A collection addresses the item itself. */
export interface SourceListMember {
  card: SourceMediaCard;
  index: number;
  entryId?: string;
  canMove: boolean;
  canRemove: boolean;
  removal: 'single' | 'all-copies' | 'possibly-all';
  firstCopyOnly: boolean;
}
export interface SourceMediaList {
  id: string;
  title: string;
  kind: 'playlist' | 'collection';
  /** The source accepts this playlist ID as an instant mix seed. Independent of edit access. */
  canMix?: boolean;
  /** Opaque membership revision, when the source provides one. */
  membershipRevision?: string;
  /** Opening the settings editor still requires a fresh permission check. */
  canEditSettings?: boolean;
  /** Independent of adding, moving and removing members. Never inferred from editable. */
  canDelete?: boolean;
  overview?: string;
  image?: string;
  editable: boolean;
  entries: readonly SourceListMember[];
  next: number | null;
  total?: number;
}
export type SourceListTarget = Pick<SourceMediaList, 'id' | 'kind' | 'title' | 'membershipRevision'>;
export interface SourceListDeletion extends SourceListTarget {
  /** Single-use handle private to the issuing account and presentation. */
  review: string;
  /** Plain display paths reported by the provider for the list itself. */
  paths?: readonly string[];
}
export interface SourcePlaylistRecipient {
  id: string;
  /** A missing name means the existing grant can only be kept or revoked. */
  name?: string;
  access: 'none' | 'read' | 'edit';
}
export interface SourcePlaylistSettings {
  id: string;
  title: string;
  /** Opaque precondition for this account and list. Never persisted. */
  revision?: string;
  /** Absent fields are unavailable to this editor. Public access is independent of explicit grants. */
  public?: boolean;
  recipients?: readonly SourcePlaylistRecipient[];
}
export interface SourcePlaylistSettingsChange {
  expected: SourcePlaylistSettings;
  name?: string;
  public?: boolean;
  /** Deltas only. Unmentioned grants must be preserved. */
  permissions?: readonly Pick<SourcePlaylistRecipient, 'id' | 'access'>[];
}
export interface SourcePlaylistAddition {
  id: string;
  title: string;
  itemIds: readonly string[];
}
export interface SourcePlaylistAdditionReview {
  review: string;
  itemCount: number;
  containsDuplicates: boolean;
}
export type SourcePlaylistEdit =
  | { type: 'create'; name: string; itemIds: readonly string[] }
  | { type: 'add'; id: string; itemIds: readonly string[]; decision?: { review: string; duplicates: 'skip' | 'keep' } }
  | { type: 'move'; id: string; index: number; entryId: string; itemId: string; to: number }
  | { type: 'remove'; id: string; index: number; entryId: string; itemId: string; confirmAllCopies: boolean };
export interface SourcePlaylistContract {
  playlistDirectory(revision: string, offset: number, signal?: AbortSignal): Promise<SourceCardPage>;
  playlistSettings?(revision: string, id: string, signal?: AbortSignal): Promise<SourcePlaylistSettings>;
  /** Revalidate authority and baseline before saving, then read the result from the source. */
  savePlaylistSettings?(revision: string, change: SourcePlaylistSettingsChange, signal?: AbortSignal): Promise<SourcePlaylistSettings>;
  /** Playback reads can omit edit probes. They retain the same visible order and entry IDs. */
  mediaList(revision: string, id: string, offset: number, options?: { playback: true }, signal?: AbortSignal): Promise<SourceMediaList>;
  /** Recheck the target before showing a destructive confirmation. Never include a member's media in this action. */
  reviewListDeletion?(revision: string, target: SourceListTarget, signal?: AbortSignal): Promise<SourceListDeletion>;
  /** Reauthorize and consume a matching review before committing, then verify removal. */
  deleteMediaList?(revision: string, confirmed: SourceListDeletion, signal?: AbortSignal): Promise<void>;
  /** Resolve expandable items before prompting. A decision is bound to this exact account and selection. */
  reviewPlaylistAddition?(revision: string, target: SourcePlaylistAddition, signal?: AbortSignal): Promise<SourcePlaylistAdditionReview | undefined>;
  editPlaylist(revision: string, change: SourcePlaylistEdit, signal?: AbortSignal): Promise<{ id: string; addedCount?: number }>;
}

/** Collections can be visible to other profiles. Membership has no user-defined order. */
export type SourceCollectionEdit =
  | { type: 'create'; name: string; itemIds: readonly string[]; allowOnlineMetadata?: boolean }
  | { type: 'add'; id: string; itemIds: readonly string[] }
  | { type: 'remove'; id: string; itemId: string; index: number };
export interface SourceCollectionContract {
  collectionDirectory(revision: string, offset: number, signal?: AbortSignal): Promise<SourceCardPage>;
  editCollection(revision: string, change: SourceCollectionEdit, signal?: AbortSignal): Promise<{ id: string }>;
}
