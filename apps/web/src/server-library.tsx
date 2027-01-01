import { accountChoices, sourceLabels, sourceRemovalReview, type SourceRemoval } from '@mediamanager/app-state/accounts';
import { ConnectionModal, ConnectionSteps, hostedSource, ServerLogin } from './server-login';
import { ConnectionGuide } from './connection-guide';
import { leaveConnectionStep, useConnectionForm } from '@mediamanager/app-state/connection-form';
import { pluginLabel } from '@mediamanager/i18n';
import { BackScope, useBackAction } from '@mediamanager/app-state/back-stack';
import { useAdminTarget } from '@mediamanager/app-state/admin';
import { syncItemAction, useRoomSession, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { nextPlaylistVideo, playlistVideoDetail, useListNavigation } from '@mediamanager/app-state/playlists';
import { LibraryPlaylists } from './library-playlists';
import { appendEntries, useLibraryHome, type CatalogCard, type ConnectionOverview, type VideoPlaylist } from '@mediamanager/app-state/home';
import { catalogWork, refreshVisiblePages } from '@mediamanager/app-state/catalog';
import { accessibleMediaSlots, isDirectoryOnly, isPersonalMediaSlot } from '@mediamanager/host-core';
import { useMediaDirectory } from '@mediamanager/app-state/files';
import { useProfileLock, type ProfileRenewal } from '@mediamanager/app-state/profile-lock';
import { Icon } from './transport';
import { CatalogTabs, moveAlongRow } from './catalog-rail';
import { HoverTitle } from './hover-title';
import { CardButton, useCatalogPending, type CatalogActions } from './catalog-card';
import { IconButton, LibraryHeading } from './library-heading';
import { RetainedPage } from './retained-page';
import { Confirmation, Modal } from './modal';
import { SourceOrder } from './source-order';
import { SourceSummary } from './source-summary';
import { DevicePlayback } from './device-playback';
import { preparePlaybackAudio } from './browser-levels';
import { LibraryReceiver } from './library-receiver';
import { formatEpisodeTag, mediaHeading, opensGuide, refreshEditedVideo, resumeAt, videoActions, videoSelection } from '@mediamanager/app-state/video';
import { LibraryHomeScreen } from './library-home';
import { DiscoveryCard, DiscoveryDetails, DiscoveryHome, DiscoveryOrder } from './library-discovery';
import { BrowseGrid, CatalogScreen } from './library-catalog';
import { useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { ForegroundPlayback, usePlaybackPriority } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime, preferredTracks, type MessageKey } from '@mediamanager/i18n';
import { useLocalePreferences, usePreference } from '@mediamanager/app-state/preferences';
import { useAppliedLocales, useMessages } from '@mediamanager/i18n/react';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  type ConnectSlotRequest, openLibrarySource,
  type ConnectionSlot, type LibraryBook, type LibraryEpisode, type LibraryMovie, type LibraryNextUpPage, type LibraryPage,
  type LibrarySeries, type LibrarySeriesPage, type MergedBrowseResult, type MergedCatalogEntry,
  type RegisteredSourcePluginInfo, type WatchSyncDestination,
} from './library-source';
import { LibraryWatchHistory } from './library-watch-history';
import { LibraryDownloads } from './library-downloads';
import { downloadableEdition, type DownloadRequest } from '@mediamanager/app-state/offline-editions';
import { DownloadAction } from './download-action';
import type { DownloadTarget } from './download-entries';
import { OfflinePlayback, openOfflineFile } from './offline-playback';
import type { OpenedDownload } from './offline-media';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { canPlayVideo, currentVideoSources, detailSeasons, flatSeries, editionFor, episodeSeasons, watchHistoryTarget, playbackSourceChoices, playbackEpisodes, resolveEpisodeSource, seasonLabel, seasonPlayedAction, followingEpisode as nextPlayable, type EpisodeContext, type Preselection } from '@mediamanager/app-state/video';
import { PlayerEpisodes } from './player-episodes';
import { useEpisodePage } from './episode-page';
import type { SourceMediaCard } from '@mediamanager/plugin-sdk';
import { DetailSheet, EditionPlayer, Episode, EpisodeSplitNextNav, MissingEpisodes, NextEpisodeButton, SeasonHeading, Seasons, MovieBackNav, SeriesSeasonSplitNav, Related, Summary, TechnicalInfo, TrackPicker, useCompactEpisodeNav, VideoPreferences, WorksDialog, type WorkVisit } from './video-detail';
import { ClientSettingsModal } from './client-settings';
import { ChoiceMenu } from './selection-controls';
import { BrowseSearch, selectLibraryQuery } from './library-search';
import { EmptyState, RetryNotice } from './empty-state';
import { CatalogSettings, InstalledPlugins } from './installed-plugins';
import { createPortal } from 'react-dom';
import { AppSettingsButton, BrandScopeCapsule, ScopeMenu, StartHubView, useShellActions, type DiscoveryLink, type ScopeCapsuleProps } from './shell-bar';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
type PageAction = 'more' | 'retry';
type LibrarySection = 'home' | 'movies' | 'resume' | 'shows' | 'nextUp' | 'books';
const BookReader = lazy(() => import('./book-reader'));
const LibraryLiveTv = lazy(() => import('./library-live-tv'));
const LibraryPhotos = lazy(() => import('./library-photos').then(module => ({ default: module.LibraryPhotos })));
const LibraryFiles = lazy(() => import('./library-files').then(module => ({ default: module.LibraryFiles })));
const LibraryAdmin = lazy(() => import('./library-admin'));
const LibraryMusic = lazy(() => import('./library-music'));
const LibrarySyncPlay = lazy(() => import('./library-sync-play'));

const rowId = (entry: { id: string }) => entry.id;

type Loaded<T> = T & { pageCount?: number };
function browseResult<T extends { entries: readonly { id: string }[]; slotId?: string }>(current: Loaded<T> | undefined, result: T, offset: number) {
  if (!offset || !current || current.slotId !== result.slotId) return { ...result, pageCount: 1 };
  return { ...result, entries: appendEntries(current.entries, result.entries, rowId), pageCount: (current.pageCount ?? 1) + 1 };
}

async function readSeries(worker: Source, id: string, slot?: string, requested?: { id?: string; number?: number }, entry?: MergedCatalogEntry,
  signal?: AbortSignal) {
  const show = await worker.call('seriesSeasons', id, slot, videoSelection(entry, slot, id), signal);
  const flat = flatSeries(show);
  const all = flat ? await worker.call('seasonEpisodes', id, undefined, slot, signal) : undefined;
  const seasons = detailSeasons(show, all);
  const season = requested && (seasons.find(row => row.id === requested.id) ??
    seasons.find(row => requested.number !== undefined && row.number === requested.number) ??
    (!requested.id && requested.number === undefined && seasons.length === 1 ? seasons[0] : undefined))?.id;
  const list = all ?? (season ? await worker.call('seasonEpisodes', id, season, slot, signal) : undefined);
  return { show, season, list };
}

function detailSteps({ movie, series, seasonId }: { movie?: LibraryMovie; series?: LibrarySeries; seasonId?: string }) {
  if (movie?.type === 'episode' && (series || movie.seriesId)) return 3;
  return 1 + Number(!!seasonId) + Number(!!series && !!movie);
}

interface ServerLibraryProps {
  localItems?: readonly import('./search-sources').LocalSearchItem[];
  foreground?: boolean;
  retainForReader?: boolean;
  connectOnEntry?: boolean;
  openStartHub?: number;
  files?(): void;
  openSource?: () => Source;
  playback?: LibraryPlaybackBackend;
}

export function ServerLibrary(props: ServerLibraryProps = {}) {
  const [generation, reset] = useState(0);
  const suspend = useMemo(() => () => reset(value => value + 1), []);
  return <LibrarySession key={generation} {...props} suspend={suspend} />;
}

function LibrarySession({ openSource = openLibrarySource, playback, files, localItems, connectOnEntry,
  openStartHub, foreground = true, retainForReader, suspend }: ServerLibraryProps & { suspend(): void }) {
  const t = useMessages();
  const source = useRef<Source | null>(null);
  const localePrefs = useLocalePreferences(source.current);
  const theme = usePreference(source.current, 'settings_theme', 'dark');
  useLayoutEffect(() => {
    if (!theme.loaded || theme.failed) return;
    document.documentElement.dataset.theme = theme.value;
    // Let the start screen use the saved palette before the library worker is ready.
    try { localStorage.setItem('mediamanager.theme', theme.value); } catch { /* Storage may be disabled. */ }
  }, [theme.value, theme.loaded, theme.failed]);
  const discoveryOrder = usePreference(source.current, 'discovery_order', 'popular');
  const seriesOrder = usePreference(source.current, 'discovery_series_order', 'popular');
  const locales = useAppliedLocales(localePrefs.values);
  const locale = locales.uiLocale;
  const release = useRef<((continueEpisode?: boolean) => Promise<boolean>) | null>(null);
  const deviceSignIn = useDeviceSignIn();
  const assistance = useConnectionForm();

  const [installedSources, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const plugins = useMemo(() => installedSources.map(plugin => ({ ...plugin, name: pluginLabel(plugin) })),
    [installedSources, locales.resolvedLanguage]);
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState(false);
  const [guide, setGuide] = useState<{ id: string; topic?: string }>();
  const guideTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (guide || !guideTrigger.current) return;
    const button = guideTrigger.current;
    guideTrigger.current = null;
    if (button.isConnected && button.getClientRects().length) button.focus();
  }, [guide]);
  const [removal, setRemoval] = useState<SourceRemoval | 'all'>();
  const [catalogOptions, setCatalogOptions] = useState<{ plugin: RegisteredSourcePluginInfo; slot?: ConnectionSlot }>();
  const [catalogRevision, setCatalogRevision] = useState(0);

  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [ordering, setOrdering] = useState(false);
  const [watchDestinations, setWatchDestinations] = useState<readonly WatchSyncDestination[]>([]);
  const [activeSlotId, setActiveSlotId] = useState<string | undefined>();
  const [mergedMode, setMergedMode] = useState(false);
  const [preferredSlotId, setPreferredSlotId] = useState<string>();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [visibilityRevision, invalidateVisibility] = useState(0);
  const [locks, setLocks] = useState<Pick<ConnectionOverview, 'locked' | 'protectedSlots' | 'accessFailures'>>({});
  // Another tab can connect or disconnect while this form still owns an unfinished draft.
  const [connection, setConnection] = useState<{ adding: boolean; renewing?: ProfileRenewal; hosted?: string }>();
  const hosted = useRef<string>(undefined);
  useLayoutEffect(() => { hosted.current = hostedSource(); }, []);
  const connecting = !!connection;
  useEffect(() => {
    if (!foreground || !connecting) assistance.cancel();
  }, [foreground, connecting, assistance.cancel]);
  const renewing = connection?.renewing;
  const [notice, setNotice] = useState('');
  const pluginTrigger = useRef<HTMLButtonElement>(null);
  const connectionBack = useRef<HTMLButtonElement>(null);
  const pluginPage = useRef(false);
  const [revision, setRevision] = useState(0);
  const [autoplay, setAutoplay] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [startHubOpen, setStartHubOpen] = useState(false);
  const lastStartHubSignal = useRef(openStartHub ?? 0);
  useEffect(() => {
    if (!openStartHub || openStartHub === lastStartHubSignal.current) return;
    lastStartHubSignal.current = openStartHub;
    leaveSubpage();
    setBook(undefined);
    setAdminSlotId(undefined);
    setSection('home');
    setStartHubOpen(true);
  }, [openStartHub]);
  const [standaloneSearch, setStandaloneSearch] = useState(false);
  const shell = useShellActions();
  const { adminSlot, setAdminSlotId, adminEntry, adminKey, editMetadata, openAccount } = useAdminTarget(slots, unavailable, locks.locked);
  const [section, setSection] = useState<LibrarySection>('home');
  const [draft, setDraft] = useState(''), [search, setSearch] = useState('');
  const [seriesDraft, setSeriesDraft] = useState(''), [seriesSearch, setSeriesSearch] = useState('');
  const [bookDraft, setBookDraft] = useState(''), [bookSearch, setBookSearch] = useState('');
  const [bookPage, setBookPage] = useState<Loaded<LibraryPage & { slotId: string }>>();
  const [book, setBook] = useState<LibraryBook>();
  const [photosOpen, setPhotosOpen] = useState(false);
  const [canStoreDownloads, setCanStoreDownloads] = useState(false);
  const [downloadSlotId, setDownloadSlotId] = useState<string>();
  const [downloadTarget, setDownloadTarget] = useState<DownloadTarget>();
  const [localResult, setLocalResult] = useState<{ item: OpenedDownload; file?: File }>();
  const [downloadStart, setDownloadStart] = useState<{ item: DownloadRequest; failed?: 'parts' | 'forbidden' | 'request' | 'download-changed' }>();
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicTarget, setMusicTarget] = useState<CatalogCard>();
  const [liveTarget, setLiveTarget] = useState<CatalogCard>();
  const [musicOpen, setMusicOpen] = useState(false);
  const musicPriority = usePlaybackPriority();
  const [page, setPage] = useState<Loaded<LibraryPage>>();
  const [seriesPage, setSeriesPage] = useState<Loaded<LibrarySeriesPage>>();
  const [nextUpPage, setNextUpPage] = useState<Loaded<LibraryNextUpPage>>();
  const [mergedPage, setMergedPage] = useState<MergedBrowseResult>();
  const [activeMergedEntry, setActiveMergedEntry] = useState<MergedCatalogEntry>();
  const [metadataOnlyItem, setMetadataOnlyItem] = useState<MergedCatalogEntry>();
  const [series, setSeries] = useState<LibrarySeries>();
  const [seasonId, setSeasonId] = useState<string>();
  const [hidePlayed, setHidePlayed] = useState(false);
  useLayoutEffect(() => { setHidePlayed(false); }, [series?.slotId, series?.id, seasonId]);
  const [episodes, setEpisodes] = useState<readonly LibraryEpisode[]>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [playlistPlayback, setPlaylistPlayback] = useState<{ movie: LibraryMovie; order: VideoPlaylist }>();
  const [credits, setCredits] = useState<{ slotId: string; id: string; visit: WorkVisit }>();
  const [playing, setPlaying] = useState(false);
  const [receiverId, setReceiverId] = useState<string>();
  const [preselection, chooseTrack] = useState<{ key: string; selected: Preselection }>();
  const [trail, setTrail] = useState<{ movie?: LibraryMovie; series?: LibrarySeries; seasonId?: string;
    episodes?: readonly LibraryEpisode[]; merged?: MergedCatalogEntry; episodeLink?: boolean }[]>([]);
  const [busy, setBusy] = useState(true), [error, setError] = useState<LibraryMessage>();
  const [detailRetry, setDetailRetry] = useState<() => void>();
  const [browseRetry, setBrowseRetry] = useState<() => void>();
  const [paging, setPaging] = useState<{ action: PageAction; issue?: LibraryMessage }>();
  useLayoutEffect(() => {
    if (connecting && pluginsPanelOpen) connectionBack.current?.focus({ preventScroll: true });
    else if (pluginPage.current && !busy) pluginTrigger.current?.focus({ preventScroll: true });
    pluginPage.current = connecting && (pluginsPanelOpen || pluginPage.current && busy);
  }, [connecting, pluginsPanelOpen, busy]);
  const [restoredSource, setRestoredSource] = useState<Source>();
  const restored = !!restoredSource && restoredSource === source.current;
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [invalidated, setInvalidated] = useState<ReadonlyMap<string, { cardsOnly: boolean }>>(() => new Map());
  const noticeRevision = useRef(0);
  const [adminRevisions, setAdminRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [recordingRevisions, setRecordingRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());

  const title = useRef<HTMLHeadingElement>(null), seriesTitle = useRef<HTMLHeadingElement>(null);
  // DetailSheet restores its own nested selections. Keep the original library card until the sheet closes.
  const libraryOpener = useRef<HTMLButtonElement | null>(null);
  const catalog = useCatalogPending(busy && !paging);
  function rememberCard(button: HTMLButtonElement | null) {
    libraryOpener.current = button;
    catalog.opening(button);
  }
  const listing = useRef<AbortController>(undefined);
  const cancelListing = () => listing.current?.abort();
  const detailRead = useRef<{ controller: AbortController; stopping: boolean; trigger: Element | null }>(undefined);
  const interruptedTrigger = useRef<HTMLElement>(undefined);
  function cancelDetailRead() {
    const request = detailRead.current;
    detailRead.current = undefined;
    request?.controller.abort();
  }
  function interruptDetailRead() {
    const request = detailRead.current;
    if (!request || request.stopping) return;
    if (request.trigger instanceof HTMLElement) interruptedTrigger.current = request.trigger;
    cancelDetailRead();
  }
  useLayoutEffect(() => {
    if (busy) return;
    const trigger = interruptedTrigger.current;
    interruptedTrigger.current = undefined;
    if (foreground && trigger?.isConnected) trigger.focus({ preventScroll: true });
  }, [busy, foreground]);
  useLayoutEffect(() => () => {
    listing.current?.abort();
    cancelDetailRead();
  }, [foreground]);
  const listHeading = useRef<HTMLHeadingElement>(null);

  const enabledPlugins = plugins.filter(plugin => plugin.enabled && !plugin.directDiscovery);
  const guidePlugin = guide && enabledPlugins.find(plugin => plugin.id === guide.id);
  function leaveGuide() { setGuide(guide?.topic ? { id: guide.id } : undefined); }
  const connected = slots.length > 0;
  // Keep the hub and its controls mounted under a local book, including before sign-in.
  const keepLibrary = foreground || retainForReader || connected || standaloneSearch || !!shell.workspaceMenu;
  const canSearchHere = !connected && !connecting && !busy &&
    (!!localItems?.length || !!shell.workspaces?.some(item => item.enabled && item.manifest.mediaLinks?.length));
  useEffect(() => {
    if (connected || connecting) setStandaloneSearch(false);
    if (!foreground || !canSearchHere) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || document.querySelector('dialog[open]') ||
          (event.target as Element)?.closest?.('input,textarea,[contenteditable=true]')) return;
      if (event.key === '/' && !event.ctrlKey && !event.metaKey || (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (standaloneSearch) selectLibraryQuery(document.querySelector<HTMLInputElement>('.catalog-search input'));
        else setStandaloneSearch(true);
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [foreground, connected, connecting, canSearchHere, standaloneSearch]);
  useLayoutEffect(() => {
    if (foreground && restored && hosted.current) {
      if (!connected) setConnection({ adding: false, hosted: hosted.current });
      hosted.current = undefined;
    } else if (foreground && restored && connectOnEntry && !connected) setConnection({ adding: false });
    if (!foreground) {
      setAutoplay(false);
      setMusicOpen(false);
    }
  }, [foreground, connectOnEntry, restored]);
  const activeSlot = slots.find(slot => slot.slotId === activeSlotId) ?? slots.find(slot => slot.playable) ?? slots[0];
  const origin = source.current;
  const syncApi = useMemo<SyncLibraryView | undefined>(() => origin ? ({
    open: origin.openGroup,
    details: (id, slotId) => origin.call('details', id, undefined, slotId),
    search: (term, offset, slotId, seriesId) => origin.call('searchSyncItems', slotId, term, offset, seriesId),
  }) : undefined, [origin]);
  const access = { slots, unavailable, locked: locks.locked };
  const accessible = accessibleMediaSlots(access);
  const historyTarget = movie && watchHistoryTarget(movie, accessible, watchDestinations);
  const creditSlot = credits && accessible.find(slot => slot.slotId === credits.slotId);
  const sync = useRoomSession(syncApi, accessible.filter(slot => slot.capabilities.includes('syncPlay')));
  const { slot: groupSlot, available: groupSlots, state: syncState } = sync;
  const groupSlotId = sync.visible ? groupSlot?.slotId : undefined;
  const group = syncState?.group, groupPlaying = !!syncState?.playback;
  const receiverSlot = accessible.find(slot => slot.slotId === receiverId && slot.capabilities.includes('devicePlayback'));
  useLayoutEffect(() => {
    if (!foreground || !receiverSlot || group) setReceiverId(undefined);
  }, [foreground, receiverSlot, group]);
  const groupLabel = group ? t('library:groupStatus', { name: group.name, count: group.participants.length })
    : sync.canRejoin ? t('library:groupRejoin') : syncState?.rejoinId ? t('library:groupDisconnected') : undefined;
  const roomStatus = !sync.visible && groupLabel && <button className="room-status" aria-label={groupLabel} disabled={syncState?.pending}
    onClick={sync.resume}><Icon name="people" /><bdi>{groupLabel}</bdi></button>;
  const accountLabel = activeSlot?.username || activeSlot?.serverName || null;
  const mediaSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const fileSlots = accessible.filter(slot => slot.capabilities.includes('vfs'));
  const folders = useMediaDirectory(origin?.files, fileSlots, locales, detail => {
    libraryOpener.current = null;
    clearDetail(); setMovie(detail);
  });
  const catalogAvailable = mediaSlots.some(slot => !isDirectoryOnly(slot) && (mergedMode || slot.slotId === activeSlotId));
  const hasMultipleSlots = mediaSlots.length > 1;
  const home = useLibraryHome(source.current?.home, { slots, activeSlotId, preferredSlotId, merged: mergedMode, unavailable, visibilityRevision,
    locked: locks.locked, accessFailures: locks.accessFailures },
    { locale, television: false }, String(revision), source.current, plugins);
  const { videoPrefs } = home;
  const lists = useListNavigation(home);
  const profile = useProfileLock(locks, (id, pin, unlock) => unlock ? source.current!.call('unlockProfile', id, pin!)
    : source.current!.call('setProfileLock', id, pin), async id => {
    const active = source.current!;
    if (id) { await active.call('selectSlot', id); await active.writePreference('view_scope', 'single'); }
    return active.call('connectionOverview');
  }, (saved, select) => {
    applyOverview(saved);
    if (select) { returnHome(); setSourcesOpen(false); }
  });
  const prompt = profile.prompt;
  const sensitive = profile.sensitive || !!renewing && (profile.enabled(renewing.slotId)
    || renewing.capabilities.includes('profileLock') && unavailable.includes(renewing.slotId));
  useEffect(() => {
    if (!sensitive) return;
    // Drop every account-derived component, including retained pages, media handles and the worker.
    const hide = () => { if (document.visibilityState === 'hidden') suspend(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', suspend);
    hide();
    return () => { document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', suspend); };
  }, [sensitive, suspend]);
  function applyOverview(saved: ConnectionOverview) {
    const downloads = accessibleMediaSlots(saved, 'downloads');
    setDownloadSlotId(id => downloads.some(slot => slot.slotId === id) ? id : undefined);
    setDownloadTarget(item => downloads.some(slot => slot.slotId === item?.slotId) ? item : undefined);
    setDownloadStart(start => downloads.some(slot => slot.slotId === start?.item.slotId) ? start : undefined);
    setLocalResult(value => downloads.some(slot => slot.slotId === value?.item.slotId) ? value : undefined);
    setLocks({ locked: saved.locked, protectedSlots: saved.protectedSlots, accessFailures: saved.accessFailures });
    setWatchDestinations([]);
    setSlots(saved.slots);
    setConnection(current => current?.renewing && !saved.slots.some(slot => slot.slotId === current.renewing?.slotId)
      ? undefined : current);
    setPreferredSlotId(saved.preferredSlotId);
    setUnavailable(saved.unavailable);
    setActiveSlotId(saved.activeSlotId);
    setMergedMode(saved.merged);
  }
  function clearDetail() {
    cancelDetailRead();
    setPlaylistPlayback(undefined);
    setAutoplay(false); setMovie(undefined); setSeries(undefined); setEpisodes(undefined); setSeasonId(undefined);
    setTrail([]); setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
  }
  function closeDownloads() {
    setDownloadSlotId(undefined);
    setDownloadTarget(undefined);
    setDownloadStart(undefined);
  }
  function leaveSubpage() {
    setBrowseRetry(undefined);
    folders.close();
    setLiveOpen(false);
    setLiveTarget(undefined);
    setPhotosOpen(false);
    setMusicOpen(false);
    setMusicTarget(undefined);
    if (downloadSlotId && movie) clearDetail();
    closeDownloads();
  }
  function returnHome() {
    // A pending search, clear or page fetch must not reopen a list the user has left.
    listing.current?.abort();
    leaveSubpage();
    setStartHubOpen(false);
    clearDetail(); setCredits(undefined); setSection('home'); setBook(undefined);
    setPage(undefined); setMergedPage(undefined); setBookPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined);
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch(''); setBookDraft(''); setBookSearch('');
    libraryOpener.current = null;
  }
  const discoverySlotId = !mergedMode && activeSlot && !activeSlot.playable && !activeSlot.isApiKeyAdmin ? activeSlot.slotId : undefined;
  const discovery = mediaSlots.length > 0 && (!!discoverySlotId || !mediaSlots.some(slot => slot.playable));
  const mergedView = (mergedMode || discovery) && (section === 'movies' || section === 'shows');
  const scopedSlotId = (section === 'books' ? bookPage?.slotId : section === 'shows' ? series?.slotId : undefined) ?? activeSlotId;
  const showId = series?.id;
  const visiblePages = (section === 'shows' ? seriesPage : section === 'books' ? bookPage
    : section === 'nextUp' ? nextUpPage : page)?.pageCount ?? 1;
  const loadedSources = mergedPage?.loaded;

  // Withdraw the affected account before the replacement session finishes
  // opening. A second account can keep its own player and detail page.
  useLayoutEffect(() => restoredSource?.subscribeCatalogRevoked(id => {
    invalidateVisibility(value => value + 1);
    setUnavailable(current => current.includes(id) ? current : [...current, id]);
    if (lists.route?.slot === id) lists.close();
    if (receiverId === id) setReceiverId(undefined);
    if (credits?.slotId === id) setCredits(undefined);
    if (book?.slotId === id) setBook(undefined);
    if (bookPage?.slotId === id) setBookPage(undefined);
    if (downloadSlotId === id) closeDownloads();
    if (localResult?.item.slotId === id) setLocalResult(undefined);
    if (musicTarget?.slot.slotId === id) setMusicTarget(undefined);
    if (liveTarget?.slot.slotId === id) { setLiveTarget(undefined); setLiveOpen(false); }
    if (activeSlotId === id || mergedMode || discovery || scopedSlotId === id) {
      listing.current?.abort();
      cancelDetailRead();
      setPage(undefined); setMergedPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined);
      setPaging(undefined); setDetailRetry(undefined); setBrowseRetry(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setTrail([]);
    }
    if (movie?.slotId === id || series?.slotId === id || playlistPlayback?.movie.slotId === id) {
      listing.current?.abort();
      clearDetail(); setDetailRetry(undefined);
    }
  }));

  useEffect(() => {
    let active = true;
    const worker = source.current;
    if (worker && slots.some(slot => slot.capabilities.includes('crossSourceSyncHub'))) {
      void worker.call('watchSyncDestinations').then(choices => { if (active) setWatchDestinations(choices); }).catch(() => undefined);
    } else setWatchDestinations([]);
    return () => { active = false; };
  }, [slots]);

  useEffect(() => {
    if (!keepLibrary) return;
    let active = true;
    let revision = 0;
    let hadConnections = false;
    let loaded = false;
    let initializing = true;
    const worker = source.current ??= openSource();
    // Re-entering from local media can replace the worker without remounting
    // this component. Preferences and controls must belong to the same worker.
    setBusy(true);

    async function readLibrary(restore: boolean) {
      const request = ++revision;
      try {
        if (restore) await worker.call('restorePersistedState');
        const [list, saved, hasOfflineStore] = await Promise.all([worker.call('listPlugins'), worker.call('connectionOverview'), worker.call('downloadsAvailable')]);
        const canDownload = hasOfflineStore && (!!playback?.nativeSurface || !import.meta.env.PROD || 'serviceWorker' in navigator);
        if (!active || request !== revision) return;
        const firstLoad = !loaded;
        const needsCatalog = firstLoad || !hadConnections;
        hadConnections = saved.slots.length > 0;
        loaded = true;
        setPlugins(list);
        applyOverview(saved);
        if (restore) { returnHome(); setRevision(value => value + 1); }
        if (!saved.slots.some(slot => slot.playable && !slot.isApiKeyAdmin && slot.capabilities.includes('music'))) setMusicOpen(false);
        setMovie(current => current?.slotId && !saved.slots.some(slot => slot.slotId === current.slotId) ? undefined : current);
        setCanStoreDownloads(canDownload);
        if (!saved.slots.length) {
          setPage(undefined);
          setMergedPage(undefined);
          setMovie(undefined);
          setSeries(undefined);
          setBook(undefined);
          setBookPage(undefined);
          return;
        }
        if (!needsCatalog) return;
        if (canDownload && !navigator.onLine) {
          const eligible = accessibleMediaSlots(saved, 'downloads');
          if (eligible.length) {
            setDownloadSlotId((eligible.find(slot => slot.slotId === saved.activeSlotId) ?? eligible[0])!.slotId);
            return;
          }
        }
        if (saved.landing === 'administration') {
          setSourcesOpen(true);
          if (saved.slots.length === 1 && !saved.unavailable.length) setAdminSlotId(saved.slots[0]?.slotId);
        }
      } catch (reason) {
        if (active && revision === request) setError(reason instanceof Error && reason.message === 'unauthorized'
          ? 'library:expired' : 'library:requestError');
      } finally {
        if (active && revision === request && initializing) {
          initializing = false;
          setRestoredSource(worker);
          setBusy(false);
        }
      }
    }

    void readLibrary(false);
    worker.subscribe(() => { if (active) void readLibrary(true); });
    const disconnected = new Set<string>();
    worker.subscribeRealtime(notice => {
      if (!active) return;
      if (notice.type === 'disconnected') { disconnected.add(notice.slotId); return; }
      // Initial socket attachment is concurrent with the first catalog read. Only a reconnect missed updates.
      if (notice.type === 'connected' && !disconnected.delete(notice.slotId)) return;
      const version = ++noticeRevision.current;
      if (notice.type === 'recordings-changed' || notice.type === 'connected') {
        setRecordingRevisions(previous => new Map(previous).set(notice.slotId, version));
        if (notice.type === 'recordings-changed') return;
      }
      if (notice.type === 'configuration-changed' || notice.type === 'connected' || notice.type === 'access-review') {
        // A reconnect may have missed a role change. Update the slot first
        // so an editor never reloads through a retired source session.
        void worker.call('refreshAccess', notice.slotId).catch(() => false).then(async changed => {
          if (!active) return;
          if (changed) await readLibrary(false);
          if (!active || !changed && notice.type !== 'configuration-changed') return;
          const revision = ++noticeRevision.current;
          if (changed) {
            setRecordingRevisions(previous => new Map(previous).set(notice.slotId, revision));
            setInvalidated(previous => new Map(previous).set(notice.slotId, { cardsOnly: false }));
          }
          setRevision(value => value + 1);
          setAdminRevisions(previous => new Map(previous).set(notice.slotId, revision));
        });
        if (notice.type !== 'connected') return;
      }
      // A catalog change or reconnect in the same burst still needs a full refresh.
      setInvalidated(previous => new Map(previous).set(notice.slotId, {
        cardsOnly: notice.type === 'user-state' && previous.get(notice.slotId)?.cardsOnly !== false,
      }));
    });
    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      if (source.current === worker) source.current = null;
      setRestoredSource(current => current === worker ? undefined : current);
      worker.close();
    };
  }, [openSource, keepLibrary]);

  useEffect(() => {
    const worker = source.current;
    if (!worker || !foreground || !visible || busy || movie || book || photosOpen || liveOpen || musicOpen || groupSlotId || receiverId || downloadSlotId || metadataOnlyItem || !invalidated.size) return;
    if (section === 'home' && !showId) {
      const timer = setTimeout(() => {
        const changes = [...invalidated].filter(([id]) => mergedMode || id === activeSlotId);
        if (changes.some(([, change]) => !change.cardsOnly)) setRevision(value => value + 1);
        else if (changes.length) home.refreshCards();
        setInvalidated(new Map());
      }, 350);
      return () => clearTimeout(timer);
    }
    const slotsToRefresh = mergedView && !showId ? [...invalidated.keys()] : scopedSlotId ? [scopedSlotId] : [];
    if (!slotsToRefresh.some(id => invalidated.has(id))) return;
    const refreshOwner = new AbortController();
    const { signal } = refreshOwner;
    let active = true;
    const cancelled = () => !active;

    async function refresh() {
      if (!worker) return;
      if (showId) {
        const { show, season, list } = await readSeries(worker, showId, scopedSlotId, seasonId ? { id: seasonId } : undefined,
          activeMergedEntry?.domain === 'series' ? activeMergedEntry : undefined, signal);
        if (active) { setSeries(show); setSeasonId(season); setEpisodes(list); }
      } else if (mergedView) {
        const domain = section === 'shows' ? 'series' : 'movie';
        const term = domain === 'series' ? seriesSearch : search;
        const order = discovery ? (domain === 'movie' ? discoveryOrder : seriesOrder).value : undefined;
        const options = { discoverySlotId, discoveryOrder: order, refresh: loadedSources };
        let result = await worker.call('browseMerged', domain, term, options, signal);
        while (active && result.cursor && result.refreshing) {
          result = await worker.call('browseMerged', domain, term, { ...options, cursor: result.cursor }, signal);
        }
        if (active) setMergedPage(result);
      } else if (section === 'books') {
        if (!scopedSlotId) return;
        const result = await refreshVisiblePages(offset => worker.call('browseBooks', bookSearch, offset, scopedSlotId, signal), rowId, visiblePages, cancelled);
        if (active) setBookPage({ ...result, slotId: scopedSlotId });
      } else if (section === 'nextUp') {
        const result = await refreshVisiblePages(offset => worker.call('nextUp', offset, scopedSlotId, signal), rowId, visiblePages, cancelled);
        if (active) setNextUpPage(result);
      } else if (section === 'shows') {
        const result = await refreshVisiblePages(offset => worker.call('browseSeries', seriesSearch, offset, scopedSlotId, signal), rowId, visiblePages, cancelled);
        if (active) setSeriesPage(result);
      } else {
        const query = section === 'resume' ? '' : search;
        const result = await refreshVisiblePages(offset => worker.call('browse', query, offset, section === 'resume', scopedSlotId, signal), rowId, visiblePages, cancelled);
        if (active) setPage(result);
      }
    }

    const timer = setTimeout(() => {
      void refresh().catch(() => undefined).finally(() => {
        if (!active) return;
        setInvalidated(previous => {
          const remaining = new Map(previous);
          for (const id of slotsToRefresh) {
            if (previous.get(id) === invalidated.get(id)) remaining.delete(id);
          }
          return remaining;
        });
      });
    }, 350);
    return () => { active = false; refreshOwner.abort(); clearTimeout(timer); };
  }, [foreground, visible, busy, movie, book, photosOpen, liveOpen, musicOpen, groupSlotId, receiverId, downloadSlotId, metadataOnlyItem, invalidated, mergedView, scopedSlotId, showId, section, seasonId,
    search, seriesSearch, bookSearch, visiblePages, loadedSources, mergedMode, activeSlotId, discoverySlotId, activeMergedEntry]);


  useLayoutEffect(() => {
    if (document.activeElement?.hasAttribute('data-detail-entry')) return;
    if (movie || metadataOnlyItem) title.current?.focus();
    else if (series) seriesTitle.current?.focus();
    else if (!creditSlot && libraryOpener.current) {
      // The refresh that removed a finished title also closes its modal.
      // Restore focus in that commit, before the empty grid is painted.
      const opener = libraryOpener.current;
      const restore = () => (opener.isConnected && !opener.disabled && opener.getClientRects().length
        ? opener : listHeading.current)?.focus();
      restore();
      const next = requestAnimationFrame(() => {
        if (document.activeElement === document.body && libraryOpener.current === opener && !document.querySelector('dialog[open]')) restore();
      });
      return () => cancelAnimationFrame(next);
    }
  }, [movie?.id, movie?.slotId, metadataOnlyItem, showId, series?.slotId, book, creditSlot?.slotId]);

  function reauthenticate(slot: ProfileRenewal) {
    const catalog = plugins.find(item => item.directDiscovery && item.id === slot.pluginId);
    if (catalog) { editCatalog(catalog, slot); return; }
    if (!enabledPlugins.some(item => item.id === slot.pluginId)) return;
    resetForm({ adding: true, renewing: slot });
  }

  function resetForm(next?: typeof connection) {
    assistance.cancel();
    setConnection(next);
    setPluginsPanelOpen(false);
    setGuide(undefined);
    setError(undefined);
  }

  function addSource() {
    resetForm({ adding: connected });
  }

  function reset() {
    sync.hide();
    leaveSubpage();
    setSlots([]); setLocks({}); setActiveSlotId(undefined); setMergedMode(false); setSourcesOpen(false);
    setStartHubOpen(false);
    setUnavailable([]); setPreferredSlotId(undefined); setNotice('');
    setSection('home'); setPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined); setMergedPage(undefined);
    clearDetail(); setCredits(undefined);
    setBook(undefined); setBookPage(undefined); setBookDraft(''); setBookSearch('');
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch('');
    resetForm();
    libraryOpener.current = null;
  }

  async function run<T>(work: (active: Source) => Promise<T>, apply: (result: T) => void, signal?: AbortSignal,
    action?: PageAction | 'dismiss', retry?: () => void, retryListing?: () => void) {
    if (signal?.aborted || busy && !(action === 'dismiss' && detailRead.current && !detailRead.current.stopping)) return;
    if (action === 'dismiss') cancelDetailRead();
    const append = action === 'dismiss' ? undefined : action;
    setError(undefined); setDetailRetry(undefined); setBrowseRetry(undefined); setBusy(true);
    setPaging(current => {
      if (!append) return undefined;
      return current?.action === append ? current : { action: append };
    });
    let active = source.current;
    const finish = () => {
      if (source.current !== active) return;
      if (signal?.aborted) setPaging(undefined);
      setBusy(false);
    };
    signal?.addEventListener('abort', finish, { once: true });
    try {
      active = source.current ??= openSource();
      const result = await work(active);
      if (!signal?.aborted && source.current === active) {
        if (append) setPaging(undefined);
        apply(result);
      }
    } catch (reason) {
      if (signal?.aborted || source.current !== active) return;
      const code = reason instanceof Error ? reason.message : '';
      if (catalogOptions) {
        setError(code === 'address' ? 'library:addressError' : code === 'unauthorized' ? 'library:discoveryKeyInvalid'
          : code === 'language' ? 'library:discoveryLanguageInvalid' : code === 'forbidden' ? 'library:forbidden' : 'library:requestError');
      } else if (code === 'unauthorized' && connected && !connecting) {
        setSourcesOpen(true);
        setPaging(undefined);
        setError('library:expired');
        setBusy(false);
      } else if (append) {
        setPaging({ action: append, issue: code === 'forbidden' ? 'library:forbidden' : 'library:moreFailed' });
      } else {
        if (retry && code !== 'forbidden') setDetailRetry(() => retry);
        if (retryListing && !['unauthorized', 'forbidden', 'identity-mismatch', 'configuration-changed', 'unavailable'].includes(code))
          setBrowseRetry(() => retryListing);
        setError(code === 'stop-failed' ? 'library:disableSourceFailed' : code === 'identity-mismatch' ? 'library:differentIdentity' : code === 'address' ? 'library:addressError' : code === 'unauthorized' ? 'library:loginError'
          : code === 'forbidden' ? 'library:forbidden' : code === 'response' ? 'library:responseError'
          : code === 'device-sign-in-expired' ? 'library:deviceSignInExpired'
          : code === 'device-sign-in-unavailable' ? 'library:deviceSignInUnavailable' : 'library:requestError');
      }
    } finally {
      signal?.removeEventListener('abort', finish);
      if (!signal?.aborted) finish();
    }
  }

  // Only explicitly repeatable navigation reads can offer one-click recovery.
  function readDetail<T>(read: (active: Source, signal: AbortSignal) => Promise<T>, apply: (result: T) => void,
    options: { owner?: AbortSignal; retry?: boolean; stopFirst?: boolean } = {}) {
    if (busy || options.owner?.aborted) return;
    const request = { controller: new AbortController(), stopping: !!options.stopFirst, trigger: document.activeElement };
    detailRead.current = request;
    const signal = options.owner ? AbortSignal.any([options.owner, request.controller.signal]) : request.controller.signal;
    const retry = options.retry === false ? undefined : () => readDetail(read, apply, options);
    void run(async active => {
      if (request.stopping) {
        await release.current?.();
        signal.throwIfAborted();
        request.stopping = false;
      }
      return read(active, signal);
    }, apply, signal, undefined, retry).finally(() => {
      if (detailRead.current === request) detailRead.current = undefined;
    });
  }

  // Once a navigation starts stopping the current decoder its final report
  // must settle before another navigation can take ownership.
  async function finishDetailRead(signal: AbortSignal, continueEpisode?: boolean) {
    signal.throwIfAborted();
    detailRead.current = undefined;
    await release.current?.(continueEpisode);
  }

  function togglePlugin(pluginId: string, enabled: boolean, confirmed = false) {
    if (!enabled && !confirmed && slots.some(slot => slot.pluginId === pluginId)) {
      const plugin = plugins.find(candidate => candidate.id === pluginId);
      if (plugin) setRemoval({ kind: 'plugin', plugin });
      return;
    }
    void run(async active => {
      const nextList = await active.call('setPluginEnabled', pluginId, enabled);
      const slotList = await active.call('connectionOverview');
      return { nextList, slotList };
    }, ({ nextList, slotList }) => {
      setPlugins(nextList);
      applyOverview(slotList);
      returnHome();
      if (connected && !slotList.slots.length) reset();
    });
  }

  function connectSource(request: ConnectSlotRequest, withCode: boolean) {
    void run(async active => {
      const created = withCode ? await deviceSignIn.connect({
        beginDeviceSignIn: input => active.call('beginDeviceSignIn', input),
        pollDeviceSignIn: id => active.call('pollDeviceSignIn', id),
        cancelDeviceSignIn: id => active.call('cancelDeviceSignIn', id),
      }, request) : await active.call('connectSlot', request);
      if (!created) return;
      if (renewing?.selectAfterSignIn || created.playable && slots.length && slots.every(slot => !slot.playable)) {
        await active.call('selectSlot', created.slotId);
        await active.writePreference('view_scope', 'single');
      }
      const list = await active.call('connectionOverview');
      return { created, list };
    }, result => {
      if (!result) return;
      const { created, list } = result;
      resetForm();
      setStartHubOpen(false);
      setSourcesOpen(created.isApiKeyAdmin);
      applyOverview(list);
      setRevision(value => value + 1);
      returnHome();
      if (created.isApiKeyAdmin) { setAdminSlotId(created.slotId); return; }
    });
  }

  function editCatalog(plugin: RegisteredSourcePluginInfo, target?: ConnectionSlot) {
    setError(undefined);
    setCatalogOptions({ plugin, slot: target ?? slots.find(slot => slot.pluginId === plugin.id) });
  }

  function openCatalog(pluginId: string, settings?: { values: ConnectSlotRequest['values']; slotId?: string; reset?: boolean }) {
    void run(async active => {
      const catalog = await active.call('openDiscoveryCatalog', pluginId, settings);
      if (!settings || !connected) {
        await active.call('selectSlot', catalog.slotId);
        await active.writePreference('view_scope', 'single');
      }
      return Promise.all([active.call('connectionOverview'), active.call('listPlugins')]);
    }, ([list, providers]) => {
      setCatalogOptions(undefined);
      if (settings) setCatalogRevision(value => value + 1);
      resetForm(); setSourcesOpen(false); setStandaloneSearch(false);
      setPlugins(providers); applyOverview(list); returnHome();
    });
  }

  function browse<T>(offset: number | 'retry', read: (active: Source, signal: AbortSignal) => Promise<T>, apply: (result: T) => void) {
    if (busy) return;
    const request = new AbortController();
    listing.current = request;
    const action = offset === 'retry' ? 'retry' : offset > 0 ? 'more' : undefined;
    const retry = offset === 0 ? () => browse(0, read, apply) : undefined;
    void run(active => read(active, request.signal), apply, request.signal, action, undefined, retry).finally(() => {
      if (listing.current === request) listing.current = undefined;
    });
  }

  function browseMerged(domain: 'movie' | 'series', query: string, offset: number | 'retry',
    order = domain === 'movie' ? discoveryOrder.value : seriesOrder.value) {
    const cursor = offset === 'retry' ? mergedPage?.retryCursor : offset ? mergedPage?.cursor : undefined;
    browse(offset, (active, signal) => active.call('browseMerged', domain, query, {
      discoverySlotId, discoveryOrder: discovery ? order : undefined, cursor,
    }, signal), result => {
      if (domain === 'movie') setSearch(query);
      else setSeriesSearch(query);
      setSection(domain === 'movie' ? 'movies' : 'shows');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setMergedPage(result);
    });
  }

  function browseMovies(query: string, offset = 0, resumeList = section === 'resume', targetSlotId = activeSlotId, useMerged = mergedMode, order = discoveryOrder.value) {
    if (!resumeList && (useMerged && hasMultipleSlots || discovery)) return browseMerged('movie', query, offset, order);
    browse(offset, (active, signal) => active.call('browse', query, offset, resumeList, targetSlotId, signal), result => {
      if (!resumeList) setSearch(query);
      setSection(resumeList ? 'resume' : 'movies');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setPage(current => browseResult(current, result, offset));
    });
  }

  function browseShows(query: string, offset = 0, targetSlotId = activeSlotId, useMerged = mergedMode, order = seriesOrder.value) {
    if (useMerged && hasMultipleSlots || discovery) return browseMerged('series', query, offset, order);
    browse(offset, (active, signal) => active.call('browseSeries', query, offset, targetSlotId, signal), result => {
      setSeriesSearch(query);
      setSection('shows');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setSeriesPage(current => browseResult(current, result, offset));
    });
  }

  function browseNextUp(offset = 0, targetSlotId = activeSlotId) {
    browse(offset, (active, signal) => active.call('nextUp', offset, targetSlotId, signal), result => {
      setSection('nextUp');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setNextUpPage(current => browseResult(current, result, offset));
    });
  }

  function browseBooks(query: string, offset = 0, slot?: string) {
    browse(offset, (active, signal) => active.call('browseBooks', query, offset, slot, signal), result => {
      setSection('books');
      setBookSearch(query);
      setBookPage(current => browseResult(current, result, offset));
    });
  }

  function openSeries(id: string, slotId = activeSlotId, requested?: { id?: string; number?: number }, entry?: MergedCatalogEntry) {
    readDetail((active, signal) => readSeries(active, id, slotId, requested, entry, signal), ({ show, season, list }) => {
      setActiveMergedEntry(entry);
      setSeries(show); setSeasonId(season); setEpisodes(list);
    }, { retry: !!series });
  }

  function openDiscovery(entry: MergedCatalogEntry, trigger?: HTMLButtonElement, owner?: AbortSignal, play = false) {
    if (!metadataOnlyItem && trigger) rememberCard(trigger);
    readDetail(async (active, signal) => {
      const updated = await active.call('resolveMergedEntry', entry, signal);
      signal.throwIfAborted();
      if (updated.metadataOnlyFallback) return { entry: updated, resolved: undefined };
      const { targetItemId: id, targetSlotId: slot } = updated;
      if (updated.domain === 'series') {
        const detail = await readSeries(active, id, slot, undefined, updated, signal);
        return { entry: updated, resolved: { kind: 'series' as const, ...detail } };
      }
      const detail = await active.call('details', id, updated.mediaCard?.versionId, slot, false, videoSelection(updated), signal);
      return { entry: updated, resolved: { kind: 'movie' as const, detail } };
    }, ({ entry: nextEntry, resolved }) => {
      if (metadataOnlyItem && trigger) setTrail(stack => [...stack, { merged: metadataOnlyItem }]);
      setActiveMergedEntry(nextEntry);
      if (!resolved) { setMetadataOnlyItem(nextEntry); return; }
      setMetadataOnlyItem(undefined);
      if (resolved.kind === 'series') {
        setSeries(resolved.show); setSeasonId(resolved.season); setEpisodes(resolved.list);
      } else {
        setAutoplay(play && !group && nextEntry.playable);
        setMovie(resolved.detail);
      }
    }, { owner, retry: !trigger });
  }

  function selectSeason(nextSeasonId: string) {
    if (!series || nextSeasonId === seasonId) return;
    if (flatSeries(series)) { setSeasonId(nextSeasonId); return; }
    readDetail((active, signal) => active.call('seasonEpisodes', series.id, nextSeasonId, series.slotId, signal), list => {
      setSeasonId(nextSeasonId); setEpisodes(list);
    });
  }

  function reorderSlot(slotId: string, delta: number) {
    void run(async active => {
      for (let step = 0; step < Math.abs(delta); ++step) {
        await active.call('moveSlot', slotId, delta < 0 ? -1 : 1);
      }
      return active.call('connectionOverview');
    }, applyOverview);
  }

  function confirmRemoval() {
    if (busy || !removal) return;
    setRemoval(undefined);
    if (removal === 'all') {
      void run(async active => { await release.current?.(); await active.call('signOut'); }, reset);
      return;
    }
    if (removal.kind === 'plugin') { togglePlugin(removal.plugin.id, false, true); return; }
    const { slotId } = removal;
    void run(async active => {
      await release.current?.();
      await active.call('removeSlot', slotId);
      return active.call('connectionOverview');
    }, list => {
      if (!list.slots.length) { reset(); return; }
      if (preferredSlotId === slotId && list.preferredSlotId) {
        const fallback = list.slots.find(item => item.slotId === list.preferredSlotId);
        if (fallback) setNotice(t('home:preferredChanged', { name: home.sourceName(fallback) }));
      }
      applyOverview(list); returnHome();
      setSourcesOpen(list.landing === 'administration');
    });
  }

  function changeScope(nextScope: string) {
    const target = slots.find(slot => slot.slotId === nextScope);
    if (target && profile.isLocked(nextScope)) { profile.open(target, true); return; }
    void run(async active => {
      const all = nextScope === '__merged__';
      if (!all) await active.call('selectSlot', nextScope);
      await active.writePreference('view_scope', all ? 'all' : 'single');
      return active.call('connectionOverview');
    }, list => { applyOverview(list); returnHome(); setSourcesOpen(false); });
  }

  function selectCapsuleScope(nextScope: string) {
    setStartHubOpen(false);
    const targetSlot = slots.find(slot => slot.slotId === nextScope);
    if (targetSlot?.isApiKeyAdmin && targetSlot.capabilities.includes('declarativeAdmin')) {
      setAdminSlotId(targetSlot.slotId);
      return;
    }
    changeScope(nextScope);
  }

  function prefer(slotId: string) {
    void run(async active => {
      await active.writePreference('preferred_slot', slotId);
      return active.call('connectionOverview');
    }, list => { applyOverview(list); setNotice(''); });
  }

  function showDownloads(item: DownloadTarget) {
    setDownloadTarget(item);
    setDownloadSlotId(item.slotId);
  }
  function fromDetail(action: () => void) {
    // Cancel even an in-flight start so an inline movie cannot begin behind downloads.
    void run(async () => { await release.current?.(); }, () => { setAutoplay(false); action(); });
  }
  function saveOffline(item: DownloadRequest) {
    const worker = source.current;
    if (!worker) return;
    showDownloads(item);
    setDownloadStart({ item });
    void navigator.storage?.persist?.().catch(() => undefined);
    void worker.call('startDownload', item).then(
      () => setDownloadStart(current => current?.item === item ? undefined : current),
      reason => setDownloadStart(current => current?.item === item ? { item,
        failed: reason?.message === 'download-changed' ? 'download-changed' : reason?.message === 'parts' ? 'parts'
          : reason?.message === 'forbidden' ? 'forbidden' : 'request' } : current));
  }

  const playlist = !group && foreground && playlistPlayback?.movie === movie ? playlistPlayback?.order : undefined;
  const nextVideo = nextPlaylistVideo(playlist);
  useEffect(() => {
    if (playlistPlayback && !playlist) setPlaylistPlayback(undefined);
  }, [playlistPlayback, playlist]);

  function playPlaylistVideo(order: VideoPlaylist) {
    if (group || !foreground) return;
    readDetail(async (active, signal) => {
      const detail = await playlistVideoDetail(order, (id, version, slot) => active.call('details', id, version, slot, false, undefined, signal));
      await finishDetailRead(signal, true);
      return detail;
    }, detail => {
      setActiveMergedEntry(undefined);
      setPlaylistPlayback({ movie: detail, order });
      setAutoplay(true);
      setMovie(detail);
    });
  }
  function openCard(entry: CatalogCard, action: 'open' | 'play' | 'series' | 'download', trigger: HTMLButtonElement | null) {
    const { card, slot: { slotId } } = entry;
    if (entry.merged && !entry.videoSequence && action !== 'download') {
      openDiscovery(entry.merged, trigger ?? undefined, undefined, action === 'play');
      return;
    }
    rememberCard(trigger);
    if (entry.videoSequence) { playPlaylistVideo(entry.videoSequence); return; }
    const visit = catalogWork(card);
    if (visit) {
      setError(undefined);
      setCredits({ slotId, id: card.id, visit });
      return;
    }
    if (groupPlaying && (opensGuide(card) || card.recordingInProgress || action === 'download')) {
      setNotice(t('library:groupLiveError')); sync.resume(); return;
    }
    if (card.kind === 'playlist' || card.kind === 'collection') {
      lists.push({ slot: slotId, id: card.id, title: card.title });
      return;
    }
    if (action === 'series' && card.seriesId || card.kind === 'series' || card.kind === 'season') {
      openSeries(card.seriesId ?? card.id, slotId, card.kind === 'season' || card.kind === 'episode'
        ? { id: card.kind === 'season' ? card.id : card.seasonId, number: card.seasonNumber } : undefined, entry.merged);
    } else if (card.kind === 'book') {
      void run(active => active.call('bookManifest', card.id, slotId), setBook);
    } else if (['album', 'artist', 'track', 'audiobook'].includes(card.kind)) {
      setMusicTarget(entry); setMusicOpen(true);
    } else if (opensGuide(card)) {
      setLiveTarget(entry); setLiveOpen(true);
    } else {
      readDetail((active, signal) => active.call('details', card.id, card.versionId, slotId, false,
        videoSelection(entry.merged, slotId, card.id), signal), detail => {
        if (action === 'download') {
          const item = downloadableEdition(detail);
          if (!item) { setError('library:forbidden'); return; }
          saveOffline(item);
          return;
        }
        setActiveMergedEntry(entry.merged); setAutoplay(!group && action === 'play'); setMovie(detail);
      }, { retry: false });
    }
  }

  const sameAccount = !movie || !series?.slotId || movie.slotId === series.slotId;
  const currentEpisodeIndex = sameAccount && movie && episodes ? episodes.findIndex(entry => entry.id === movie.id) : -1;
  const followingEpisode = currentEpisodeIndex >= 0 && episodes
    ? episodes.slice(currentEpisodeIndex + 1).find(entry => !entry.missing) : undefined;
  // Continue Watching can open an episode without visiting its series page.
  // Share the season lookup with the Next episode button, even at the end of a series.
  const localEpisodes = useMemo(() => sameAccount && series && episodes
    ? { detail: series, seasonId: flatSeries(series) ? undefined : seasonId, episodes }
    : undefined, [sameAccount, series, seasonId, episodes]);
  // A fresh position or watch flag does not change the season we are browsing.
  const { type, slotId, seriesId: parentId, seasonId: parentSeason, seasonNumber } = movie ?? {};
  const loadEpisodes = useMemo(() => {
    if (group || playlist || type !== 'episode' || !slotId || !parentId && !localEpisodes) return;
    const target = { type, slotId, seriesId: parentId, seasonId: parentSeason, seasonNumber } as const;
    let pending: { signal?: AbortSignal; promise: ReturnType<typeof playbackEpisodes> } | undefined;
    return (signal?: AbortSignal) => {
      if (pending && !pending.signal?.aborted) return pending.promise;
      const promise = playbackEpisodes(source.current!.episodes, target, localEpisodes, signal);
      pending = { signal, promise };
      void promise.catch(() => { if (pending?.promise === promise) pending = undefined; });
      return promise;
    };
  }, [group, playlist, type, slotId, parentId, parentSeason, seasonNumber, localEpisodes]);
  const episodePage = useEpisodePage(loadEpisodes, localEpisodes, movie);
  const [nextAfter, setNextAfter] = useState<{ movie: LibraryMovie; result: NonNullable<Awaited<ReturnType<typeof nextPlayable>>> }>();
  useEffect(() => {
    const active = source.current;
    if (!active || !loadEpisodes || !episodePage.value || followingEpisode || !movie) return;
    const owner = new AbortController();
    // At a season boundary or when opened from Continue Watching the local list is incomplete.
    void nextPlayable(active.episodes, movie, episodePage.value, owner.signal)
      .then(result => { if (!owner.signal.aborted && result) setNextAfter({ movie, result }); })
      .catch(() => { /* Keep playback usable when the server cannot list more episodes. */ });
    return () => owner.abort();
  }, [movie, followingEpisode, loadEpisodes, episodePage.value]);
  const knownNext = nextAfter?.movie === movie ? nextAfter?.result : undefined;
  const nextEpisodeItem = followingEpisode ?? knownNext?.next;
  const canAdvance = !!nextEpisodeItem;
  const nextEpisodeTag = nextEpisodeItem ? formatEpisodeTag(nextEpisodeItem, nextEpisodeItem.seasonNumber !== movie?.seasonNumber) : '';
  const nextEpisodeTitle = nextEpisodeTag ? t('library:nextEpisode') + ' · ' + nextEpisodeTag : t('library:nextEpisode');
  const detailSlot = slots.find(slot => slot.slotId === (movie?.slotId ?? series?.slotId));
  const mayPlayDetail = canPlayVideo(accessible, movie?.slotId);
  const openSyncPlay = movie?.slotId && !movie.missing && groupSlots.some(slot => slot.slotId === movie.slotId)
    ? () => void run(async () => { await release.current?.(); return movie.slotId!; }, group ? sync.resume : sync.open) : undefined;
  function detailActions(item: LibraryMovie | LibrarySeries) {
    const slot = item.slotId;
    if (!slot || !detailSlot || !isPersonalMediaSlot(detailSlot)) return null;
    return videoActions(item, {
      add: lists.available(slot) ? () => lists.add(slot, [item.id], mediaHeading(item).text) : undefined,
      collect: lists.canCollect(slot) ? () => lists.collect(slot, [item.id], mediaHeading(item).text) : undefined,
      edit: editMetadata(slot, item.metadataPage, mediaHeading(item).text, item.metadataPageLabel),
      favorite: () => {
        if ('type' in item) void run(active => active.call('setFavorite', item, !item.favorite), setMovie);
        else void run(async active => {
          await active.call('setCardFavorite', slot, { id: item.id, kind: 'series' }, !item.favorite);
          return { ...item, favorite: !item.favorite };
        }, value => { setSeries(value); home.refresh(); });
      },
      played: () => {
        if ('type' in item) void run(async active => {
          await active.call('setPlayed', slot, item.id, !item.played);
          return active.call('details', item.id, item.versionId, slot, false,
            item.type === 'movie' ? videoSelection(activeMergedEntry, slot, item.id) : undefined);
        }, value => { setMovie(value); home.refresh(); });
        else void run(async active => {
          await active.call('setPlayed', slot, item.id, !item.played);
          return readSeries(active, item.id, slot, undefined, activeMergedEntry);
        }, ({ show, season, list }) => { setSeries(show); setSeasonId(season); setEpisodes(list); home.refresh(); });
      },
    }, playing).map(action => <IconButton key={action.key} className="secondary detail-action"
      icon={action.icon} label={action.label} aria-disabled={busy} onClick={action.press} aria-pressed={action.pressed}
      aria-haspopup={action.key === 'add' || action.key === 'collect' ? 'dialog' : undefined} />);
  }
  function playbackSource(item: LibraryMovie | LibrarySeries) {
    const sources = activeMergedEntry && currentVideoSources(activeMergedEntry, accessible);
    if (!activeMergedEntry || !sources?.length || sources.length === 1 && sources[0]?.slotId === item.slotId) {
      return detailSlot && (mediaSlots.length > 1 || detailSlot.reportedServerName) &&
        <span className="edition-label">{mediaSlots.length > 1 && <><bdi dir="ltr">{home.sourceName(detailSlot, 'badge')}</bdi>{' · '}</>}
          <bdi title={home.sourceName(detailSlot)}>{home.sourceName(detailSlot, 'compact')}</bdi></span>;
    }
    const menu = playbackSourceChoices(sources, item, locales.formatLocale);
    return <fieldset className="audio-options library-version" data-playable-source="" disabled={busy}>
      <legend>{t('library:playableSource')}</legend>
      <ChoiceMenu<string> label={t('library:playableSource')} hideLabel triggerIcon="layers" value={menu.selected} disabled={busy}
        choices={menu.choices.map(option => {
          const badge = home.sourceName(option.source, 'badge');
          const distinct = menu.choices.some(item => item !== option && item.source.slotId === option.source.slotId);
          const triggerLabel = badge + ' · ' + (distinct ? option.label : home.sourceName(option.source, 'compact'));
          return { ...option, badge, triggerLabel };
        })} onChange={value => {
          const target = menu.target(value);
          if (!target) return;
          if (!movie) { openSeries(target.itemId, target.slotId, undefined, activeMergedEntry); return; }
          if (movie.type === 'episode' && activeMergedEntry.domain === 'series') {
            readDetail(async (active, signal) => {
              const next = await resolveEpisodeSource(active.episodes, movie, target, series?.episodeOrder, sources, activeMergedEntry, signal);
              await finishDetailRead(signal);
              return next;
            }, result => {
              setSeries(result.detail);
              setSeasonId(result.movie ? episodeSeasons(result, result.movie).current?.id : result.seasonId);
              setEpisodes(result.episodes);
              setAutoplay(false); setMovie(result.movie);
            });
            return;
          }
          readDetail(async (active, signal) => {
            const next = await active.call('details', target.itemId, undefined, target.slotId, false,
              videoSelection(activeMergedEntry, target.slotId, target.itemId), signal);
            await finishDetailRead(signal);
            return next;
          }, value => { setAutoplay(false); setMovie(value); });
        }} />
    </fieldset>;
  }
  const display = home.accounts.find(item => item.slot.slotId === detailSlot?.slotId)?.model.settings;
  // Consecutive copies of one edition still require distinct player lifetimes.
  const editionKey = JSON.stringify([movie?.slotId, movie?.id, movie?.versionId, playlist?.index]);
  function versionMenu(retry: boolean) {
    if (!movie || movie.versions.length < 2) return null;
    return <ChoiceMenu<string> label={t(retry ? 'library:switchVersion' : 'library:version')} hideLabel={!retry}
      value={movie.versionId} disabled={busy || (retry && groupPlaying)}
      choices={movie.versions.map(entry => ({
        value: entry.id,
        triggerLabel: !retry && entry.positionKnown === false ? entry.name : undefined,
        label: entry.positionKnown === false ? t('library:versionUnknown', { name: entry.name })
          : entry.position > 0 ? t('library:versionResume', { name: entry.name, position: formatPlaybackTime(entry.position) }) : entry.name,
      }))}
      onChange={nextVersionId => {
        if (nextVersionId === movie.versionId) return;
        readDetail((active, signal) => active.call('details', movie.id, nextVersionId, movie.slotId, false,
          movie.type === 'movie' ? videoSelection(activeMergedEntry, movie.slotId, movie.id) : undefined, signal), value => {
          if (playlist) setPlaylistPlayback({ movie: value, order: playlist });
          setAutoplay(retry && value.versionId === nextVersionId); setMovie(value);
        }, { stopFirst: true, retry: false });
      }} />;
  }
  const manual = preselection?.key === editionKey ? preselection.selected : undefined;
  const tracks = { ...preferredTracks(movie && editionFor(movie)?.tracks, localePrefs.values, manual?.audio), ...manual };
  function dismissDetail() {
    return run(async active => {
      await release.current?.();
      if (section === 'resume') return { resume: await refreshVisiblePages(offset =>
        active.call('browse', '', offset, true, activeSlotId), rowId, visiblePages, () => active !== source.current).catch(() => undefined) };
      if (section === 'nextUp') return { next: await refreshVisiblePages(offset =>
        active.call('nextUp', offset, activeSlotId), rowId, visiblePages, () => active !== source.current).catch(() => undefined) };
    }, refreshed => {
      clearDetail();
      if (refreshed?.resume) setPage(refreshed.resume);
      if (refreshed?.next) setNextUpPage(refreshed.next);
    }, undefined, 'dismiss');
  }
  function showSeries() {
    setError(undefined);
    setSeasonId(undefined);
  }
  const episodeLink = trail.at(-1)?.episodeLink;
  function showEpisodeParent({ show, season, list }: Awaited<ReturnType<typeof readSeries>>) {
    if (episodeLink) setTrail(stack => [...stack.slice(0, -1), { ...stack.at(-1), episodeLink: false }]);
    setAutoplay(false); setMovie(undefined); setSeries(show); setSeasonId(season); setEpisodes(list);
  }
  function openEpisodeParent(current: LibraryMovie, level: 'season' | 'series', targetId?: string) {
    const seriesId = current.seriesId ?? series?.id;
    if (!seriesId) return;
    const readParent = async (active: Source, signal: AbortSignal) => {
      const context = episodePage.value ?? (episodePage.pending ? await loadEpisodes?.(signal) : undefined);
      signal.throwIfAborted();
      if (context) {
        const { detail: show, episodes: queue } = context;
        if (level === 'series') return { show, season: undefined, list: queue };
        const { seasons, current: selected } = episodeSeasons(context, current);
        const season = targetId ?? selected?.id;
        // Keep a flat queue intact for autoplay, even when browsing one season.
        const cached = flatSeries(show) || context.seasonId === season
          ? queue : seasons.find(row => row.id === season)?.rows;
        const list = cached ?? (season ? await active.call('seasonEpisodes', show.id, season, current.slotId, signal) : undefined);
        return { show, season, list };
      }
      if (series && level === 'series') return { show: series, season: undefined, list: episodes };
      return readSeries(active, seriesId, current.slotId, level === 'series' ? undefined :
        { id: current.seasonId, number: current.seasonNumber }, activeMergedEntry?.domain === 'series' ? activeMergedEntry : undefined, signal);
    };
    readDetail(async (active, signal) => {
      const parent = await readParent(active, signal);
      await finishDetailRead(signal);
      return parent;
    }, showEpisodeParent);
  }
  function popRelated() {
    const previous = trail.at(-1);
    if (!previous) return false;
    void run(async () => { await release.current?.(); }, () => {
      setMovie(previous.movie); setSeries(previous.series); setEpisodes(previous.episodes); setSeasonId(previous.seasonId);
      setMetadataOnlyItem(!previous.movie && !previous.series ? previous.merged : undefined);
      setAutoplay(false); setActiveMergedEntry(previous.merged); setTrail(stack => stack.slice(0, -1));
    });
    return true;
  }
  function related(card: SourceMediaCard, _trigger: HTMLButtonElement, signal?: AbortSignal) {
    const origin = detailSlot ?? creditSlot;
    if (!origin || busy) return;
    if (card.kind === 'track') {
      void run(async () => { await release.current?.(); }, () => {
        setMusicTarget({ slot: origin, card }); setMusicOpen(true);
      });
      return;
    }
    const slot = origin.slotId;
    readDetail(async (active, signal) => {
      if (card.kind === 'series') return readSeries(active, card.id, slot, undefined, undefined, signal);
      return { next: await active.call('details', card.id, card.versionId, slot, false, undefined, signal) };
    }, result => {
      setTrail(stack => [...stack, { movie, series, episodes, seasonId, merged: activeMergedEntry, episodeLink: card.kind === 'episode' }]);
      const target = 'show' in result ? result : undefined;
      setSeries(target?.show); setSeasonId(target?.season); setEpisodes(target?.list);
      setMovie('next' in result ? result.next : undefined);
      setActiveMergedEntry(undefined); setAutoplay(!group && (card.kind === 'trailer' || card.kind === 'video'));
    }, { owner: signal, stopFirst: true, retry: false });
  }
  function advance(selectedEpisode?: EpisodeContext & { next: LibraryEpisode }, play = true) {
    if (!movie) return;
    readDetail(async (active, signal) => {
      const next = selectedEpisode ?? knownNext ?? await nextPlayable(active.episodes, movie, episodePage.value ?? await loadEpisodes?.(signal), signal);
      signal.throwIfAborted();
      const detail = await active.call('details', next?.next.id ?? movie.id, next ? undefined : movie.versionId, movie.slotId, false, undefined, signal);
      await finishDetailRead(signal, play && !!next && !detail.missing);
      return { next, detail };
    }, ({ next, detail }) => {
      if (next) {
        setSeries(next.detail);
        setEpisodes(next.episodes);
        setSeasonId(episodeSeasons(next, detail).current?.id);
      }
      setAutoplay(play && !!next); setMovie(detail);
      if (!next) home.refresh();
    });
  }
  const headingKey: LibraryMessage = section === 'books' ? 'library:books' : section === 'resume' ? 'library:continueWatching'
    : section === 'shows' ? 'library:shows' : section === 'nextUp' ? 'library:nextUp' : 'library:movies';
  const hasPlayableSlot = !discovery && mediaSlots.some(slot => slot.playable);
  const hasPersonalFeed = !discovery && accessible.some(slot => slot.slotId === activeSlotId && !isDirectoryOnly(slot));
  const readerSlots = accessible.filter(slot => slot.capabilities.includes('reader'));
  const photoSlots = accessible.filter(slot => slot.capabilities.includes('photos'));
  const downloadSlots = canStoreDownloads ? accessibleMediaSlots(access, 'downloads') : [];
  const downloadSlot = downloadSlots.find(slot => slot.slotId === downloadSlotId);
  const download = movie && downloadSlots.some(slot => slot.slotId === movie.slotId && !unavailable.includes(slot.slotId)) ? downloadableEdition(movie) : undefined;
  const liveSlots = accessible.filter(slot => slot.capabilities.includes('liveTvDvr'));
  const musicSlots = accessible.filter(slot => slot.capabilities.includes('music'));
  const showMergedList = !!mergedPage && mergedView;
  const videoList = showMergedList ? mergedPage : section === 'shows' ? seriesPage : page;
  const noVideoResults = videoList?.entries.length === 0 && !(showMergedList && mergedPage?.warnings.length);

  const pluginTogglePanel = plugins.length > 0 && <section className="mm-settings-card plugin-panel" aria-label={t('library:installedPlugins')}>
    {!connecting && <h4>{t('library:installedPlugins')}</h4>}
    {source.current && <InstalledPlugins source={source.current} plugins={plugins} busy={busy} toggle={togglePlugin} configure={editCatalog} />}
  </section>;

  const challenge = deviceSignIn.challenge;
  useBackAction('library', !foreground ? undefined : standaloneSearch ? () => setStandaloneSearch(false)
    : connected && startHubOpen ? () => setStartHubOpen(false)
    : connected && (hasPlayableSlot || discovery) && section !== 'home' ? returnHome
    : !connected && pluginsPanelOpen ? () => setPluginsPanelOpen(false) : undefined);
  useBackAction('confirmation', !foreground ? undefined : assistance.active ? () => leaveConnectionStep(assistance)
    : guide ? leaveGuide : challenge ? () => deviceSignIn.cancel() : undefined);
  const codePanel = challenge && <section className="server-login" aria-label={t('library:deviceSignIn')}>
    <div className="mm-connect-qr-card">
      {deviceSignIn.image && challenge.qrUrl && (
        <img alt={t('library:deviceSignInQrAlt')} width="196" height="196" style={{ maxWidth: '100%', height: 'auto' }}
          src={'data:image/png;base64,' + btoa(Array.from(deviceSignIn.image, b => String.fromCharCode(b)).join(''))} />
      )}
      <div style={{ display: 'grid', gap: '8px', minWidth: 0 }}>
        {challenge.code && <output className="device-sign-in-code" aria-live="polite" dir="ltr">{challenge.code}</output>}
        {deviceSignIn.image && challenge.qrUrl && (
          <p style={{ margin: 0 }}><bdi>{t('library:deviceSignInQrScan', { host: new URL(challenge.qrUrl).hostname })}</bdi></p>
        )}
        {(!challenge.qrUrl || challenge.verificationUrl) && <p style={{ margin: 0 }}>{challenge.verificationUrl
          ? t('library:deviceSignInOnline', { address: challenge.verificationUrl }) : t('library:deviceSignInLocal')}</p>}
        <p role="status" style={{ margin: 0 }}>{t('library:deviceSignInPending')}</p>
      </div>
    </div>
    <button type="button" className="secondary" autoFocus onClick={deviceSignIn.cancel}>{t('common:cancel')}</button>
  </section>;
  const connectForm = !enabledPlugins.length ? <div>
    <p>{t('library:noEnabledPlugins')}</p>
    {!pluginsPanelOpen && plugins.filter(plugin => !plugin.directDiscovery).map(plugin => <button key={plugin.id} type="button" className="secondary"
      disabled={busy} onClick={() => togglePlugin(plugin.id, true)}>{plugin.name}</button>)}
  </div> : <ServerLogin key={JSON.stringify([renewing?.slotId, enabledPlugins.map(p => p.id)])}
    plugins={enabledPlugins} locale={locale} renewing={renewing} adding={!!connection?.adding} busy={busy}
    hosted={connection?.hosted}
    openGuide={(id, button) => { guideTrigger.current = button; setGuide({ id }); }}
    challenge={assistance.active ? <ConnectionSteps flow={assistance} locale={locale} /> : codePanel}
    assist={input => {
      const active = source.current;
      if (!active) return;
      assistance.begin({
        beginConnectionFlow: request => active.call('beginConnectionFlow', request),
        submitConnectionFlow: (id, revision, values) => active.call('submitConnectionFlow', id, revision, values),
        cancelConnectionFlow: id => active.call('cancelConnectionFlow', id),
      }, input);
    }}
    error={error} clearError={() => setError(undefined)}
    allowCode={!renewing?.isApiKeyAdmin && !(renewing && profile.enabled(renewing.slotId))}
    detect={(url, signal, pluginId) => source.current!.detectSource(url, enabledPlugins, signal, pluginId)} connect={connectSource} />;

  const compactEpisodeNav = useCompactEpisodeNav();
  const nextButton = !playlist && canAdvance && !(playing && group) && <NextEpisodeButton compact={compactEpisodeNav}
    title={nextEpisodeTitle} busy={busy} onNext={() => advance(undefined, playing)} />;
  const seasons = useMemo(() => series ? detailSeasons(series, episodes) : [], [series, episodes]);
  const detail = !!movie || !!series || !!metadataOnlyItem;
  const loading = !restored || !error && (!theme.loaded || !localePrefs.uiLocale.loaded);
  useBackAction('detail', keepLibrary && !loading && foreground && busy && !detail && detailRead.current
    ? interruptDetailRead : undefined);
  if (!keepLibrary) return null;
  if (loading) {
    return <section className="server-library start-shell" aria-busy="true">
      <div className="mm-launch" role="status">MediaManager</div>
    </section>;
  }
  const missingSources = activeMergedEntry?.unavailableSources;
  function retrySources() {
    if (!activeMergedEntry) return;
    if (metadataOnlyItem) openDiscovery(metadataOnlyItem);
    // Keep an open player, edition and episode in place. A recovered
    // higher-ranked copy becomes a choice, not a forced source switch.
    else readDetail((active, signal) => active.call('resolveMergedEntry', activeMergedEntry, signal), setActiveMergedEntry);
  }
  const detailVisible = detail && !downloadSlot;
  const expanded = foreground && musicOpen && !adminSlot && musicSlots.length > 0 && !musicPriority.occupied;
  const panel = foreground && secondary();
  // Browsing downloads uses the same shell from a detail, a card or the home bar.
  const subpage = connected && !detailVisible && !adminSlot && !book && !localResult && !receiverSlot
    ? expanded ? 'music' : !panel ? undefined : downloadSlot ? 'downloads' : liveOpen ? 'live' : folders.slot ? 'folders' : 'photos'
    : undefined;
  const covered = !foreground || !subpage && (expanded || !!panel);
  function withMusic(page: ReactNode) {
    return <><BackScope active={foreground}>
      <ForegroundPlayback.Provider value={musicPriority.claim}>
        <div hidden={covered} inert={covered} style={covered ? undefined : { display: 'contents' }}>
          <VideoPreferences.Provider value={videoPrefs}>{page}</VideoPreferences.Provider>
        </div>
        <div hidden={!panel || expanded} inert={expanded} className={subpage ? 'home-body' : undefined}
          style={panel && !expanded && !subpage ? { display: 'contents' } : undefined}>{panel}</div>
        {syncApi && origin && groupSlot && sync.room && <Suspense fallback={sync.visible ? <p role="status">{t('library:loading')}</p> : null}>
          <LibrarySyncPlay key={groupSlot.slotId} slot={groupSlot} source={origin} playback={playback} occupied={!foreground || playing || liveOpen || !!downloadSlotId || !!receiverSlot}
            seed={movie?.slotId === groupSlot.slotId && !movie.missing ? movie : undefined} close={sync.hide}
            visible={foreground && sync.visible} api={syncApi} room={sync.room} />
        </Suspense>}
      </ForegroundPlayback.Provider>
      {foreground && source.current && musicSlots.length > 0 && <Suspense fallback={musicOpen ? <p role="status">{t('library:loading')}</p> : null}>
        <LibraryMusic key={JSON.stringify(locks.locked)} lists={lists} target={musicTarget} consumed={() => setMusicTarget(undefined)} source={source.current} slots={musicSlots} currentSlot={activeSlotId} playback={playback}
          expanded={musicOpen && !adminSlot} expand={setMusicOpen} occupied={musicPriority.occupied} formatTime={locales.formatTime}
          editMetadata={editMetadata} editing={musicOpen && !!adminEntry} />
      </Suspense>}
      {foreground && lists.route && lists.account && source.current && !sourcesOpen &&
        (lists.route.itemIds || !expanded && !book && !movie && !series && !photosOpen && !liveOpen && !downloadSlotId && !adminSlot && !sync.visible) &&
        <LibraryPlaylists key={JSON.stringify([lists.route.slot, lists.route.id, lists.route.collection, lists.route.itemIds, lists.account.model.revision])}
          account={lists.account} client={source.current.playlists} devices={source.current.devices} navigation={lists} route={lists.route}
          busy={busy} videoPlayback={!group} problem={error ? t(error) : undefined} open={entry => openCard(entry, 'open', null)} />}
    </BackScope>
    {shell.workspaceMenu && createPortal(<ScopeMenu {...capsuleProps} {...shell.workspaceMenu}
      inStartHub={false} activeSlotId={undefined} mergedMode={false}
      onStartHub={connected ? capsuleProps.onStartHub : showStart}
      onAddSource={addSource} />, document.body)}
    {ordering && createPortal(<SourceOrder slots={slots} preferred={preferredSlotId} busy={busy}
      error={error && t(error)} move={reorderSlot} close={() => setOrdering(false)} />, document.body)}
    </>;
  }
  function secondary() {
    if (receiverSlot && origin) return <VideoPreferences.Provider value={videoPrefs}>
      <LibraryReceiver key={receiverSlot.slotId} source={origin} slotId={receiverSlot.slotId} playback={playback}
        name={home.sourceName(receiverSlot)} close={() => setReceiverId(undefined)} />
    </VideoPreferences.Provider>;
    const editor = adminSlot && source.current && (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryAdmin revision={adminRevisions.get(adminSlot.slotId)} key={adminKey} slot={adminSlot} entry={adminEntry}
        guide={enabledPlugins.find(plugin => plugin.id === adminSlot.pluginId)?.connectionGuide}
        source={source.current} locale={locale} close={removed => {
          setAdminSlotId(undefined);
          if (!adminEntry || adminEntry.account) return;
          if (removed !== undefined) {
            returnHome();
            setStandaloneSearch(false);
            setNotice(removed);
            home.refresh();
            return;
          }
          // A discarded draft can still have a newer server value after a conflict.
          const id = adminSlot.slotId;
          setInvalidated(previous => new Map(previous).set(id, { cardsOnly: false }));
          if (movie?.slotId === id) void run(active => refreshEditedVideo(movie, active.video.details),
            value => setMovie(current => current === movie ? value : current));
        }} />
    </Suspense>);

    if (editor && !(photosOpen && adminEntry && photoSlots.length)) return editor;
    if (localResult && source.current && downloadSlots.some(slot => slot.slotId === localResult.item.slotId)) return <OfflinePlayback
      {...localResult} playback={playback} source={source.current} back={() => setLocalResult(undefined)} />;
    if (downloadSlot && source.current) return (<LibraryDownloads playback={playback} key={downloadSlot.slotId} source={source.current}
      settings={home.accounts.find(row => row.slot.slotId === downloadSlot.slotId)?.model.settings}
      slots={downloadSlots} slot={downloadSlot} choose={setDownloadSlotId} target={downloadTarget}
      repair={saveOffline} starting={downloadStart?.item.slotId === downloadSlot.slotId && !downloadStart.failed}
      startFailed={downloadStart?.failed && downloadStart.item.slotId === downloadSlot.slotId
        ? { item: downloadStart.item, reason: downloadStart.failed, retry: () =>
          downloadStart.failed === 'download-changed' ? setDownloadStart(undefined) : saveOffline(downloadStart.item) } : undefined}
      close={closeDownloads} />);

    if (book && source.current) return (<section className="server-library">
      <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
        <BookReader key={book.readingId} book={book} source={source.current} release={release}
          back={() => setBook(current => current === book ? undefined : current)} />
      </Suspense>
    </section>);

    if (liveOpen && source.current && liveSlots.length) return (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryLiveTv source={source.current} playback={playback} slots={liveSlots} currentSlot={liveTarget?.slot.slotId ?? activeSlotId}
        recordingRevisions={recordingRevisions} foreground={foreground && visible}
        guideSettings={id => home.accounts.find(row => row.slot.slotId === id)?.model.settings}
        target={liveTarget?.card} locale={locales.formatLocale} hourCycle={locales.hourCycle} close={() => { setLiveTarget(undefined); setLiveOpen(false); }} />
    </Suspense>);
    if (folders.slot && !detail) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryFiles files={folders} />
    </Suspense>;
    if (photosOpen && source.current && photoSlots.length) return (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryPhotos source={source.current} slots={photoSlots} currentSlot={activeSlotId} close={() => setPhotosOpen(false)}
        editMetadata={editMetadata} editor={editor} />
    </Suspense>);
    return null;
  }
  function navigate(action: () => void) {
    return () => {
      leaveSubpage();
      setStartHubOpen(false);
      action();
    };
  }
  const openMusic = musicSlots.length ? navigate(() => setMusicOpen(true)) : undefined;
  const openPhotos = photoSlots.length ? navigate(() => setPhotosOpen(true)) : undefined;
  const openFolders = !groupPlaying && fileSlots.length ? (id?: string) => {
    if (folders.slot && !id) return;
    leaveSubpage(); setStartHubOpen(false); folders.select(id ?? activeSlotId);
  } : undefined;
  const openBooks = readerSlots.length ? navigate(() => browseBooks(bookSearch)) : undefined;
  const openLive = !groupPlaying && liveSlots.length ? navigate(() => setLiveOpen(true)) : undefined;
  const selectedSection = subpage ?? section;
  const videoSections = (catalogAvailable || discovery) && <>
    <button aria-current={selectedSection === 'movies' ? 'page' : undefined} disabled={busy} aria-label={t('library:allMovies')}
      onClick={navigate(() => browseMovies(search, 0, false))}><Icon name="film" size={17} />{t(discovery ? 'library:movies' : 'library:allMovies')}</button>
    {hasPersonalFeed && <button aria-current={selectedSection === 'resume' ? 'page' : undefined} disabled={busy}
      onClick={navigate(() => browseMovies(search, 0, true))}><Icon name="history" size={17} />{t('library:continueWatching')}</button>}
    <button aria-current={selectedSection === 'shows' ? 'page' : undefined} disabled={busy}
      onClick={navigate(() => browseShows(seriesSearch, 0))}><Icon name="tv" size={17} />{t('library:shows')}</button>
    {hasPersonalFeed && <button aria-current={selectedSection === 'nextUp' ? 'page' : undefined} disabled={busy}
      onClick={navigate(() => browseNextUp(0))}><Icon name="next" size={17} />{t('library:nextUp')}</button>}
  </>;
  const discoveryNavigation = discovery ? <>
    <button aria-current={section === 'home' && !startHubOpen ? 'page' : undefined} disabled={busy}
      onClick={returnHome}><Icon name="home" size={18} />{t('home:home')}</button>
    {videoSections}
  </> : undefined;
  const tools = <div className="library-nav">
    {videoSections}
    {accountChoices(home.accounts.filter(row => row.model.playlists).map(row => row.slot)).map(({ value, label }) =>
      <button key={value} disabled={busy} onClick={navigate(() => lists.push({ slot: value }))}>
        <Icon name="list-tree" size={17} />{t('catalog:playlistTitle')}{mergedMode && ' · ' + label}</button>)}
    {accountChoices(home.accounts.filter(row => row.model.collectionEditing).map(row => row.slot)).map(({ value, label }) =>
      <button key={value} disabled={busy} onClick={navigate(() => lists.push({ slot: value, collection: true }))}>
        <Icon name="layers" size={17} />{t('catalog:collections')}{mergedMode && ' · ' + label}</button>)}
    {openBooks && <button aria-current={selectedSection === 'books' ? 'page' : undefined} disabled={busy} onClick={openBooks}><Icon name="book-open" size={17} />{t('library:books')}</button>}
    {openPhotos && <button aria-current={subpage === 'photos' ? 'page' : undefined} disabled={busy} onClick={openPhotos}><Icon name="photo" size={17} />{t('player:photos')}</button>}
    {openMusic && <button aria-current={subpage === 'music' ? 'page' : undefined} disabled={busy} onClick={openMusic}><Icon name="music" size={17} />{t('library:music')}</button>}
  </div>;
  const season = seasons.find(row => row.id === seasonId);
  const seasonAction = series && !movie && detailSlot && isPersonalMediaSlot(detailSlot)
    ? seasonPlayedAction(series, season?.id) : undefined;
  const discoveryArt = !movie && !series ? metadataOnlyItem?.discoveryDetail : undefined;
  const seasonRows = season?.rows ?? episodes;
  const visibleEpisodes = season && hidePlayed ? seasonRows?.filter(entry => !entry.played) : seasonRows;
  const detailDepth = detailSteps({ movie, series, seasonId }) + trail.reduce((sum, item) => sum + detailSteps(item), 0);
  const hasParent = movie?.type === 'episode' && !!(movie.seriesId || series);
  const returnToList = !series && !trail.length && lists.route?.id && !lists.route.itemIds ? lists.route : undefined;
  const rootLabel = t(trail.length || folders.slot || section === 'home' ? 'library:musicBack' : section === 'nextUp' ? 'library:backToNextUp'
    : section === 'resume' ? 'library:continueWatching' : section === 'shows' ? 'library:backToShows' : 'library:back');
  const movieParent = hasParent ? seasonLabel(season?.number ?? movie.seasonNumber, season?.name) : rootLabel;
  const seriesParent = season && series ? series.title : rootLabel;
  const seriesName = hasParent ? series?.title ?? movie.seriesName : undefined;
  const episodeContext = movie?.type === 'episode' ? formatEpisodeTag(movie, !hasParent) : '';
  const inHome = section === 'home' && hasPlayableSlot;
  const browsing = !subpage && !inHome && !startHubOpen && !!mediaSlots.length;
  const downloads = !groupPlaying && downloadSlots.length ? (target?: DownloadTarget) => {
    if (target) { showDownloads(target); return; }
    if (downloadSlot) { window.scrollTo(0, 0); return; }
    navigate(() => setDownloadSlotId((downloadSlots.find(slot => slot.slotId === activeSlotId) ?? downloadSlots[0])!.slotId))();
  } : undefined;
  const sharedCardActions = { busy, lists, openCard, editMetadata, merged: mergedMode, download: downloads, sourceName: home.sourceName,
    showSourceBadges: home.sourceBadges.loaded && home.sourceBadges.value === 'true' };
  const feedActions: CatalogActions | null = source.current && {
    ...sharedCardActions, source: source.current,
    refresh() {
      home.refreshCards();
      if (scopedSlotId) setInvalidated(previous => new Map(previous).set(scopedSlotId, {
        cardsOnly: previous.get(scopedSlotId)?.cardsOnly !== false,
      }));
    },
  };
  function videoCard(item: LibraryPage['entries'][number] | LibraryNextUpPage['entries'][number], merged?: MergedCatalogEntry) {
    const slot = merged ? slots.find(slot => slot.slotId === merged.targetSlotId) : activeSlot;
    if (!slot || !feedActions) return null;
    // Older catalog providers only return basic metadata. Keep actions opt-in.
    const kind = section === 'shows' ? 'series' : section === 'nextUp' || 'seriesName' in item ? 'episode' : 'movie';
    const card: SourceMediaCard = { kind, playable: false, ...item };
    const landscape = section === 'resume' || section === 'nextUp';
    return <CardButton key={merged?.key ?? card.id} entry={{ slot, card, merged }} actions={feedActions}
      shape={landscape ? 'landscape' : 'poster'} resume={section === 'resume'} />;
  }
  function browseResults() {
    const books = section === 'books', shows = section === 'shows', episodes = section === 'nextUp', resume = section === 'resume';
    const merged = showMergedList ? mergedPage : undefined;
    const videos = shows ? seriesPage : episodes ? nextUpPage : page;
    const current = books ? bookPage : merged ?? videos;
    if (!current) return null;
    const shelf = books && readerSlots.find(slot => slot.slotId === bookPage?.slotId);
    const next = 'nextOffset' in current ? current.nextOffset : current.next;
    const label = books ? t('library:loadMoreBooks') : shows ? t('library:loadMoreShows') :
      episodes ? t('library:loadMoreNextUp') : resume ? t('home:more') : t('library:loadMore');
    function load() {
      if (next == null) return;
      if (books) browseBooks(bookSearch, next, bookPage?.slotId);
      else if (shows) browseShows(seriesSearch, next);
      else if (episodes) browseNextUp(next);
      else browseMovies(search, next, resume);
    }
    const query = books ? bookSearch : shows ? seriesSearch : episodes || resume ? '' : search;
    const warnings = merged?.warnings.length ? t('library:sourceUnavailable', { names: merged.warnings.join(', ') }) : undefined;
    const failedPage = paging?.action === 'more' && !!paging.issue;
    const issue = paging?.issue ? t(paging.issue) : merged?.retryCursor && warnings;
    const empty = !query && !warnings && <EmptyState icon={books ? 'book-open' : shows || episodes ? 'tv' : resume ? 'history' : 'film'}
      title={t(books ? 'library:noBooks' : shows ? 'library:noShows' : episodes ? 'library:noNextUp' : resume ? 'library:noResume' : 'library:empty')} />;
    return <>
      {warnings && !merged?.retryCursor && <p role="status">{warnings}</p>}
      <BrowseGrid busy={busy} heading={listHeading} landscape={resume || episodes} empty={empty}
        failure={issue ? { message: issue, pending: busy && paging?.action === (failedPage ? 'more' : 'retry'),
          retry: failedPage ? load : () => browseMerged(shows ? 'series' : 'movie', query, 'retry') } : undefined}
        more={next == null || failedPage ? undefined : { label, load, pending: busy && paging?.action === 'more' }}>
        {books ? shelf && feedActions && bookPage?.entries.map(entry => <CardButton key={entry.id}
          entry={{ slot: shelf, card: { ...entry, kind: 'book', playable: false } }} actions={feedActions} shape="poster" />)
        : merged ? merged.entries.map(entry => entry.mediaCard
          ? videoCard({ ...entry.mediaCard, title: entry.title, titleLanguage: entry.titleLanguage,
              posterUrl: entry.posterUrl, year: entry.year }, entry)
          : <DiscoveryCard key={entry.key} entry={entry} sources={mergedMode && hasMultipleSlots ? home.sourceName : undefined}
            showBadge={home.sourceBadges.loaded && home.sourceBadges.value === 'true'} busy={busy} open={openDiscovery} />
        ) : videos?.entries.map(entry => videoCard(entry))}
      </BrowseGrid>
    </>;
  }
  const browsePage = <>
    {discovery && discoveryOrder.loaded && seriesOrder.loaded && source.current &&
      <RetainedPage className="home-body discovery-view" active={browsing && section === 'home'} key={discoverySlotId ?? 'discovery'}>
        <h1 className="sr-only">{t('home:home')}</h1>
        {(discoveryOrder.failed || seriesOrder.failed) && <p role="alert">{t('common:preferenceError')}</p>}
        <DiscoveryHome key={JSON.stringify([home.key, localePrefs.metadataLocale.value])} slotId={discoverySlotId} source={source.current} busy={busy} open={openDiscovery}
          revision={catalogRevision} orders={{ movie: discoveryOrder.value, series: seriesOrder.value }}
          browse={(domain, query) => {
            if (domain === 'movie') { setDraft(query); browseMovies(query, 0, false); }
            else { setSeriesDraft(query); browseShows(query, 0); }
          }} />
      </RetainedPage>}
    {section !== 'home' && <RetainedPage key={section} className="home-body discovery-view" active={browsing}>
      <LibraryHeading catalog="browse" title={t(headingKey)} heading={listHeading} action={{ run: returnHome }} />
      {discovery && (discoveryOrder.failed || seriesOrder.failed) && <p role="alert">{t('common:preferenceError')}</p>}
      {!discovery && section !== 'books' && <CatalogTabs selected={section} label={t('home:library')}>{videoSections}</CatalogTabs>}
      {section === 'movies' && <BrowseSearch label={t('library:searchMovies')} busy={busy} failed={!!error} cancelPending={cancelListing}
        empty={noVideoResults ? t('library:empty') : undefined}
        draft={draft} change={setDraft} query={search} search={text => browseMovies(text, 0, false)} />}
      {section === 'shows' && <BrowseSearch label={t('library:searchShows')} busy={busy} failed={!!error} cancelPending={cancelListing}
        empty={noVideoResults ? t('library:noShows') : undefined}
        draft={seriesDraft} change={setSeriesDraft} query={seriesSearch} search={text => browseShows(text, 0)} />}
      {discovery && (section === 'movies' && !search || section === 'shows' && !seriesSearch) &&
        <DiscoveryOrder series={section === 'shows'} order={(section === 'movies' ? discoveryOrder : seriesOrder).value} busy={busy} select={order => {
          (section === 'movies' ? discoveryOrder : seriesOrder).update(order);
          if (section === 'movies') browseMovies('', 0, false, activeSlotId, mergedMode, order);
          else browseShows('', 0, activeSlotId, mergedMode, order);
        }} />}
      {section === 'books' && bookPage && <>
        {readerSlots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={bookPage.slotId} disabled={busy}
          choices={accountChoices(readerSlots, locales.formatLocale)}
          onChange={slotId => browseBooks(bookSearch, 0, slotId)} />}
        <BrowseSearch label={t('library:searchBooks')} busy={busy} failed={!!error} draft={bookDraft} change={setBookDraft} cancelPending={cancelListing}
          empty={!bookPage.entries.length ? t('library:noBooks') : undefined}
          query={bookSearch} search={text => browseBooks(text, 0, bookPage.slotId)} />
      </>}
      {browseResults()}
    </RetainedPage>}
  </>;
  const scopeName = sourceLabels(mediaSlots, locales.formatLocale)[mediaSlots.findIndex(slot => slot.slotId === activeSlotId)];
  const review = removal && sourceRemovalReview(removal, slots, locales.formatLocale);
  const discoveryLinks = plugins.flatMap<DiscoveryLink>(plugin => {
    if (!plugin.directDiscovery || !(plugin.enabled || plugin.onDemand)) return [];
    const catalogs = slots.filter(slot => slot.pluginId === plugin.id);
    if (!catalogs.length) return [{ id: plugin.id, name: plugin.name, active: false, open: () => openCatalog(plugin.id) }];
    // Configured catalogs participate in the same persisted order. Splitting
    // them into a second section would leave gaps in the displayed ranks.
    if (slots.length > 1) return [];
    return catalogs.map(slot => ({
      id: slot.slotId, name: slot.serverName, active: slot.slotId === discoverySlotId,
      open: () => selectCapsuleScope(slot.slotId),
    }));
  });
  const capsuleProps: ScopeCapsuleProps = {
    discoveryLinks,
    scopeLabel: startHubOpen ? t('home:start') : mergedMode ? t('library:allSources') : (scopeName ?? activeSlot?.serverName ?? accountLabel ?? t('home:start')),
    inStartHub: startHubOpen,
    slots,
    activeSlotId,
    preferredSlotId,
    mergedMode,
    onNavigate: subpage ? leaveSubpage : undefined,
    onStartHub: () => { if (detail) returnHome(); setStartHubOpen(true); },
    onLocalMedia: files,
    onSelectScope: selectCapsuleScope,
    onOrderSources: () => { setError(undefined); setOrdering(true); },
    onAddSource: addSource,
  };
  function openSettings() { setSourcesOpen(true); resetForm(); }
  function showStart() {
    if (busy) return;
    setStandaloneSearch(false);
    resetForm();
    window.scrollTo(0, 0);
  }
  const atStart = !standaloneSearch;
  const connectionTitle = t(assistance.active ? 'library:connect' : pluginsPanelOpen ? 'library:installedPlugins'
    : renewing ? 'home:reconnect' : 'library:addSource');
  function closeConnection() {
    if (guide) { leaveGuide(); return; }
    if (assistance.active) { leaveConnectionStep(assistance); return; }
    if (challenge) { deviceSignIn.cancel(); return; }
    if (pluginsPanelOpen) { setPluginsPanelOpen(false); return; }
    if (busy) return;
    resetForm();
  }
  return withMusic(<section className={'server-library' + (connected && !covered ? ' catalog-shell' : !connected ? ' start-shell' : '')} data-subpage={subpage} aria-busy={busy}>
    {!connected && <div className={atStart ? 'mm-start-hub' : 'mm-start-page'}
      aria-hidden={connecting || sourcesOpen || undefined} inert={connecting || sourcesOpen}>
      <header className="mm-topbar start-bar">
        <BrandScopeCapsule scopeLabel={t('home:start')} inStartHub={atStart} onStartHub={showStart} discoveryLinks={discoveryLinks}
          onLocalMedia={files} onAddSource={!busy && atStart ? addSource : undefined} />
        <nav aria-label={t('home:navigation')} onKeyDown={moveAlongRow}>
          {files && !atStart && (
            <button className="mm-pill-btn" aria-label={t('player:localPlayback')} title={t('player:localPlayback')} onClick={files}>
              <Icon name="play" size={16} />
              <span>{shell.activeLocalLabel || t('player:localPlayback')}</span>
            </button>
          )}
          {canSearchHere && <button className="mm-pill-btn" aria-current={standaloneSearch ? 'page' : undefined}
            aria-label={t('library:search')} title={t('library:search')} onClick={() => standaloneSearch
              ? selectLibraryQuery(document.querySelector<HTMLInputElement>('.catalog-search input')) : setStandaloneSearch(true)}>
            <Icon name="search" size={17} /><span>{t('library:search')}</span></button>}
        </nav>
        <div className="mm-topbar-end">
          {source.current && <AppSettingsButton disabled={busy} open={openSettings} />}
        </div>
      </header>
      {standaloneSearch && source.current ?
        <CatalogScreen route={{ type: 'search' }} home={home} pinned={false} foreground={foreground}
          back={() => setStandaloneSearch(false)} actions={{ localItems, source: source.current, openCard, editMetadata, busy,
            merged: false, refresh: home.refreshCards, sourceName: home.sourceName }} />
      : <>
        <StartHubView
          connected={false}
          discoveryLinks={discoveryLinks}
          products={enabledPlugins.flatMap(plugin => plugin.serverProbe?.names.slice(0, 1) ?? [])}
          localItems={localItems}
          busy={busy && !connecting}
          slots={slots}
          preferredSlotId={preferredSlotId}
          pluginsPanel={!connecting && pluginsPanelOpen ? pluginTogglePanel : undefined}
          onConnect={addSource}
          onTogglePlugins={() => setPluginsPanelOpen(open => !open)}
          onSelectScope={selectCapsuleScope}
          onLocalMedia={files}
        />
      </>}
    </div>}
    {connected && <>
      {source.current && <div inert={detailVisible} aria-hidden={detailVisible || undefined}>
        <LibraryHomeScreen key={mergedMode ? 'merged' : activeSlotId} covered={covered || !!subpage} subpage={subpage} detailOpen={detailVisible || !!creditSlot} roomStatus={roomStatus} {...sharedCardActions} home={home} source={source.current} active={inHome && !startHubOpen && !subpage} tools={tools}
          capsule={capsuleProps} discoveryNavigation={discoveryNavigation} folders={openFolders}
          directories={fileSlots.filter(slot => isDirectoryOnly(slot) && (mergedMode || activeSlotId === slot.slotId))}
          onOpenFeed={feed => {
            setStartHubOpen(false);
            if (feed === 'resume' && hasPersonalFeed) browseMovies('', 0, true);
            else if (feed === 'nextUp' && hasPersonalFeed) browseNextUp(0);
            else if (feed === 'movies' && mediaSlots.length) browseMovies('', 0, false);
            else if (feed === 'shows' && mediaSlots.length) browseShows('', 0);
            else if (feed === 'music') openMusic?.();
            else if (feed === 'books') openBooks?.();
            else if (feed === 'photos') openPhotos?.();
          }}
          canOpenFeeds={{
            resume: hasPersonalFeed && mediaSlots.length > 0,
            nextUp: hasPersonalFeed && mediaSlots.length > 0,
            movies: catalogAvailable,
            shows: catalogAvailable,
            music: musicSlots.length > 0,
            books: readerSlots.length > 0,
            photos: photoSlots.length > 0,
          }}
          files={files} localItems={localItems} offline={downloads ? { slots: downloadSlots.map(slot => slot.slotId),
            open: entry => void run(active => openOfflineFile(active, entry), setLocalResult) } : undefined}
          live={openLive}
          reconnect={slot => profile.isLocked(slot.slotId) ? profile.open(slot) : reauthenticate(slot)} retry={() => void run(async active => {
            await active.call('restorePersistedState'); return active.call('connectionOverview');
          }, list => { applyOverview(list); home.refresh(); })}
          manage={id => { setStartHubOpen(false); setAdminSlotId(id); }} profile={accountLabel ?? ''} count={slots.length} onHome={returnHome}
          sources={openSettings}>
            {error && browseRetry && !detail && !creditSlot && !sourcesOpen && !connecting && !catalogOptions &&
              <RetryNotice message={t(error)} retry={browseRetry} disabled={busy} />}
            {startHubOpen && !covered && (
              <div className="mm-start-hub">
                <StartHubView
                  connected
                  discoveryLinks={discoveryLinks}
                  products={enabledPlugins.flatMap(plugin => plugin.serverProbe?.names.slice(0, 1) ?? [])}
                  localItems={localItems}
                  busy={busy}
                  slots={slots}
                  activeSlotId={activeSlotId}
                  mergedMode={mergedMode}
                  preferredSlotId={preferredSlotId}
                  onConnect={capsuleProps.onAddSource!}
                  onOrderSources={capsuleProps.onOrderSources}
                  onSelectScope={selectCapsuleScope}
                  onLocalMedia={files}
                  onOpenLiveTv={openLive}
                  onOpenMusic={openMusic}
                  onOpenBooks={openBooks}
                  onOpenPhotos={openPhotos}
                  onOpenFolders={openFolders && (() => openFolders())}
                  onOpenDownloads={downloads && (() => downloads())}
                />
              </div>
            )}
          {browsePage}
        </LibraryHomeScreen>
      </div>}
      {!subpage && notice && <p role="status">{notice}</p>}
      {!covered && review && <Confirmation className="source-removal" title={review.title} onCancel={() => setRemoval(undefined)}
        action={{ label: review.action, danger: true, disabled: busy, run: confirmRemoval }}>
        {review.pluginName && <p>{review.pluginName}</p>}
        <p>{review.hint}</p>
        <ul>{review.accounts.map(({ value, label, index }) => <li key={value} aria-label={label}>
          <SourceSummary slot={slots[index]!} index={slots.length > 1 ? index : undefined} />
        </li>)}</ul>
      </Confirmation>}
      {!covered && prompt && <Modal title={t(prompt.title)} onCancel={prompt.close}>
        <form className="server-login" onSubmit={event => { event.preventDefault(); void prompt.submit(); }}>
          <strong dir="auto">{[prompt.slot.serverName, prompt.slot.username].filter(Boolean).join(' · ')}</strong>
          <p>{t(prompt.hint)}</p>
          {prompt.action !== 'disable' && <label>{t('library:profilePin')}
            <input autoFocus type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} required
              value={prompt.pin} disabled={prompt.busy} onChange={event => prompt.edit(event.target.value)} />
          </label>}
          {prompt.error && <p role="alert">{t(prompt.error)}</p>}
          <div className="library-detail-actions">
            <button type="submit" className="primary" disabled={!prompt.ready}>{t(prompt.title)}</button>
            <button type="button" className="secondary" disabled={prompt.busy} onClick={prompt.close}>{t('common:cancel')}</button>
            {prompt.action === 'unlock' && <button type="button" className="secondary" disabled={prompt.busy}
              onClick={() => { prompt.close(); reauthenticate({ ...prompt.slot, selectAfterSignIn: prompt.select }); }}>{t('library:profilePassword')}</button>}
          </div>
        </form>
      </Modal>}
      {!covered && !detail && creditSlot && credits && source.current && <WorksDialog source={source.current} slotId={credits.slotId}
        itemId={credits.id} visit={credits.visit} open={related} navigation={{
          busy, error: error && !sourcesOpen ? t(error) : undefined, clearError: () => setError(undefined),
          select: () => setCredits(undefined), remember: visit => setCredits({ ...credits, visit }),
        }} />}
      {!covered && detail && <DetailSheet suspended={!detailVisible} dismiss={dismissDetail} depth={detailDepth} name={movie?.title ?? series?.title ?? metadataOnlyItem?.title ?? ''} busy={busy}
        cancelRead={interruptDetailRead}
        sourceFailure={missingSources?.length ? { names: missingSources.map(source => source.label).join(', '), retry: retrySources } : undefined}
        error={error && !sourcesOpen ? t(error) : undefined} retry={detailRetry} clearError={() => { setError(undefined); setDetailRetry(undefined); }}
        item={movie ?? (metadataOnlyItem?.domain !== 'series' ? discoveryArt : undefined)}
        series={series ?? (metadataOnlyItem?.domain === 'series' ? discoveryArt : undefined)}
        season={season ?? discoveryArt?.seasons?.find(entry => entry.id === seasonId)}
        tools={roomStatus}>
      {metadataOnlyItem && !movie && source.current && <DiscoveryDetails entry={metadataOnlyItem} key={metadataOnlyItem.key}
        source={source.current} locale={locales.formatLocale} heading={title} seasonId={seasonId} select={setSeasonId} spoilerBlur={videoPrefs.spoilerBlur.value === 'true'}
        open={openDiscovery}
        label={t(trail.length || section === 'home' ? 'library:musicBack' : section === 'shows' ? 'library:backToShows' : 'library:back')}
        busy={busy} back={() => { if (!popRelated()) { setError(undefined); setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined); } }} />}
      {series && !movie && source.current && <article className="library-detail" key={JSON.stringify([series.slotId, series.id])}>
        <div className="library-detail-actions">
          {season ? <SeriesSeasonSplitNav
            seriesTitle={series.title}
            seasons={seasons}
            currentSeasonId={season.id}
            busy={busy}
            onBack={() => showSeries()}
            selectSeason={target => selectSeason(target.id)}
          /> : <button className="secondary detail-back" disabled={busy} title={seriesParent} onClick={() => {
            if (!popRelated()) dismissDetail();
          }}><Icon name="back" /><span>{seriesParent}</span></button>}
        </div>
        {season ? <>
          <SeasonHeading series={series} season={season} count={seasonRows?.length} heading={seriesTitle}>
            {seasonAction && <button className="detail-term episode-filter" type="button" disabled={busy}
              aria-pressed={seasonAction.played} aria-label={seasonAction.title} onClick={() => void run(async active => {
                await active.call('setPlayed', seasonAction.slotId, seasonAction.id, !seasonAction.played);
                return readSeries(active, series.id, seasonAction.slotId, { id: seasonAction.id }, activeMergedEntry);
              }, ({ show, season, list }) => { setSeries(show); setSeasonId(season); setEpisodes(list); home.refresh(); })}>
              <Icon name="check" size={16} />{seasonAction.label}
            </button>}
            {!!seasonRows?.length && <button className="detail-term episode-filter" type="button" aria-pressed={hidePlayed}
              onClick={() => setHidePlayed(value => !value)}>
              <Icon name="filter" size={16} />{t('library:hidePlayed')}
            </button>}
          </SeasonHeading>
          {playbackSource(series)}
        </> : <Summary item={series} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={seriesTitle} settings={display}>
          <div className="detail-controls">
            {detailActions(series)}
            <div className="detail-options">{playbackSource(series)}</div>
          </div>
        </Summary>}
        {series.missingEpisodeScope && <MissingEpisodes source={source.current} series={series} season={season}
          locale={locales.formatLocale} key={season?.id ?? ''} />}
        {season ? visibleEpisodes && (visibleEpisodes.length ? <ul className="episode-list">{visibleEpisodes.map(entry => <Episode
            key={entry.id} entry={entry} season={season.number} busy={busy}
            spoilerBlur={videoPrefs.spoilerBlur.value === 'true'}
            reveal={signal => source.current!.call('details', entry.id, undefined, series.slotId, true, undefined, signal)}
            open={() => {
              readDetail((active, signal) => active.call('details', entry.id, undefined, series.slotId, false, undefined, signal),
                value => { setMovie(value); setAutoplay(false); });
            }} />)}</ul> : <p role="status">{t(seasonRows?.length ? 'library:allPlayed' : 'library:noEpisodes')}</p>)
          : <>
            <Seasons title={series.title} poster={series.posterUrl} seasons={seasons} busy={busy} select={selectSeason} />
            <Related source={source.current} item={series} open={related} enabled={!!display} />
          </>}
      </article>}
      {movie && source.current && <article className="library-detail" key={movie.slotId + ':' + movie.id}>
        <div className="library-detail-actions" data-episode={hasParent || undefined}>
          <MovieBackNav label={returnToList ? [t('library:musicBack'), returnToList.title].filter(Boolean).join(' · ') : movieParent}
            hasParent={!returnToList && hasParent} playing={playing && !group}
            backToWork={episodeLink}
            current={movie}
            compact={compactEpisodeNav}
            page={episodePage}
            busy={busy}
            onBack={() => {
              if (returnToList) { void dismissDetail(); return; }
              if (hasParent) {
                if (!episodeLink || !popRelated()) openEpisodeParent(movie, 'season');
              } else if (!popRelated()) dismissDetail();
            }}
            selectSeason={target => openEpisodeParent(movie, 'season', target.id)}
          />
          {seriesName && <button type="button" className="secondary detail-series" disabled={busy}
            onClick={() => openEpisodeParent(movie, 'series')}><HoverTitle>{seriesName}</HoverTitle></button>}
          {hasParent && !playlist && !compactEpisodeNav ? <EpisodeSplitNextNav
            label={episodeContext || t('library:episodes')}
            current={movie}
            page={episodePage}
            busy={busy}
            selectEpisode={selection => advance(selection, playing)}
          >{nextButton}</EpisodeSplitNextNav> : nextButton}
        </div>
        <EditionPlayer key={editionKey} source={source.current} movie={movie} selection={tracks} settings={display} versionRecovery={versionMenu(true)}
          playbackAllowed={mayPlayDetail}
          seriesLogo={movie.type === 'episode' ? series?.logoUrl : undefined}
          receiverServer={!group && movie.slotId && detailSlot?.capabilities.includes('devicePlayback') ? home.sourceName(detailSlot) : undefined}
          onNext={playlist ? nextVideo && (() => playPlaylistVideo(nextVideo))
            : !group && movie.type === 'episode' && canAdvance ? () => advance() : undefined}
          nextLabel={playlist ? t('library:nextPlaylistVideo') : undefined}
          renderEpisodes={loadEpisodes ? close => <PlayerEpisodes current={movie} initial={episodePage} source={source.current!}
            busy={busy} spoilerBlur={videoPrefs.spoilerBlur.value === 'true'} select={selection => {
              close(selection.next.id === movie.id);
              if (selection.next.id !== movie.id) advance(selection);
            }} /> : undefined}
          onSyncPlay={openSyncPlay}
          release={release} disabled={busy || groupPlaying} playback={playback} autoplay={autoplay && !group} active={setPlaying} stopped={complete => {
            setAutoplay(false);
            if (complete && nextVideo) { playPlaylistVideo(nextVideo); return; }
            if (!playlist && complete && display?.autoplayNext && movie.type === 'episode' && (series || movie.seriesId)) { advance(); return; }
            setPlaylistPlayback(undefined);
            readDetail((active, signal) => active.call('details', movie.id, movie.versionId, movie.slotId, false, undefined, signal), value => {
              setMovie(value); home.refresh();
            }, { retry: false });
          }}>
          {(action, activeSource) => (
            <Summary item={movie} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={title} settings={display}
              context={hasParent ? compactEpisodeNav && formatEpisodeTag(movie) : episodeContext} playing={playing && !group}
              playback={{
                action,
                audioIndex: tracks.audio,
                icons: <div className="detail-icons">
                  {!playing && openSyncPlay && <IconButton className="secondary detail-action" icon="people"
                    label={group ? syncItemAction(movie).label : t('library:syncPlay')}
                    disabled={busy || !!group && !!(syncState?.pending || syncState?.awaiting)}
                    onClick={group ? () => void run(async () => { await release.current?.(); }, () => sync.enqueue(movie)) : openSyncPlay} />}
                  {!playing && !group && !movie.missing && movie.slotId && detailSlot?.capabilities.includes('devicePlayback') &&
                    <DevicePlayback key={'device:' + editionKey} controller={activeSource.devices} movie={movie} tracks={tracks}
                      resume={resumeAt(movie, display)} server={home.sourceName(detailSlot)} disabled={busy} />}
                  {download && <DownloadAction source={activeSource} active={detailVisible} target={download}
                    disabled={busy} save={() => fromDetail(() => saveOffline(download))}
                    manage={item => fromDetail(() => showDownloads(item))} />}
                  {detailActions(movie)}
                </div>,
                options: <div className="detail-options">
                  {playbackSource(movie)}
                  {mayPlayDetail && movie.versions.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
                    <legend>{t('library:version')}</legend>
                    {versionMenu(false)}
                  </fieldset>}
                  {mayPlayDetail && !playing && <TrackPicker movie={movie} value={tracks} change={patch => chooseTrack({ key: editionKey, selected: { ...manual, ...patch } })} disabled={busy} />}
                </div>,
              }}>
              {movie.spoilerHidden && <button className="secondary" disabled={busy} onClick={() => readDetail((active, signal) =>
                active.call('details', movie.id, movie.versionId, movie.slotId, true, undefined, signal), setMovie)}>{t('library:showSpoiler')}</button>}
            </Summary>
          )}
        </EditionPlayer>
        <Related source={source.current} item={movie} open={related} enabled={!!display && !movie.spoilerHidden} />
        <TechnicalInfo movie={movie} />
        {historyTarget && <LibraryWatchHistory key={JSON.stringify([movie.slotId, movie.id, movie.versionId, historyTarget])}
          movie={movie} source={source.current} target={historyTarget} />}
      </article>}
      </DetailSheet>}
    </>}
    {!covered && sourcesOpen && source.current && (
      <ClientSettingsModal
        theme={theme}
        capsule={connected ? capsuleProps : { scopeLabel: t('home:start'), inStartHub: atStart, onStartHub: showStart, onLocalMedia: files }}
        source={source.current}
        home={home}
        localePrefs={localePrefs}
        slots={slots}
        plugins={plugins}
        watchDestinations={watchDestinations}
        activeSlotId={activeSlotId}
        preferredSlotId={preferredSlotId}
        mergedMode={mergedMode}
        unavailable={unavailable}
        profile={profile}
        groupSlots={groupSlots}
        busy={busy}
        error={connecting ? undefined : error}
        playback={playback}
        onClose={() => { setSourcesOpen(false); resetForm(); }}
        onStartAddSource={addSource}
        onSignOut={() => setRemoval('all')}
        onChangeScope={changeScope}
        onOpenSyncPlay={slotId => { setSourcesOpen(false); sync.open(slotId); }}
        onReceive={group || sync.visible || playing || liveOpen || downloadSlotId || localResult ? undefined : slotId => {
          preparePlaybackAudio();
          setSourcesOpen(false);
          setMusicOpen(false);
          setReceiverId(slotId);
        }}
        onPreferSlot={prefer}
        onRenameSlot={(id, alias, done) => void run(async active => {
          await active.call('setServerAlias', id, alias);
          return active.call('connectionOverview');
        }, saved => { applyOverview(saved); done(); })}
        onReauthenticate={reauthenticate}
        onSetWatchDestinations={setWatchDestinations}
        onManageServer={slotId => setAdminSlotId(slotId)}
        onManageAccount={openAccount}
        onRemoveSlot={(slotId, discovery) => setRemoval({ kind: 'slot', slotId, discovery })}
        onTogglePlugin={togglePlugin}
        onConfigureCatalog={editCatalog}
      />
    )}
    {!covered && connecting && <ConnectionModal flow={assistance} title={guidePlugin?.name ?? connectionTitle} onCancel={closeConnection}
      navigation={{ icon: 'back', buttonRef: connectionBack, disabled: busy && !challenge && !pluginsPanelOpen,
        actions: !connection.adding && !guide && !challenge && !assistance.active && !pluginsPanelOpen && <button type="button" ref={pluginTrigger} className="secondary" disabled={busy}
          onClick={() => setPluginsPanelOpen(true)}>{t('library:managePlugins')}</button> }}>
        {pluginsPanelOpen && pluginTogglePanel}
        {guide && guidePlugin?.connectionGuide && <ConnectionGuide flow={assistance} guide={guidePlugin.connectionGuide} locale={locale}
          pluginId={guide.id} source={source.current ?? undefined}
          topicId={guide.topic} select={topic => setGuide({ id: guide.id, topic })} close={() => setGuide(undefined)} />}
        <div hidden={pluginsPanelOpen || !!guidePlugin?.connectionGuide}>{connectForm}</div>
        {!enabledPlugins.length && error && <p role="alert">{t(error)}</p>}
    </ConnectionModal>}
    {!covered && catalogOptions && <CatalogSettings plugin={catalogOptions.plugin} slotId={catalogOptions.slot?.slotId} locale={locale} busy={busy}
      error={error} clearError={() => setError(undefined)}
      close={() => { if (!busy) { setCatalogOptions(undefined); setError(undefined); } }}
      save={(values, reset) => openCatalog(catalogOptions.plugin.id, { values, reset, slotId: catalogOptions.slot?.slotId })} />}
    {!detail && !creditSlot && !connecting && !catalogOptions && catalog.pending}
    {error && !browseRetry && !detail && !creditSlot && !sourcesOpen && !connecting && !catalogOptions &&
      <p role="alert" className="error">{t(error)}</p>}
  </section>);
}
