import { accountChoices, sourceLabels } from '@mediamanager/app-state/accounts';
import { ServerLogin } from './server-login';
import { pluginLabel } from '@mediamanager/i18n';
import { BackScope, useBackAction } from '@mediamanager/app-state/back-stack';
import { useRoomSession, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { useListNavigation } from '@mediamanager/app-state/playlists';
import { LibraryPlaylists } from './library-playlists';
import { useLibraryHome, type CatalogCard, type ConnectionOverview } from '@mediamanager/app-state/home';
import { accessibleMediaSlots, isPersonalMediaSlot } from '@mediamanager/host-core';
import { useProfileLock, type ProfileRenewal } from '@mediamanager/app-state/profile-lock';
import { Icon } from './transport';
import { CatalogTabs, moveAlongRow } from './catalog-rail';
import { HoverTitle } from './hover-title';
import { BrowseCard } from './catalog-card';
import { IconButton } from './library-heading';
import { RetainedPage } from './retained-page';
import { Modal } from './modal';
import { SourceOrder } from './source-order';
import { DevicePlayback } from './device-playback';
import { episodeTitle, resumeAt } from '@mediamanager/app-state/video';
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
import { downloadableEdition, LibraryDownloads } from './library-downloads';
import { OfflinePlayback } from './offline-playback';
import type { DownloadItem } from './offline-media';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { detailSeasons, flatSeries, editionFor, hasWatchHistory, playbackSourceChoices, playbackEpisodes, resolveEpisodeSource, followingEpisode as nextPlayable, useVideoPreferences, type EpisodeContext, type Preselection } from '@mediamanager/app-state/video';
import { PlayerEpisodes } from './player-episodes';
import type { SourceMediaCard } from '@mediamanager/plugin-sdk';
import { DetailSheet, EditionPlayer, Episode, EpisodeSplitNextNav, formatEpisodeTag, SeasonHeading, seasonLabel, Seasons, SeasonSplitBackNav, SeriesSeasonSplitNav, Related, Summary, TechnicalInfo, TrackPicker, useCompactEpisodeNav } from './video-detail';
import { ClientSettingsModal } from './client-settings';
import { ChoiceMenu } from './selection-controls';
import { LibrarySearchFields, selectLibraryQuery } from './library-search';
import { EmptyState } from './empty-state';
import { CatalogSettings, InstalledPlugins } from './installed-plugins';
import { createPortal } from 'react-dom';
import { AppSettingsButton, BrandScopeCapsule, ScopeMenu, StartHubView, useShellActions, type DiscoveryLink, type ScopeCapsuleProps } from './shell-bar';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
type LibrarySection = 'home' | 'movies' | 'resume' | 'shows' | 'nextUp' | 'books';
const BookReader = lazy(() => import('./book-reader'));
const LibraryLiveTv = lazy(() => import('./library-live-tv'));
const LibraryPhotos = lazy(() => import('./library-photos').then(module => ({ default: module.LibraryPhotos })));
const LibraryAdmin = lazy(() => import('./library-admin'));
const LibraryMusic = lazy(() => import('./library-music'));
const LibrarySyncPlay = lazy(() => import('./library-sync-play'));

async function readSeries(worker: Source, id: string, slot?: string, requested?: { id?: string; number?: number }) {
  const show = await worker.call('seriesSeasons', id, slot);
  const flat = flatSeries(show);
  const all = flat ? await worker.call('seasonEpisodes', id, undefined, slot) : undefined;
  const seasons = detailSeasons(show, all);
  const season = requested && (seasons.find(row => row.id === requested.id) ??
    seasons.find(row => requested.number !== undefined && row.number === requested.number) ??
    (!requested.id && requested.number === undefined && seasons.length === 1 ? seasons[0] : undefined))?.id;
  const list = all ?? (season ? await worker.call('seasonEpisodes', id, season, slot) : undefined);
  return { show, season, list };
}

function detailSteps({ movie, series, seasonId }: { movie?: LibraryMovie; series?: LibrarySeries; seasonId?: string }) {
  if (movie?.type === 'episode' && (series || movie.seriesId)) return 3;
  return 1 + Number(!!seasonId) + Number(!!series && !!movie);
}

async function refreshVisiblePages<T>(
  read: (offset: number) => Promise<{ entries: readonly T[]; next: number | null }>,
  key: (entry: T) => string, rows: number, cancelled: () => boolean,
) {
  const entries = new Map<string, T>();
  let offset = 0;
  for (;;) {
    const page = await read(offset);
    for (const entry of page.entries) entries.set(key(entry), entry);
    if (cancelled() || page.next === null || page.next <= offset || entries.size >= rows) {
      return { entries: [...entries.values()], next: page.next };
    }
    offset = page.next;
  }
}

interface ServerLibraryProps {
  localItems?: readonly import('./search-sources').LocalSearchItem[];
  foreground?: boolean;
  retainForReader?: boolean;
  connectOnEntry?: boolean;
  openStartHub?: number;
  quickStart?: ReactNode;
  files?(): void;
  openSource?: () => Source;
  playback?: LibraryPlaybackBackend;
}

export function ServerLibrary(props: ServerLibraryProps = {}) {
  const [generation, reset] = useState(0);
  const suspend = useMemo(() => () => reset(value => value + 1), []);
  return <LibrarySession key={generation} {...props} suspend={suspend} />;
}

function LibrarySession({ openSource = openLibrarySource, playback, quickStart, files, localItems, connectOnEntry,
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
  const videoPrefs = useVideoPreferences(source.current, false);
  const locale = locales.uiLocale;
  const release = useRef<((continueEpisode?: boolean) => Promise<boolean>) | null>(null);
  const deviceSignIn = useDeviceSignIn();

  const [installedSources, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const plugins = useMemo(() => installedSources.map(plugin => ({ ...plugin, name: pluginLabel(plugin) })),
    [installedSources, locales.resolvedLanguage]);
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState(false);
  const [disablePlugin, setDisablePlugin] = useState<RegisteredSourcePluginInfo>();
  const [catalogOptions, setCatalogOptions] = useState<{ plugin: RegisteredSourcePluginInfo; slot?: ConnectionSlot }>();
  const [catalogRevision, setCatalogRevision] = useState(0);

  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [ordering, setOrdering] = useState(false);
  const [watchDestinations, setWatchDestinations] = useState<readonly WatchSyncDestination[]>([]);
  const [activeSlotId, setActiveSlotId] = useState<string | undefined>();
  const [mergedMode, setMergedMode] = useState(false);
  const [preferredSlotId, setPreferredSlotId] = useState<string>();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [locks, setLocks] = useState<Pick<ConnectionOverview, 'locked' | 'protectedSlots'>>({});
  const [renewing, setRenewing] = useState<ProfileRenewal>();
  const [notice, setNotice] = useState('');
  const [showForm, setShowForm] = useState(!!connectOnEntry || !quickStart);
  const pluginTrigger = useRef<HTMLButtonElement>(null);
  const connectionBack = useRef<HTMLButtonElement>(null);
  const pluginPage = useRef(false);
  const [revision, setRevision] = useState(0);
  const [autoplay, setAutoplay] = useState(false);
  const [addingSource, setAddingSource] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [startHubOpen, setStartHubOpen] = useState(false);
  const lastStartHubSignal = useRef(openStartHub ?? 0);
  useEffect(() => {
    if (!openStartHub || openStartHub === lastStartHubSignal.current) return;
    lastStartHubSignal.current = openStartHub;
    setLiveOpen(false);
    setPhotosOpen(false);
    setMusicOpen(false);
    setBook(undefined);
    setDownloadSlotId(undefined);
    setAdminSlotId(undefined);
    setSection('home');
    setStartHubOpen(true);
  }, [openStartHub]);
  const [standaloneSearch, setStandaloneSearch] = useState(false);
  const shell = useShellActions();
  const [adminSlotId, setAdminSlotId] = useState<string>();
  const [section, setSection] = useState<LibrarySection>('home');
  const [draft, setDraft] = useState(''), [search, setSearch] = useState('');
  const [seriesDraft, setSeriesDraft] = useState(''), [seriesSearch, setSeriesSearch] = useState('');
  const [bookDraft, setBookDraft] = useState(''), [bookSearch, setBookSearch] = useState('');
  const [bookPage, setBookPage] = useState<LibraryPage & { slotId: string }>();
  const [book, setBook] = useState<LibraryBook>();
  const [photosOpen, setPhotosOpen] = useState(false);
  const [canStoreDownloads, setCanStoreDownloads] = useState(false);
  const [downloadSlotId, setDownloadSlotId] = useState<string>();
  const [localResult, setLocalResult] = useState<{ item: DownloadItem; file?: File }>();
  const [failedDownloadSlot, setFailedDownloadSlot] = useState<string>();
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicTarget, setMusicTarget] = useState<CatalogCard>();
  const [liveTarget, setLiveTarget] = useState<CatalogCard>();
  const [musicOpen, setMusicOpen] = useState(false);
  const musicPriority = usePlaybackPriority();
  const [page, setPage] = useState<LibraryPage>();
  const [seriesPage, setSeriesPage] = useState<LibrarySeriesPage>();
  const [nextUpPage, setNextUpPage] = useState<LibraryNextUpPage>();
  const [mergedPage, setMergedPage] = useState<MergedBrowseResult>();
  const [activeMergedEntry, setActiveMergedEntry] = useState<MergedCatalogEntry>();
  const [metadataOnlyItem, setMetadataOnlyItem] = useState<MergedCatalogEntry>();
  const [series, setSeries] = useState<LibrarySeries>();
  const [seasonId, setSeasonId] = useState<string>();
  const [hidePlayed, setHidePlayed] = useState(false);
  useLayoutEffect(() => { setHidePlayed(false); }, [series?.slotId, series?.id, seasonId]);
  const [episodes, setEpisodes] = useState<readonly LibraryEpisode[]>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [playing, setPlaying] = useState(false);
  const [preselection, chooseTrack] = useState<{ key: string; selected: Preselection }>();
  const [trail, setTrail] = useState<{ movie?: LibraryMovie; series?: LibrarySeries; seasonId?: string;
    episodes?: readonly LibraryEpisode[]; merged?: MergedCatalogEntry; episodeLink?: boolean }[]>([]);
  const [busy, setBusy] = useState(true), [error, setError] = useState<LibraryMessage>();
  useLayoutEffect(() => {
    if (showForm && pluginsPanelOpen) connectionBack.current?.focus({ preventScroll: true });
    else if (pluginPage.current && !busy) pluginTrigger.current?.focus({ preventScroll: true });
    pluginPage.current = showForm && (pluginsPanelOpen || pluginPage.current && busy);
  }, [showForm, pluginsPanelOpen, busy]);
  const [restored, setRestored] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [invalidated, setInvalidated] = useState<ReadonlyMap<string, { cardsOnly: boolean }>>(() => new Map());
  const noticeRevision = useRef(0);
  const [adminRevisions, setAdminRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());

  const title = useRef<HTMLHeadingElement>(null), seriesTitle = useRef<HTMLHeadingElement>(null);
  // DetailSheet restores its own nested selections. Keep the original library card until the sheet closes.
  const libraryOpener = useRef<HTMLButtonElement | null>(null);
  const listing = useRef<AbortController>(undefined);
  const listHeading = useRef<HTMLHeadingElement>(null);

  const enabledPlugins = plugins.filter(plugin => plugin.enabled && !plugin.directDiscovery);
  const connected = slots.length > 0;
  // Keep the hub and its controls mounted under a local book, including before sign-in.
  const keepLibrary = foreground || retainForReader || connected || standaloneSearch || !!shell.workspaceMenu;
  const canSearchHere = !connected && !showForm && !busy &&
    (!!localItems?.length || !!shell.workspaces?.some(item => item.enabled && item.manifest.mediaLinks?.length));
  useEffect(() => {
    if (connected || showForm) setStandaloneSearch(false);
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
  }, [foreground, connected, showForm, canSearchHere, standaloneSearch]);
  useEffect(() => {
    if (foreground && connectOnEntry && !connected) setShowForm(true);
    if (!foreground) {
      setAutoplay(false);
      setMusicOpen(false);
    }
  }, [foreground, connectOnEntry]);
  const activeSlot = slots.find(slot => slot.slotId === activeSlotId) ?? slots.find(slot => slot.playable) ?? slots[0];
  const adminSlot = slots.find(slot => slot.slotId === adminSlotId && !unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin'));
  const origin = source.current;
  const syncApi = useMemo<SyncLibraryView | undefined>(() => origin ? ({
    open: origin.openGroup,
    details: (id, slotId) => origin.call('details', id, undefined, slotId),
    search: (term, offset, slotId, seriesId) => origin.call('searchSyncItems', slotId, term, offset, seriesId),
  }) : undefined, [origin]);
  const access = { slots, unavailable, locked: locks.locked };
  const accessible = accessibleMediaSlots(access);
  const sync = useRoomSession(syncApi, accessible.filter(slot => slot.capabilities.includes('syncPlay')));
  const { slot: groupSlot, available: groupSlots, state: syncState } = sync;
  const groupSlotId = sync.visible ? groupSlot?.slotId : undefined;
  const group = syncState?.group, groupPlaying = !!syncState?.playback;
  const groupLabel = group ? t('library:groupStatus', { name: group.name, count: group.participants.length })
    : sync.canRejoin ? t('library:groupRejoin') : syncState?.rejoinId ? t('library:groupDisconnected') : undefined;
  const roomStatus = !sync.visible && groupLabel && <button className="room-status" aria-label={groupLabel} disabled={syncState?.pending}
    onClick={sync.resume}><Icon name="people" /><bdi>{groupLabel}</bdi></button>;
  const accountLabel = activeSlot?.username || activeSlot?.serverName || null;
  const mediaSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const hasMultipleSlots = mediaSlots.length > 1;
  const home = useLibraryHome(source.current?.home, { slots, activeSlotId, preferredSlotId, merged: mergedMode, unavailable, locked: locks.locked },
    { locale, television: false }, String(revision), source.current, plugins);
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
    setLocalResult(value => downloads.some(slot => slot.slotId === value?.item.slotId) ? value : undefined);
    setLocks({ locked: saved.locked, protectedSlots: saved.protectedSlots });
    setSlots(saved.slots);
    setPreferredSlotId(saved.preferredSlotId);
    setUnavailable(saved.unavailable);
    setActiveSlotId(saved.activeSlotId);
    setMergedMode(saved.merged);
  }
  function returnHome() {
    // A pending search, clear or page fetch must not reopen a list the user has left.
    listing.current?.abort();
    setStartHubOpen(false);
    setTrail([]); setSection('home'); setMovie(undefined); setSeries(undefined); setBook(undefined);
    setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
    setPage(undefined); setMergedPage(undefined); setBookPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined);
    setSeasonId(undefined); setEpisodes(undefined); setAutoplay(false);
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch(''); setBookDraft(''); setBookSearch('');
    libraryOpener.current = null;
  }
  const discoverySlotId = !mergedMode && activeSlot && !activeSlot.playable && !activeSlot.isApiKeyAdmin ? activeSlot.slotId : undefined;
  const discovery = mediaSlots.length > 0 && (!!discoverySlotId || !mediaSlots.some(slot => slot.playable));
  const mergedView = (mergedMode || discovery) && (section === 'movies' || section === 'shows');
  const scopedSlotId = (section === 'books' ? bookPage?.slotId : section === 'shows' ? series?.slotId : undefined) ?? activeSlotId;
  const showId = series?.id;
  const visibleRows = (mergedView ? mergedPage : section === 'shows' ? seriesPage : section === 'books' ? bookPage
    : section === 'nextUp' ? nextUpPage : page)?.entries.length ?? 0;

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
          setRestored(true);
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
      if (notice.type === 'configuration-changed') {
        setRevision(value => value + 1);
        setAdminRevisions(previous => new Map(previous).set(notice.slotId, version));
        return;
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
      source.current?.close();
      source.current = null;
    };
  }, [openSource, keepLibrary]);

  useEffect(() => {
    const worker = source.current;
    if (!worker || !foreground || !visible || busy || movie || book || photosOpen || liveOpen || musicOpen || groupSlotId || downloadSlotId || metadataOnlyItem || !invalidated.size) return;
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
    let active = true;
    const cancelled = () => !active;
    const rowId = (entry: { id: string }) => entry.id;

    async function refresh() {
      if (!worker) return;
      if (showId) {
        const { show, season, list } = await readSeries(worker, showId, scopedSlotId, seasonId ? { id: seasonId } : undefined);
        if (active) { setSeries(show); setSeasonId(season); setEpisodes(list); }
      } else if (mergedView) {
        const domain = section === 'shows' ? 'series' : 'movie';
        const term = domain === 'series' ? seriesSearch : search;
        const order = discovery ? (domain === 'movie' ? discoveryOrder : seriesOrder).value : undefined;
        let result = await worker.call('browseMerged', domain, term, { discoverySlotId, discoveryOrder: order });
        while (active && result.cursor && result.entries.length < visibleRows) {
          result = await worker.call('browseMerged', domain, term, { discoverySlotId, discoveryOrder: order, cursor: result.cursor });
        }
        if (active) setMergedPage(result);
      } else if (section === 'books') {
        if (!scopedSlotId) return;
        const result = await refreshVisiblePages(offset => worker.call('browseBooks', bookSearch, offset, scopedSlotId), rowId, visibleRows, cancelled);
        if (active) setBookPage({ ...result, slotId: scopedSlotId });
      } else if (section === 'nextUp') {
        const result = await refreshVisiblePages(offset => worker.call('nextUp', offset, scopedSlotId), rowId, visibleRows, cancelled);
        if (active) setNextUpPage(result);
      } else if (section === 'shows') {
        const result = await refreshVisiblePages(offset => worker.call('browseSeries', seriesSearch, offset, scopedSlotId), rowId, visibleRows, cancelled);
        if (active) setSeriesPage(result);
      } else {
        const query = section === 'resume' ? '' : search;
        const result = await refreshVisiblePages(offset => worker.call('browse', query, offset, section === 'resume', scopedSlotId), rowId, visibleRows, cancelled);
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
    return () => { active = false; clearTimeout(timer); };
  }, [foreground, visible, busy, movie, book, photosOpen, liveOpen, musicOpen, groupSlotId, downloadSlotId, metadataOnlyItem, invalidated, mergedView, scopedSlotId, showId, section, seasonId,
    search, seriesSearch, bookSearch, visibleRows, mergedMode, activeSlotId, discoverySlotId]);


  useEffect(() => {
    if (document.activeElement?.hasAttribute('data-detail-entry')) return;
    if (movie || metadataOnlyItem) title.current?.focus();
    else if (series) seriesTitle.current?.focus();
    else if (libraryOpener.current) (libraryOpener.current.isConnected ? libraryOpener.current : listHeading.current)?.focus();
  }, [movie?.id, movie?.slotId, metadataOnlyItem, showId, series?.slotId, book]);

  function reauthenticate(slot: ProfileRenewal) {
    const catalog = plugins.find(item => item.directDiscovery && item.id === slot.pluginId);
    if (catalog) { editCatalog(catalog, slot); return; }
    if (!enabledPlugins.some(item => item.id === slot.pluginId)) return;
    setError(undefined);
    setRenewing(slot);
    setAddingSource(true);
  }

  function resetForm() {
    setRenewing(undefined);
    setPluginsPanelOpen(false);
    setError(undefined);
  }

  function reset() {
    sync.hide();
    setDownloadSlotId(undefined);
    setLiveOpen(false);
    setSlots([]); setLocks({}); setActiveSlotId(undefined); setMergedMode(false); setAddingSource(false); setSourcesOpen(false);
    setStartHubOpen(false);
    setShowForm(!quickStart); setUnavailable([]); setPreferredSlotId(undefined); setNotice('');
    setSection('home'); setPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined); setMergedPage(undefined);
    setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
    setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined); setMovie(undefined);
    setBook(undefined); setBookPage(undefined); setBookDraft(''); setBookSearch('');
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch('');
    resetForm();
    libraryOpener.current = null;
  }

  async function run<T>(work: (active: Source) => Promise<T>, apply: (result: T) => void, signal?: AbortSignal) {
    if (busy || signal?.aborted) return;
    setError(undefined); setBusy(true);
    let active = source.current;
    const finish = () => { if (source.current === active) setBusy(false); };
    signal?.addEventListener('abort', finish, { once: true });
    try {
      active = source.current ??= openSource();
      const result = await work(active);
      if (!signal?.aborted && source.current === active) apply(result);
    } catch (reason) {
      if (signal?.aborted || source.current !== active) return;
      const code = reason instanceof Error ? reason.message : '';
      if (catalogOptions) {
        setError(code === 'address' ? 'library:addressError' : 'library:requestError');
      } else if (code === 'unauthorized' && connected && !addingSource) {
        setSourcesOpen(true);
        setError('library:expired');
        setBusy(false);
      } else {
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

  function togglePlugin(pluginId: string, enabled: boolean, confirmed = false) {
    if (!enabled && !confirmed && slots.some(slot => slot.pluginId === pluginId)) {
      setDisablePlugin(plugins.find(plugin => plugin.id === pluginId));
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
      setShowForm(false);
      setStartHubOpen(false);
      setAddingSource(false);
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
      resetForm(); setShowForm(false); setAddingSource(false); setSourcesOpen(false); setStandaloneSearch(false);
      setPlugins(providers); applyOverview(list); returnHome();
    });
  }

  function browse<T>(read: (active: Source) => Promise<T>, apply: (result: T) => void) {
    if (busy) return;
    const request = new AbortController();
    listing.current = request;
    void run(read, apply, request.signal).finally(() => {
      if (listing.current === request) listing.current = undefined;
    });
  }

  function browseMovies(query: string, offset = 0, resumeList = section === 'resume', targetSlotId = activeSlotId, useMerged = mergedMode, order = discoveryOrder.value) {
    if (!resumeList && (useMerged && hasMultipleSlots || discovery)) {
      browse(active => active.call('browseMerged', 'movie', query, { discoverySlotId, discoveryOrder: discovery ? order : undefined, cursor: offset ? mergedPage?.cursor : undefined }), result => {
        setSearch(query); setSection('movies');
        setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
        setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        setMergedPage(result);
      });
      return;
    }
    browse(active => active.call('browse', query, offset, resumeList, targetSlotId), result => {
      if (!resumeList) setSearch(query);
      setSection(resumeList ? 'resume' : 'movies');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }

  function browseShows(query: string, offset = 0, targetSlotId = activeSlotId, useMerged = mergedMode, order = seriesOrder.value) {
    if (useMerged && hasMultipleSlots || discovery) {
      browse(active => active.call('browseMerged', 'series', query, { discoverySlotId, discoveryOrder: discovery ? order : undefined, cursor: offset ? mergedPage?.cursor : undefined }), result => {
        setSeriesSearch(query); setSection('shows');
        setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
        setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        setMergedPage(result);
      });
      return;
    }
    browse(active => active.call('browseSeries', query, offset, targetSlotId), result => {
      setSeriesSearch(query);
      setSection('shows');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setSeriesPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }

  function browseNextUp(offset = 0, targetSlotId = activeSlotId) {
    browse(active => active.call('nextUp', offset, targetSlotId), result => {
      setSection('nextUp');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setNextUpPage(current => {
        if (!offset || !current) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }

  function browseBooks(query: string, offset = 0, slot?: string) {
    browse(active => active.call('browseBooks', query, offset, slot), result => {
      setSection('books');
      setBookSearch(query);
      setBookPage(current => {
        if (!offset || !current || current.slotId !== result.slotId) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }

  function openSeries(id: string, slotId = activeSlotId, requested?: { id?: string; number?: number }) {
    void run(active => readSeries(active, id, slotId, requested), ({ show, season, list }) => {
      setSeries(show); setSeasonId(season); setEpisodes(list);
    });
  }

  function openDiscovery(entry: MergedCatalogEntry, trigger: HTMLButtonElement, signal?: AbortSignal) {
    if (!metadataOnlyItem) libraryOpener.current = trigger;
    if (entry.allSources.some(source => !source.playable)) {
      void run(async active => {
        const updatedEntry = await active.call('resolveMergedEntry', entry);
        signal?.throwIfAborted();
        const primary = updatedEntry.playableSources[0];
        if (!primary) return { entry: updatedEntry, resolved: undefined };
        if (entry.domain === 'series') {
          const detail = await readSeries(active, primary.itemId, primary.slotId);
          return { entry: updatedEntry, resolved: { kind: 'series' as const, ...detail } };
        }
        const detail = await active.call('details', primary.itemId, undefined, primary.slotId);
        return { entry: updatedEntry, resolved: { kind: 'movie' as const, detail } };
      }, ({ entry: nextEntry, resolved }) => {
        if (metadataOnlyItem) setTrail(stack => [...stack, { merged: metadataOnlyItem }]);
        setActiveMergedEntry(nextEntry);
        if (!resolved) { setMetadataOnlyItem(nextEntry); return; }
        setMetadataOnlyItem(undefined);
        if (resolved.kind === 'series') {
          setSeries(resolved.show); setSeasonId(resolved.season); setEpisodes(resolved.list);
        } else {
          setMovie(resolved.detail);
        }
      }, signal);
      return;
    }
    if (entry.domain === 'series') {
      setActiveMergedEntry(entry);
      openSeries(entry.targetItemId, entry.targetSlotId);
      return;
    }
    setActiveMergedEntry(entry);
    void run(active => active.call('details', entry.targetItemId, undefined, entry.targetSlotId), setMovie);
  }

  function selectSeason(nextSeasonId: string) {
    if (!series || nextSeasonId === seasonId) return;
    if (flatSeries(series)) { setSeasonId(nextSeasonId); return; }
    void run(active => active.call('seasonEpisodes', series.id, nextSeasonId, series.slotId), list => {
      setSeasonId(nextSeasonId); setEpisodes(list);
    });
  }

  function reorderSlot(slotId: string, delta: number) {
    void run(async active => {
      for (let step = 0; step < Math.abs(delta); ++step) {
        await active.call('moveSlot', slotId, delta < 0 ? -1 : 1);
      }
      return active.call('connectionOverview');
    }, list => { applyOverview(list); if (!ordering) returnHome(); });
  }

  function disconnectSingleSlot(slotId: string) {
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

  function openCard(entry: CatalogCard, action: 'open' | 'play' | 'series' | 'download', trigger: HTMLButtonElement | null) {
    const { card, slot: { slotId } } = entry;
    libraryOpener.current = trigger;
    if (groupPlaying && (['channel', 'recording', 'program'].includes(card.kind) || action === 'download')) {
      setNotice(t('library:groupLiveError')); sync.resume(); return;
    }
    if (card.kind === 'playlist' || card.kind === 'collection') {
      lists.push({ slot: slotId, id: card.id, title: card.title });
      return;
    }
    if (action === 'series' && card.seriesId || card.kind === 'series' || card.kind === 'season') {
      setActiveMergedEntry(entry.merged);
      openSeries(card.seriesId ?? card.id, slotId, card.kind === 'season' || card.kind === 'episode'
        ? { id: card.kind === 'season' ? card.id : card.seasonId, number: card.seasonNumber } : undefined);
    } else if (card.kind === 'book') {
      void run(active => active.call('bookManifest', card.id, slotId), setBook);
    } else if (['album', 'artist', 'track', 'audiobook'].includes(card.kind)) {
      setMusicTarget(entry); setMusicOpen(true);
    } else if (['recording', 'channel', 'program'].includes(card.kind)) {
      setLiveTarget(entry); setLiveOpen(true);
    } else {
      void run(active => active.call('details', card.id, card.versionId, slotId), detail => {
        if (action === 'download') {
          const item = downloadableEdition(detail);
          if (!item) { setError('library:forbidden'); return; }
          const worker = source.current!;
          setDownloadSlotId(slotId);
          void navigator.storage?.persist?.().catch(() => undefined);
          void worker.call('startDownload', item).catch(() => { if (worker === source.current) setFailedDownloadSlot(slotId); });
          return;
        }
        setActiveMergedEntry(entry.merged); setAutoplay(!group && action === 'play'); setMovie(detail);
      });
    }
  }

  const currentEpisodeIndex = movie && episodes ? episodes.findIndex(entry => entry.id === movie.id) : -1;
  const followingEpisode = currentEpisodeIndex >= 0 && episodes
    ? episodes.slice(currentEpisodeIndex + 1).find(entry => !entry.missing) : undefined;
  // Continue Watching can open an episode without visiting its series page.
  // Share the season lookup with the Next episode button, even at the end of a series.
  const loadEpisodes = useMemo(() => {
    if (group || movie?.type !== 'episode' || !movie.slotId || !movie.seriesId && !series) return;
    let pending: ReturnType<typeof playbackEpisodes> | undefined;
    return () => pending ??= playbackEpisodes(source.current!.episodes, movie,
      series && episodes ? { detail: series, seasonId: flatSeries(series) ? undefined : seasonId, episodes } : undefined)
      .catch(error => { pending = undefined; throw error; });
  }, [group, movie, series, episodes, seasonId]);
  const [nextAfter, setNextAfter] = useState<{ movie: LibraryMovie; result: NonNullable<Awaited<ReturnType<typeof nextPlayable>>> }>();
  useEffect(() => {
    const active = source.current;
    if (!active || !loadEpisodes || followingEpisode || !movie) return;
    let current = true;
    // At a season boundary or when opened from Continue Watching the local list is incomplete.
    void loadEpisodes().then(context => context && current ? nextPlayable(active.episodes, movie, context) : undefined)
      .then(result => { if (current && result) setNextAfter({ movie, result }); })
      .catch(() => { /* Keep playback usable when the server cannot list more episodes. */ });
    return () => { current = false; };
  }, [movie, followingEpisode, loadEpisodes]);
  const knownNext = nextAfter?.movie === movie ? nextAfter?.result : undefined;
  const nextEpisodeItem = followingEpisode ?? knownNext?.next;
  const canAdvance = !!nextEpisodeItem;
  const nextEpisodeTag = nextEpisodeItem ? formatEpisodeTag(t,
    nextEpisodeItem.seasonNumber !== undefined && nextEpisodeItem.seasonNumber !== movie?.seasonNumber
      ? nextEpisodeItem
      : { episodeNumber: nextEpisodeItem.episodeNumber, episodeNumberEnd: nextEpisodeItem.episodeNumberEnd }) : '';
  const nextEpisodeTitle = nextEpisodeTag ? t('library:nextEpisode') + ' · ' + nextEpisodeTag : t('library:nextEpisode');
  const detailSlot = slots.find(slot => slot.slotId === (movie?.slotId ?? series?.slotId));
  const openSyncPlay = movie?.slotId && !movie.missing && groupSlots.some(slot => slot.slotId === movie.slotId)
    ? () => void run(async () => { await release.current?.(); return movie.slotId!; }, group ? sync.resume : sync.open) : undefined;
  function playbackSource(item: LibraryMovie | LibrarySeries) {
    if (!activeMergedEntry || activeMergedEntry.playableSources.length < 2) {
      return detailSlot && (mediaSlots.length > 1 || detailSlot.reportedServerName) &&
        <span className="edition-label">{mediaSlots.length > 1 && <><bdi dir="ltr">{home.sourceName(detailSlot, 'badge')}</bdi>{' · '}</>}
          <bdi title={home.sourceName(detailSlot)}>{home.sourceName(detailSlot, 'compact')}</bdi></span>;
    }
    const menu = playbackSourceChoices(activeMergedEntry.playableSources, item, locales.formatLocale);
    return <fieldset className="audio-options library-version" disabled={busy}>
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
          if (!movie) { openSeries(target.itemId, target.slotId); return; }
          if (movie.type === 'episode' && activeMergedEntry.domain === 'series') {
            void run(async active => {
              const next = await resolveEpisodeSource(active.episodes, movie, target, series?.episodeOrder);
              await release.current?.();
              return next;
            }, result => {
              setSeries(result.detail); setSeasonId(result.seasonId ??
                detailSeasons(result.detail, result.episodes).find(row => row.rows?.some(ep => ep.id === result.movie?.id))?.id);
              setEpisodes(result.episodes);
              setAutoplay(false); setMovie(result.movie);
            });
            return;
          }
          void run(async active => {
            const next = await active.call('details', target.itemId, undefined, target.slotId);
            await release.current?.();
            return next;
          }, value => { setAutoplay(false); setMovie(value); });
        }} />
    </fieldset>;
  }
  const display = home.accounts.find(item => item.slot.slotId === detailSlot?.slotId)?.model.settings;
  const editionKey = JSON.stringify([movie?.slotId, movie?.id, movie?.versionId]);
  function versionMenu(retry: boolean) {
    if (!movie || movie.versions.length < 2) return null;
    return <ChoiceMenu<string> label={t(retry ? 'library:switchVersion' : 'library:version')} hideLabel={!retry}
      value={movie.versionId} disabled={busy || (retry && groupPlaying)}
      choices={movie.versions.map(entry => ({
        value: entry.id,
        label: entry.positionKnown === false ? t('library:versionUnknown', { name: entry.name })
          : entry.position > 0 ? t('library:versionResume', { name: entry.name, position: formatPlaybackTime(entry.position) }) : entry.name,
      }))}
      onChange={nextVersionId => {
        if (nextVersionId === movie.versionId) return;
        void run(async active => {
          await release.current?.();
          return active.call('details', movie.id, nextVersionId, movie.slotId);
        }, value => { setAutoplay(retry && value.versionId === nextVersionId); setMovie(value); });
      }} />;
  }
  const manual = preselection?.key === editionKey ? preselection.selected : undefined;
  const tracks = { ...preferredTracks(movie && editionFor(movie)?.tracks, localePrefs.values, manual?.audio), ...manual };
  function dismissDetail() {
    return run(async active => {
      await release.current?.();
      if (section === 'resume') return { resume: await active.call('browse', '', 0, true, activeSlotId).catch(() => undefined) };
      if (section === 'nextUp') return { next: await active.call('nextUp', 0, activeSlotId).catch(() => undefined) };
    }, refreshed => {
      setAutoplay(false); setMovie(undefined); setSeries(undefined); setEpisodes(undefined); setSeasonId(undefined);
      setTrail([]); setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
      if (refreshed?.resume) setPage(refreshed.resume);
      if (refreshed?.next) setNextUpPage(refreshed.next);
    });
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
  function openEpisodeParent(current: LibraryMovie, level: 'season' | 'series') {
    const seriesId = current.seriesId ?? series?.id;
    if (!seriesId) return;
    void run(async active => {
      await release.current?.();
      if (level === 'series') {
        return series ? { show: series, season: undefined, list: episodes } : readSeries(active, seriesId, current.slotId);
      }
      if (series && seasonId) {
        const list = await active.call('seasonEpisodes', series.id, flatSeries(series) ? undefined : seasonId, series.slotId);
        return { show: series, season: seasonId, list };
      }
      return readSeries(active, seriesId, current.slotId,
        { id: current.seasonId, number: current.seasonNumber });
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
    if (!detailSlot || busy) return;
    if (card.kind === 'track') {
      void run(async () => { await release.current?.(); }, () => {
        setMusicTarget({ slot: detailSlot, card }); setMusicOpen(true);
      });
      return;
    }
    const slot = detailSlot.slotId;
    void run(async active => {
      await release.current?.();
      signal?.throwIfAborted();
      if (card.kind === 'series') return readSeries(active, card.id, slot);
      return { next: await active.call('details', card.id, card.versionId, slot) };
    }, result => {
      setTrail(stack => [...stack, { movie, series, episodes, seasonId, merged: activeMergedEntry, episodeLink: card.kind === 'episode' }]);
      const target = 'show' in result ? result : undefined;
      setSeries(target?.show); setSeasonId(target?.season); setEpisodes(target?.list);
      setMovie('next' in result ? result.next : undefined);
      setActiveMergedEntry(undefined); setAutoplay(!group && (card.kind === 'trailer' || card.kind === 'video'));
    }, signal);
  }
  function advance(selectedEpisode?: EpisodeContext & { next: LibraryEpisode }, play = true) {
    if (!movie) return;
    void run(async active => {
      const next = selectedEpisode ?? knownNext ?? await nextPlayable(active.episodes, movie, await loadEpisodes?.());
      const detail = next ? await active.call('details', next.next.id, undefined, movie.slotId)
        : await active.call('details', movie.id, movie.versionId, movie.slotId);
      await release.current?.(play && !!next && !detail.missing);
      return { next, detail };
    }, ({ next, detail }) => {
      if (next) {
        setSeries(next.detail);
        setEpisodes(next.episodes);
        setSeasonId(next.seasonId ?? detailSeasons(next.detail, next.episodes).find(row => row.rows?.some(ep => ep.id === detail.id))?.id);
      }
      setAutoplay(play && !!next); setMovie(detail);
      if (!next) home.refresh();
    });
  }
  const headingKey: LibraryMessage = section === 'books' ? 'library:books' : section === 'resume' ? 'library:continueWatching'
    : section === 'shows' ? 'library:shows' : section === 'nextUp' ? 'library:nextUp' : 'library:movies';
  const hasPlayableSlot = !discovery && mediaSlots.some(slot => slot.playable);
  const hasPersonalFeed = !discovery && accessible.some(slot => slot.slotId === activeSlotId);
  const readerSlots = accessible.filter(slot => slot.capabilities.includes('reader'));
  const photoSlots = accessible.filter(slot => slot.capabilities.includes('photos'));
  const downloadSlots = canStoreDownloads ? accessibleMediaSlots(access, 'downloads') : [];
  const downloadSlot = downloadSlots.find(slot => slot.slotId === downloadSlotId);
  const download = movie && downloadSlots.some(slot => slot.slotId === movie.slotId && !unavailable.includes(slot.slotId)) ? downloadableEdition(movie) : undefined;
  const liveSlots = accessible.filter(slot => slot.capabilities.includes('liveTvDvr'));
  const musicSlots = accessible.filter(slot => slot.capabilities.includes('music'));
  const showMergedList = !!mergedPage && mergedView;

  const pluginTogglePanel = plugins.length > 0 && <section className="mm-settings-card plugin-panel" aria-label={t('library:installedPlugins')}>
    {!showForm && <h4>{t('library:installedPlugins')}</h4>}
    {source.current && <InstalledPlugins source={source.current} plugins={plugins} busy={busy} toggle={togglePlugin} configure={editCatalog} />}
  </section>;

  const challenge = deviceSignIn.challenge;
  useBackAction('library', !foreground ? undefined : standaloneSearch ? () => setStandaloneSearch(false)
    : connected && startHubOpen ? () => setStartHubOpen(false)
    : connected && (hasPlayableSlot || discovery) && section !== 'home' ? returnHome
    : !connected && pluginsPanelOpen ? () => setPluginsPanelOpen(false) : undefined);
  useBackAction('confirmation', foreground && challenge ? () => deviceSignIn.cancel() : undefined);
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
    plugins={enabledPlugins} locale={locale} renewing={renewing} connected={connected} busy={busy} challenge={codePanel}
    error={error && t(error)} clearError={() => setError(undefined)}
    allowCode={!renewing?.isApiKeyAdmin && !(renewing && profile.enabled(renewing.slotId))}
    detect={url => source.current!.call('detectSource', url)} connect={connectSource} />;

  const compactEpisodeNav = useCompactEpisodeNav();
  const seasons = useMemo(() => series ? detailSeasons(series, episodes) : [], [series, episodes]);
  if (!keepLibrary) return null;
  if (!restored || !error && (!theme.loaded || !localePrefs.uiLocale.loaded)) {
    return <section className="server-library start-shell" aria-busy="true">
      <div className="mm-launch" role="status">MediaManager</div>
    </section>;
  }
  const expanded = foreground && musicOpen && musicSlots.length > 0 && !musicPriority.occupied;
  const panel = foreground && secondary();
  const covered = !foreground || expanded || !!panel;
  function withMusic(page: ReactNode) {
    return <><BackScope active={foreground}>
      <ForegroundPlayback.Provider value={musicPriority.claim}>
        <div hidden={covered} inert={covered} style={covered ? undefined : { display: 'contents' }}>{page}</div>
        <div hidden={!panel || expanded} inert={expanded} style={panel && !expanded ? { display: 'contents' } : undefined}>{panel}</div>
        {syncApi && origin && groupSlot && sync.room && <Suspense fallback={sync.visible ? <p role="status">{t('library:loading')}</p> : null}>
          <LibrarySyncPlay key={groupSlot.slotId} slot={groupSlot} source={origin} playback={playback} occupied={!foreground || playing || liveOpen || !!downloadSlotId}
            seed={movie?.slotId === groupSlot.slotId && !movie.missing ? movie : undefined} close={sync.hide}
            visible={foreground && sync.visible} api={syncApi} room={sync.room} />
        </Suspense>}
      </ForegroundPlayback.Provider>
      {foreground && source.current && musicSlots.length > 0 && <Suspense fallback={musicOpen ? <p role="status">{t('library:loading')}</p> : null}>
        <LibraryMusic key={JSON.stringify(locks.locked)} lists={lists} target={musicTarget} consumed={() => setMusicTarget(undefined)} source={source.current} slots={musicSlots} currentSlot={activeSlotId} playback={playback}
          expanded={musicOpen} expand={setMusicOpen} occupied={musicPriority.occupied} formatTime={locales.formatTime} />
      </Suspense>}
      {foreground && lists.route && lists.account && source.current && !sourcesOpen &&
        (lists.route.itemIds || !expanded && !book && !movie && !series && !photosOpen && !liveOpen && !downloadSlotId && !adminSlot && !sync.visible) &&
        <LibraryPlaylists key={JSON.stringify([lists.route.slot, lists.route.id, lists.route.itemIds, lists.account.model.revision])}
          account={lists.account} client={source.current.playlists} navigation={lists} route={lists.route}
          busy={busy} problem={error ? t(error) : undefined} open={entry => openCard(entry, 'open', null)} />}
    </BackScope>
    {shell.workspaceMenu && createPortal(<ScopeMenu {...capsuleProps} {...shell.workspaceMenu}
      inStartHub={false} activeSlotId={undefined} mergedMode={false}
      onStartHub={connected ? capsuleProps.onStartHub : showStart}
      onAddSource={connected ? capsuleProps.onAddSource : () => setShowForm(true)} />, document.body)}
    {ordering && createPortal(<SourceOrder slots={slots} preferred={preferredSlotId} busy={busy}
      error={error && t(error)} move={reorderSlot} close={() => setOrdering(false)} />, document.body)}
    </>;
  }
  function secondary() {
    if (adminSlot && source.current) return (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryAdmin revision={adminRevisions.get(adminSlot.slotId)} key={adminSlot.slotId} slot={adminSlot} source={source.current} locale={locale} close={() => setAdminSlotId(undefined)} />
    </Suspense>);

    if (localResult && source.current && downloadSlots.some(slot => slot.slotId === localResult.item.slotId)) return <OfflinePlayback
      {...localResult} playback={playback} source={source.current} back={() => setLocalResult(undefined)} />;
    if (downloadSlot && source.current) return (<LibraryDownloads playback={playback} key={downloadSlot.slotId} source={source.current}
      settings={home.accounts.find(row => row.slot.slotId === downloadSlot.slotId)?.model.settings}
      slots={downloadSlots} slot={downloadSlot} choose={setDownloadSlotId} startFailed={failedDownloadSlot === downloadSlot.slotId}
      close={() => { setDownloadSlotId(undefined); setFailedDownloadSlot(undefined); }} />);

    if (book && source.current) return (<section className="server-library">
      <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
        <BookReader key={book.slotId + ':' + book.id} book={book} source={source.current} release={release}
          back={() => setBook(undefined)} />
      </Suspense>
    </section>);

    if (liveOpen && source.current && liveSlots.length) return (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryLiveTv source={source.current} playback={playback} slots={liveSlots} currentSlot={liveTarget?.slot.slotId ?? activeSlotId}
        target={liveTarget?.card} locale={locales.formatLocale} hourCycle={locales.hourCycle} close={() => { setLiveTarget(undefined); setLiveOpen(false); }} />
    </Suspense>);
    if (photosOpen && source.current && photoSlots.length) return (<Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <LibraryPhotos source={source.current} slots={photoSlots} currentSlot={activeSlotId} close={() => setPhotosOpen(false)} />
    </Suspense>);
    return null;
  }
  const videoSections = mediaSlots.length > 0 && <>
    <button aria-current={section === 'movies' ? 'page' : undefined} disabled={busy}
      onClick={() => browseMovies(search, 0, false)}><Icon name="film" size={17} />{t('library:allMovies')}</button>
    {hasPersonalFeed && <button aria-current={section === 'resume' ? 'page' : undefined} disabled={busy}
      onClick={() => browseMovies(search, 0, true)}><Icon name="history" size={17} />{t('library:continueWatching')}</button>}
    <button aria-current={section === 'shows' ? 'page' : undefined} disabled={busy}
      onClick={() => browseShows(seriesSearch, 0)}><Icon name="tv" size={17} />{t('library:shows')}</button>
    {hasPersonalFeed && <button aria-current={section === 'nextUp' ? 'page' : undefined} disabled={busy}
      onClick={() => browseNextUp(0)}><Icon name="next" size={17} />{t('library:nextUp')}</button>}
  </>;
  const discoveryNavigation = discovery ? <>
    <button aria-current={section === 'home' && !startHubOpen ? 'page' : undefined} disabled={busy}
      onClick={returnHome}><Icon name="home" size={18} />{t('home:home')}</button>
    {videoSections}
  </> : undefined;
  const tools = <div className="library-nav">
    {videoSections}
    {accountChoices(home.accounts.filter(row => row.model.playlists).map(row => row.slot)).map(({ value, label }) =>
      <button key={value} disabled={busy} onClick={() => lists.push({ slot: value })}>
        <Icon name="list-tree" size={17} />{t('catalog:playlistTitle')}{mergedMode && ' · ' + label}</button>)}
    {readerSlots.length > 0 && <button disabled={busy} onClick={() => browseBooks(bookSearch)}><Icon name="book-open" size={17} />{t('library:books')}</button>}
    {photoSlots.length > 0 && <button disabled={busy} onClick={() => setPhotosOpen(true)}><Icon name="photo" size={17} />{t('player:photos')}</button>}
    {musicSlots.length > 0 && <button disabled={busy} onClick={() => setMusicOpen(true)}><Icon name="music" size={17} />{t('library:music')}</button>}
  </div>;
  const detail = !!movie || !!series || !!metadataOnlyItem;
  const season = seasons.find(row => row.id === seasonId);
  const discoveryArt = !movie && !series ? metadataOnlyItem?.discoveryDetail : undefined;
  const seasonRows = season?.rows ?? episodes;
  const visibleEpisodes = season && hidePlayed ? seasonRows?.filter(entry => !entry.played) : seasonRows;
  const detailDepth = detailSteps({ movie, series, seasonId }) + trail.reduce((sum, item) => sum + detailSteps(item), 0);
  const hasParent = movie?.type === 'episode' && !!(movie.seriesId || series);
  const rootLabel = t(trail.length || section === 'home' ? 'library:musicBack' : section === 'nextUp' ? 'library:backToNextUp'
    : section === 'resume' ? 'library:continueWatching' : section === 'shows' ? 'library:backToShows' : 'library:back');
  const movieParent = hasParent ? seasonLabel(t, season?.number ?? movie.seasonNumber, season?.name) : rootLabel;
  const seriesParent = season && series ? series.title : rootLabel;
  const seriesName = hasParent ? series?.title ?? movie.seriesName : undefined;
  const episodeContext = movie?.type === 'episode' ? formatEpisodeTag(t, hasParent
    ? { episodeNumber: movie.episodeNumber, episodeNumberEnd: movie.episodeNumberEnd } : movie) : '';
  const inHome = section === 'home' && hasPlayableSlot;
  const browsing = !inHome && !startHubOpen && !!mediaSlots.length;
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
      <div className="catalog-heading">
        <IconButton icon="back" label={t('library:musicBack')} onClick={returnHome} />
        <h1 ref={listHeading} tabIndex={-1}>{t(headingKey)}</h1>
      </div>
      {discovery && (discoveryOrder.failed || seriesOrder.failed) && <p role="alert">{t('common:preferenceError')}</p>}
      {!discovery && section !== 'books' && <CatalogTabs selected={section} label={t('home:library')}>{videoSections}</CatalogTabs>}
      {section === 'movies' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseMovies(draft.trim(), 0, false); }}>
        <LibrarySearchFields label={t('library:searchMovies')} submitDisabled={busy} value={draft} onChange={setDraft}
          resetResults={() => { if (search) browseMovies('', 0, false); }} />
      </form>}
      {section === 'shows' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseShows(seriesDraft.trim(), 0); }}>
        <LibrarySearchFields label={t('library:searchShows')} submitDisabled={busy} value={seriesDraft} onChange={setSeriesDraft}
          resetResults={() => { if (seriesSearch) browseShows(''); }} />
      </form>}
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
        <form className="library-search" role="search" onSubmit={event => {
          event.preventDefault(); browseBooks(bookDraft.trim(), 0, bookPage.slotId);
        }}>
          <LibrarySearchFields label={t('library:searchBooks')} submitDisabled={busy} value={bookDraft} onChange={setBookDraft}
            resetResults={() => { if (bookSearch) browseBooks('', 0, bookPage.slotId); }} />
        </form>
        {bookPage.entries.length ? <BrowseGrid>{bookPage.entries.map(entry => <BrowseCard key={entry.id}
          title={entry.title} poster={entry.posterUrl} fallback="book-open" busy={busy} open={button => {
            libraryOpener.current = button;
            void run(active => active.call('bookManifest', entry.id, bookPage.slotId), setBook);
          }} />)}</BrowseGrid> : <EmptyState icon={bookSearch ? 'search' : 'book-open'} title={t('library:noBooks')} />}
        {bookPage.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseBooks(bookSearch, bookPage.next!, bookPage.slotId)}>{t('library:loadMoreBooks')}</button>}
      </>}
      {showMergedList && mergedPage && <>
        {mergedPage.warnings.length > 0 && <p role="status">{t('library:sourceUnavailable', { names: mergedPage.warnings.join(', ') })}</p>}
        {mergedPage.entries.length ? <BrowseGrid>{mergedPage.entries.map(entry =>
          <DiscoveryCard key={entry.key} entry={entry} sources={mergedMode && hasMultipleSlots ? home.sourceName : undefined}
            showBadge={home.sourceBadges.loaded && home.sourceBadges.value === 'true'} busy={busy} open={openDiscovery} />
        )}</BrowseGrid> : !mergedPage.warnings.length && <EmptyState
          icon={section === 'shows' ? seriesSearch ? 'search' : 'tv' : search ? 'search' : 'film'}
          title={t(section === 'shows' ? 'library:noShows' : 'library:empty')} />}
        {mergedPage.nextOffset != null && <button className="secondary" disabled={busy}
          onClick={() => section === 'shows' ? browseShows(seriesSearch, mergedPage.nextOffset!) : browseMovies(search, mergedPage.nextOffset!, false)}>
          {t(section === 'shows' ? 'library:loadMoreShows' : 'library:loadMore')}
        </button>}
      </>}
      {!showMergedList && (section === 'movies' || section === 'resume') && page && (page.entries.length ? <BrowseGrid landscape={section === 'resume'}>{page.entries.map(entry => {
        const resumeEntry: typeof entry & Partial<Pick<SourceMediaCard, 'seriesName' | 'seasonNumber' | 'episodeNumber' | 'episodeNumberEnd'>> = entry;
        const isResumeEpisode = section === 'resume' && (Boolean(resumeEntry.seriesName) || resumeEntry.episodeNumber !== undefined);
        const code = isResumeEpisode ? formatEpisodeTag(t, resumeEntry) : '';
        const cardTitle = isResumeEpisode ? [resumeEntry.seriesName, code, episodeTitle(resumeEntry, code)].filter(Boolean).join(' · ') : entry.title;
        const sub = section === 'resume' ? formatPlaybackTime(entry.position) : (entry.year !== undefined ? String(entry.year) : '');
        const progress = section === 'resume' && entry.duration > 0 && entry.position > 0
          ? Math.min(100, Math.round((entry.position / entry.duration) * 100)) : 0;
        return <BrowseCard key={entry.id} title={cardTitle} lang={entry.titleLanguage} subtitle={sub}
          poster={entry.posterUrl} fallback="film" progress={progress} busy={busy} open={button => {
            libraryOpener.current = button;
            setActiveMergedEntry(undefined);
            void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
          }} />;
      })}</BrowseGrid> : <EmptyState icon={section === 'resume' ? 'history' : search ? 'search' : 'film'}
        title={t(section === 'resume' ? 'library:noResume' : 'library:empty')} />)}
      {!showMergedList && (section === 'movies' || section === 'resume') && page?.next != null && <button className="secondary" disabled={busy}
        onClick={() => browseMovies(search, page.next!, section === 'resume')}>{t('library:loadMore')}</button>}
      {!showMergedList && section === 'shows' && seriesPage && (seriesPage.entries.length ? <BrowseGrid>{seriesPage.entries.map(entry =>
        <BrowseCard key={entry.id} title={entry.title} lang={entry.titleLanguage} subtitle={entry.year}
          poster={entry.posterUrl} fallback="tv" busy={busy} open={button => {
          libraryOpener.current = button;
          setActiveMergedEntry(undefined);
          openSeries(entry.id, activeSlotId);
        }} />
      )}</BrowseGrid> : <EmptyState icon={seriesSearch ? 'search' : 'tv'} title={t('library:noShows')} />)}
      {!showMergedList && section === 'shows' && seriesPage?.next != null && <button className="secondary" disabled={busy}
        onClick={() => browseShows(seriesSearch, seriesPage.next!)}>{t('library:loadMoreShows')}</button>}
      {section === 'nextUp' && nextUpPage && (nextUpPage.entries.length ? <BrowseGrid landscape>{nextUpPage.entries.map(entry => {
        const code = formatEpisodeTag(t, entry);
        const subtitle = [entry.seriesName, code, episodeTitle(entry, code)].filter(Boolean).join(' · ');
        const timeText = entry.duration > 0 ? formatPlaybackTime(entry.duration) : '';
        const progress = entry.duration > 0 && entry.position > 0
          ? Math.min(100, Math.round((entry.position / entry.duration) * 100)) : 0;
        return <BrowseCard key={entry.id} title={subtitle} subtitle={timeText}
          poster={entry.posterUrl} fallback="film" progress={progress} busy={busy} open={button => {
            libraryOpener.current = button;
            setActiveMergedEntry(undefined);
            void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
          }} />;
      })}</BrowseGrid> : <p>{t('library:noNextUp')}</p>)}
      {section === 'nextUp' && nextUpPage?.next != null && <button className="secondary" disabled={busy}
        onClick={() => browseNextUp(nextUpPage.next!)}>{t('library:loadMoreNextUp')}</button>}
    </RetainedPage>}
  </>;
  const downloads = !groupPlaying && downloadSlots.length ? () => { setStartHubOpen(false); setDownloadSlotId((downloadSlots.find(slot => slot.slotId === activeSlotId) ?? downloadSlots[0])!.slotId); } : undefined;
  const scopeName = sourceLabels(mediaSlots, locales.formatLocale)[mediaSlots.findIndex(slot => slot.slotId === activeSlotId)];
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
    onStartHub: () => { if (detail) returnHome(); setStartHubOpen(true); },
    onLocalMedia: files,
    onSelectScope: selectCapsuleScope,
    onOrderSources: () => { setError(undefined); setOrdering(true); },
    onAddSource: () => { resetForm(); setAddingSource(true); },
  };
  function openSettings() { setSourcesOpen(true); setAddingSource(false); resetForm(); }
  function showStart() {
    if (busy) return;
    setStandaloneSearch(false);
    setShowForm(false);
    setPluginsPanelOpen(false);
    resetForm();
    window.scrollTo(0, 0);
  }
  const atStart = !standaloneSearch;
  const connecting = connected ? addingSource : showForm;
  const connectionTitle = t(pluginsPanelOpen ? 'library:installedPlugins' : renewing ? 'home:reconnect' : 'library:addSource');
  function closeConnection() {
    if (challenge) { deviceSignIn.cancel(); return; }
    if (pluginsPanelOpen) { setPluginsPanelOpen(false); return; }
    if (busy) return;
    setShowForm(false); setAddingSource(false); resetForm();
  }
  return withMusic(<section className={'server-library' + (connected && !covered ? ' catalog-shell' : !connected ? ' start-shell' : '')} aria-busy={busy}>
    {!connected && <div className={atStart ? 'mm-start-hub' : 'mm-start-page'}
      aria-hidden={connecting || sourcesOpen || undefined} inert={connecting || sourcesOpen}>
      <header className="mm-topbar start-bar">
        <BrandScopeCapsule scopeLabel={t('home:start')} inStartHub={atStart} onStartHub={showStart} discoveryLinks={discoveryLinks}
          onLocalMedia={files} onAddSource={!busy && atStart ? () => setShowForm(true) : undefined} />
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
          back={() => setStandaloneSearch(false)} actions={{ localItems, source: source.current, openCard, busy,
            merged: false, refresh: home.refreshCards, sourceName: home.sourceName }} />
      : <>
        <StartHubView
          connected={false}
          discoveryLinks={discoveryLinks}
          products={enabledPlugins.flatMap(plugin => plugin.serverProduct ? [plugin.serverProduct] : [])}
          localItems={localItems}
          busy={busy && !connecting}
          slots={slots}
          preferredSlotId={preferredSlotId}
          fallbackQuickStart={quickStart}
          pluginsPanel={!connecting && pluginsPanelOpen ? pluginTogglePanel : undefined}
          onConnect={() => { resetForm(); setShowForm(true); }}
          onTogglePlugins={() => setPluginsPanelOpen(open => !open)}
          onSelectScope={selectCapsuleScope}
          onLocalMedia={files}
        />
      </>}
    </div>}
    {connected && <>
      {source.current && <div inert={detail} aria-hidden={detail || undefined}>
        <LibraryHomeScreen key={mergedMode ? 'merged' : activeSlotId} covered={covered} detailOpen={detail} roomStatus={roomStatus} lists={lists} home={home} source={source.current} merged={mergedMode} active={inHome && !startHubOpen} busy={busy} tools={tools}
          capsule={capsuleProps} discoveryNavigation={discoveryNavigation}
          inlineSearch={section === 'movies' || section === 'shows' || section === 'books' || (discovery && section === 'home')}
          onOpenFeed={feed => {
            setStartHubOpen(false);
            if (feed === 'resume' && hasPersonalFeed) browseMovies('', 0, true);
            else if (feed === 'nextUp' && hasPersonalFeed) browseNextUp(0);
            else if (feed === 'movies' && mediaSlots.length) browseMovies('', 0, false);
            else if (feed === 'shows' && mediaSlots.length) browseShows('', 0);
            else if (feed === 'music' && musicSlots.length) setMusicOpen(true);
            else if (feed === 'books' && readerSlots.length) browseBooks(bookSearch);
            else if (feed === 'photos' && photoSlots.length) setPhotosOpen(true);
          }}
          canOpenFeeds={{
            resume: hasPersonalFeed && mediaSlots.length > 0,
            nextUp: hasPersonalFeed && mediaSlots.length > 0,
            movies: mediaSlots.length > 0,
            shows: mediaSlots.length > 0,
            music: musicSlots.length > 0,
            books: readerSlots.length > 0,
            photos: photoSlots.length > 0,
          }}
          openCard={openCard} download={downloads} files={files} localItems={localItems} offline={downloads ? { slots: downloadSlots.map(slot => slot.slotId),
            open: item => void run(active => active.call('openDownloadedFile', item), setLocalResult) } : undefined}
          live={!groupPlaying && liveSlots.length ? () => { setStartHubOpen(false); setLiveOpen(true); } : undefined}
          reconnect={slot => profile.isLocked(slot.slotId) ? profile.open(slot) : reauthenticate(slot)} retry={() => void run(async active => {
            await active.call('restorePersistedState'); return active.call('connectionOverview');
          }, list => { applyOverview(list); home.refresh(); })}
          manage={id => { setStartHubOpen(false); setAdminSlotId(id); }} profile={accountLabel ?? ''} count={slots.length} onHome={returnHome}
          sources={openSettings}>
            {startHubOpen && !covered && (
              <div className="mm-start-hub">
                <StartHubView
                  connected
                  discoveryLinks={discoveryLinks}
                  products={enabledPlugins.flatMap(plugin => plugin.serverProduct ? [plugin.serverProduct] : [])}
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
                  onOpenLiveTv={!groupPlaying && liveSlots.length ? () => { setStartHubOpen(false); setLiveOpen(true); } : undefined}
                  onOpenMusic={musicSlots.length ? () => { setStartHubOpen(false); setMusicOpen(true); } : undefined}
                  onOpenBooks={readerSlots.length ? () => { setStartHubOpen(false); browseBooks(bookSearch); } : undefined}
                  onOpenPhotos={photoSlots.length ? () => { setStartHubOpen(false); setPhotosOpen(true); } : undefined}
                  onOpenDownloads={downloads}
                />
              </div>
            )}
          {browsePage}
        </LibraryHomeScreen>
      </div>}
      {notice && <p role="status">{notice}</p>}
      {!covered && disablePlugin && <Modal alert className="source-confirm"
        title={disablePlugin.directDiscovery ? t('library:disableDiscoveryTitle', { name: disablePlugin.name }) : t('library:disableSourceTitle')}
        onCancel={() => setDisablePlugin(undefined)}>
        {!disablePlugin.directDiscovery && <p>{disablePlugin.name}</p>}
        <p>{t(disablePlugin.directDiscovery ? 'library:disableDiscoveryHint' : 'library:disableSourceHint')}</p>
        {!disablePlugin.directDiscovery && <ul>{slots.filter(slot => slot.pluginId === disablePlugin.id).map(slot => <li key={slot.slotId} dir="auto">
          {[slot.serverName, slot.username].filter(Boolean).join(' · ')}</li>)}</ul>}
        <footer>
          <button type="button" className="secondary" autoFocus onClick={() => setDisablePlugin(undefined)}>{t('common:cancel')}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => {
            setDisablePlugin(undefined); togglePlugin(disablePlugin.id, false, true);
          }}>{t(disablePlugin.directDiscovery ? 'library:blockPlugin' : 'library:disableSourceConfirm')}</button>
        </footer>
      </Modal>}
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
      {!covered && detail && <DetailSheet dismiss={dismissDetail} depth={detailDepth} name={movie?.title ?? series?.title ?? metadataOnlyItem?.title ?? ''} busy={busy}
        error={error && !sourcesOpen ? t(error) : undefined} clearError={() => setError(undefined)}
        item={movie ?? (metadataOnlyItem?.domain !== 'series' ? discoveryArt : undefined)}
        series={series ?? (metadataOnlyItem?.domain === 'series' ? discoveryArt : undefined)}
        season={season ?? discoveryArt?.seasons?.find(entry => entry.id === seasonId)}
        tools={<>{roomStatus}<AppSettingsButton detail count={slots.length} open={openSettings} /></>}>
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
            {!!seasonRows?.length && <button className="detail-term episode-filter" type="button" aria-pressed={hidePlayed}
              onClick={() => setHidePlayed(value => !value)}>
              <Icon name="filter" size={16} />{t('library:hidePlayed')}
            </button>}
          </SeasonHeading>
          {playbackSource(series)}
        </> : <Summary item={series} source={source.current} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={seriesTitle} settings={display}>
          <div className="detail-controls">
            {series.slotId && detailSlot && isPersonalMediaSlot(detailSlot) && <>
              {lists.available(series.slotId) &&
                <button className="secondary detail-action" type="button" disabled={busy} onClick={() => lists.add(series.slotId!, [series.id], series.title)}
                  aria-label={t('catalog:addToPlaylist')} title={t('catalog:addToPlaylist')} aria-haspopup="dialog">
                  <Icon name="plus" size={20} /></button>}
              {series.favorite !== undefined &&
                <button className="secondary detail-action" type="button" aria-pressed={series.favorite} disabled={busy}
                  aria-label={t('library:favorite')} title={t('library:favorite')}
                  onClick={() => void run(async active => {
                    await active.call('setCardFavorite', series.slotId!, { id: series.id, kind: 'series' }, !series.favorite);
                    return { ...series, favorite: !series.favorite };
                  }, value => { setSeries(value); home.refresh(); })}>
                  <Icon name={series.favorite ? 'heart-filled' : 'heart'} size={20} /></button>}
              {series.played !== undefined &&
                <button className="secondary detail-action" type="button" disabled={busy}
                  aria-label={t(series.played ? 'home:markUnplayed' : 'home:markPlayed')} aria-pressed={!!series.played}
                  title={t(series.played ? 'home:markUnplayed' : 'home:markPlayed')}
                  onClick={() => void run(async active => {
                    await active.call('setPlayed', series.slotId!, series.id, !series.played);
                    return readSeries(active, series.id, series.slotId);
                  }, ({ show, season: nextSeason, list }) => {
                    setSeries(show); setSeasonId(nextSeason); setEpisodes(list); home.refresh();
                  })}>
                  <Icon name="check" size={20} /></button>}
            </>}
            <div className="detail-options">{playbackSource(series)}</div>
          </div>
        </Summary>}
        {season ? visibleEpisodes && (visibleEpisodes.length ? <ul className="episode-list">{visibleEpisodes.map(entry => <Episode
            key={entry.id} entry={entry} season={season.number} busy={busy}
            spoilerBlur={videoPrefs.spoilerBlur.value === 'true'}
            reveal={() => source.current!.call('details', entry.id, undefined, series.slotId, true)}
            open={() => {
              void run(active => active.call('details', entry.id, undefined, series.slotId), value => { setMovie(value); setAutoplay(false); });
            }} />)}</ul> : <p role="status">{t(seasonRows?.length ? 'library:allPlayed' : 'library:noEpisodes')}</p>)
          : <>
            <Seasons title={series.title} poster={series.posterUrl} seasons={seasons} busy={busy} select={selectSeason} />
            <Related source={source.current} item={series} open={related} enabled={!!display} />
          </>}
      </article>}
      {movie && source.current && <article className="library-detail" key={movie.slotId + ':' + movie.id}>
        <div className="library-detail-actions" data-episode={hasParent || undefined}>
          {hasParent ? <SeasonSplitBackNav
            label={movieParent}
            backToWork={episodeLink}
            current={movie}
            compact={compactEpisodeNav}
            initialContext={series && episodes ? { detail: series, seasonId: flatSeries(series) ? undefined : seasonId, episodes } : undefined}
            load={loadEpisodes}
            busy={busy}
            onBack={() => { if (!episodeLink || !popRelated()) openEpisodeParent(movie, 'season'); }}
            selectSeason={(show, targetSeason) => {
              void run(async active => {
                await release.current?.();
                const list = targetSeason.rows ?? await active.call('seasonEpisodes', show.id, flatSeries(show) ? undefined : targetSeason.id, movie.slotId);
                return { show, season: targetSeason.id, list };
              }, showEpisodeParent);
            }}
          /> : <button className="secondary detail-back" disabled={busy} title={movieParent} onClick={() => {
            if (!popRelated()) dismissDetail();
          }}><Icon name="back" /><span>{movieParent}</span></button>}
          {seriesName && <button type="button" className="secondary detail-series" disabled={busy}
            onClick={() => openEpisodeParent(movie, 'series')}><HoverTitle>{seriesName}</HoverTitle></button>}
          {hasParent ? <EpisodeSplitNextNav
            label={episodeContext || t('library:episodes')}
            current={movie}
            compact={compactEpisodeNav}
            canAdvance={canAdvance && !(playing && group)}
            nextTitle={nextEpisodeTitle}
            initialContext={series && episodes ? { detail: series, seasonId: flatSeries(series) ? undefined : seasonId, episodes } : undefined}
            load={loadEpisodes}
            busy={busy}
            onNext={() => advance(undefined, playing)}
            selectEpisode={selection => advance(selection, playing)}
          /> : canAdvance && !(playing && group) && <button className="secondary detail-next" data-compact-next aria-label={t('library:nextEpisode')} title={nextEpisodeTitle} disabled={busy}
            onClick={() => advance(undefined, playing)}><Icon name="next" size={18} /></button>}
        </div>
        <EditionPlayer key={editionKey} source={source.current} movie={movie} selection={tracks} settings={display} versionRecovery={versionMenu(true)}
          seriesLogo={movie.type === 'episode' ? series?.logoUrl : undefined}
          receiverServer={!group && movie.slotId && detailSlot?.capabilities.includes('devicePlayback') ? home.sourceName(detailSlot) : undefined}
          onNext={!group && movie.type === 'episode' && canAdvance ? () => advance() : undefined}
          renderEpisodes={loadEpisodes ? close => <PlayerEpisodes current={movie} load={loadEpisodes} source={source.current!}
            busy={busy} spoilerBlur={videoPrefs.spoilerBlur.value === 'true'} select={selection => {
              close(selection.next.id === movie.id);
              if (selection.next.id !== movie.id) advance(selection);
            }} /> : undefined}
          onSyncPlay={openSyncPlay}
          release={release} disabled={busy || groupPlaying} playback={playback} autoplay={autoplay && !group} active={setPlaying} stopped={complete => {
            setAutoplay(false);
            if (complete && display?.autoplayNext && movie.type === 'episode' && (series || movie.seriesId)) { advance(); return; }
            void run(active => active.call('details', movie.id, movie.versionId, movie.slotId), value => {
              setMovie(value); home.refresh();
            });
          }}>
          {(action, activeSource) => (
            <Summary item={movie} source={activeSource} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={title} settings={display}
              context={hasParent ? compactEpisodeNav && formatEpisodeTag(t, movie) : episodeContext} playing={playing && !group}>
              <div className="detail-controls">
                {action}
                {playing && movie.overview && <h2 className="playing-synopsis-heading">{t('library:synopsis')}</h2>}
                <div className="detail-quick">
                  {!playing && openSyncPlay && (group
                    ? <button className="secondary" disabled={busy || !!syncState?.pending || !!syncState?.awaiting}
                      onClick={() => void run(async () => { await release.current?.(); }, () => sync.enqueue(movie))}>
                      <Icon name="people" />{t('library:groupAdd', { name: movie.title })}</button>
                    : <button className="secondary" disabled={busy} onClick={openSyncPlay}>{t('library:syncPlay')}</button>)}
                  <div className="detail-icons">
                    {!playing && !group && !movie.missing && movie.slotId && detailSlot?.capabilities.includes('devicePlayback') &&
                      <DevicePlayback key={'device:' + editionKey} source={activeSource} movie={movie} tracks={tracks}
                        resume={resumeAt(movie, display)} server={home.sourceName(detailSlot)} disabled={busy} />}
                    {download && <button className="secondary detail-action" type="button" disabled={busy}
                      aria-label={t('library:saveOffline')} title={t('library:saveOffline')} onClick={() => {
                      const worker = source.current!;
                      void navigator.storage?.persist?.().catch(() => undefined);
                      setFailedDownloadSlot(undefined);
                      setDownloadSlotId(download.slotId);
                      void worker.call('startDownload', download).catch(() => {
                        if (worker === source.current) setFailedDownloadSlot(download.slotId);
                      });
                    }}><Icon name="download" size={20} /></button>}
                    {!playing && !movie.missing && movie.slotId && lists.available(movie.slotId) &&
                      <button className="secondary detail-action" type="button" disabled={busy} onClick={() => lists.add(movie.slotId!, [movie.id], movie.title)}
                        aria-label={t('catalog:addToPlaylist')} title={t('catalog:addToPlaylist')} aria-haspopup="dialog">
                        <Icon name="plus" size={20} /></button>}
                    {movie.favorite !== undefined && <button className="secondary detail-action" type="button" aria-pressed={movie.favorite} disabled={busy}
                      aria-label={t('library:favorite')} title={t('library:favorite')}
                      onClick={() => void run(active => active.call('setFavorite', movie, !movie.favorite), setMovie)}>
                      <Icon name={movie.favorite ? 'heart-filled' : 'heart'} size={20} /></button>}
                    {movie.slotId && !movie.missing && !playing && <button className="secondary detail-action" disabled={busy}
                      aria-label={t(movie.played ? 'home:markUnplayed' : 'home:markPlayed')} aria-pressed={!!movie.played}
                      title={t(movie.played ? 'home:markUnplayed' : 'home:markPlayed')} onClick={() => void run(async active => {
                      await active.call('setPlayed', movie.slotId!, movie.id, !movie.played);
                      return active.call('details', movie.id, movie.versionId, movie.slotId);
                    }, value => { setMovie(value); home.refresh(); })}>
                      <Icon name="check" size={20} /></button>}
                  </div>
                </div>
                <div className="detail-options">
                  {playbackSource(movie)}
                  {movie.versions.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
                    <legend>{t('library:version')}</legend>
                    {versionMenu(false)}
                  </fieldset>}
                  {!playing && <TrackPicker movie={movie} value={tracks} change={patch => chooseTrack({ key: editionKey, selected: { ...manual, ...patch } })} disabled={busy} />}
                </div>
              </div>
              {movie.spoilerHidden && <button className="secondary" disabled={busy} onClick={() => void run(active =>
                active.call('details', movie.id, movie.versionId, movie.slotId, true), setMovie)}>{t('library:showSpoiler')}</button>}
            </Summary>
          )}
        </EditionPlayer>
        {movie.positionKnown === false && <p>{t('library:progressUnknown')}</p>}
        <Related source={source.current} item={movie} open={related} enabled={!!display && !movie.spoilerHidden} />
        <TechnicalInfo movie={movie} source={source.current} />
        {hasWatchHistory(movie, slots, watchDestinations)
          && <LibraryWatchHistory key={(movie.slotId ?? '') + ':' + movie.id + ':' + movie.versionId} movie={movie} source={source.current} />}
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
        onClose={() => { setSourcesOpen(false); setAddingSource(false); resetForm(); }}
        onStartAddSource={() => {
          resetForm();
          if (connected) setAddingSource(true);
          else setShowForm(true);
        }}
        onSignOut={() => void run(async active => { await release.current?.(); await active.call('signOut'); }, reset)}
        onChangeScope={changeScope}
        onOpenSyncPlay={slotId => { setSourcesOpen(false); sync.open(slotId); }}
        onPreferSlot={prefer}
        onRenameSlot={(id, alias, done) => void run(async active => {
          await active.call('setServerAlias', id, alias);
          return active.call('connectionOverview');
        }, saved => { applyOverview(saved); done(); })}
        onReauthenticate={reauthenticate}
        onSetWatchDestinations={setWatchDestinations}
        onReorderSlot={reorderSlot}
        onManageServer={slotId => setAdminSlotId(slotId)}
        onRemoveSlot={disconnectSingleSlot}
        onTogglePlugin={togglePlugin}
        onConfigureCatalog={editCatalog}
      />
    )}
    {!covered && connecting && <Modal title={connectionTitle} hideTitle className="mm-connect-wizard"
      dismissOnBackdrop onCancel={closeConnection}>
      <header className="library-heading">
        <button ref={connectionBack} type="button" className="login-back" disabled={busy && !challenge && !pluginsPanelOpen}
          onClick={closeConnection} aria-label={t('library:musicBack')}><Icon name="back" size={20} /></button>
        <h2>{connectionTitle}</h2>
        {!connected && !challenge && !pluginsPanelOpen && <button type="button" ref={pluginTrigger} className="secondary" disabled={busy}
          onClick={() => setPluginsPanelOpen(true)}>{t('library:managePlugins')}</button>}
      </header>
      <div className="connection-body">
        {pluginsPanelOpen && pluginTogglePanel}
        <div hidden={pluginsPanelOpen}>{connectForm}</div>
        {!enabledPlugins.length && error && <p role="alert">{t(error)}</p>}
      </div>
    </Modal>}
    {!covered && catalogOptions && <CatalogSettings plugin={catalogOptions.plugin} slotId={catalogOptions.slot?.slotId} locale={locale} busy={busy}
      error={error && t(error)} clearError={() => setError(undefined)}
      close={() => { if (!busy) { setCatalogOptions(undefined); setError(undefined); } }}
      save={(values, reset) => openCatalog(catalogOptions.plugin.id, { values, reset, slotId: catalogOptions.slot?.slotId })} />}
    {busy && !detail && !connecting && !catalogOptions && <p className="catalog-pending" role="status">{t('library:loading')}</p>}
    {error && !detail && !sourcesOpen && !connecting && <p role="alert" className="error">{t(error)}</p>}
  </section>);
}
