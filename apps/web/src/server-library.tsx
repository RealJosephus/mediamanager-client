import { BackScope, useBackAction } from '@mediamanager/app-state/back-stack';
import { useRoomSession, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { useListNavigation } from '@mediamanager/app-state/playlists';
import { LibraryPlaylists } from './library-playlists';
import { useLibraryHome, type CatalogCard, type ConnectionOverview } from '@mediamanager/app-state/home';
import { Icon } from './transport';
import { Modal } from './modal';
import { LibraryHomeScreen, HomeSkeleton } from './library-home';
import { useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { ForegroundPlayback, usePlaybackPriority } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime, type MessageKey } from '@mediamanager/i18n';
import { parseQualityDefaults, qualitySettings, type QualityDefaults } from '@mediamanager/app-state/quality-preferences';
import { useLocalePreferences } from '@mediamanager/app-state/preferences';
import { useAppliedLocales, useMessages } from '@mediamanager/i18n/react';
import { pluginInputValues, schemaInputError } from '@mediamanager/plugin-sdk';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  createDeviceId, openLibrarySource,
  type ConnectionSlot, type LibraryBook, type LibraryEpisode, type LibraryMovie, type LibraryNextUpPage, type LibraryPage,
  type LibrarySeries, type LibrarySeriesPage, type MergedBrowseResult, type MergedCatalogEntry,
  type RegisteredSourcePluginInfo, type WatchSyncDestination,
} from './library-source';
import { LibraryWatchHistory } from './library-watch-history';
import { downloadableEdition, LibraryDownloads } from './library-downloads';
import { OfflinePlayback } from './offline-playback';
import type { DownloadItem } from './offline-media';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { firstSeasonId, editionFor, hasWatchHistory, resolveEpisodeSource, followingEpisode as nextPlayable, type Preselection } from '@mediamanager/app-state/video';
import type { SourceMediaCard } from '@mediamanager/plugin-sdk';
import { DetailSheet, EditionPlayer, Episode, Preplay, Related, Summary, Synopsis, TechnicalInfo, TrackPicker } from './video-detail';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { StartHubView, type ScopeCapsuleProps } from './shell-bar';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
type LibrarySection = 'home' | 'movies' | 'resume' | 'shows' | 'nextUp' | 'books';
const BookReader = lazy(() => import('./book-reader'));
const LibraryLiveTv = lazy(() => import('./library-live-tv'));
const LibraryPhotos = lazy(() => import('./library-photos').then(module => ({ default: module.LibraryPhotos })));
const LibraryAdmin = lazy(() => import('./library-admin'));
const LibraryMusic = lazy(() => import('./library-music'));
const LibrarySyncPlay = lazy(() => import('./library-sync-play'));

function formatEpisodeTag(t: ReturnType<typeof useMessages>, item: { seasonNumber?: number; episodeNumber?: number; episodeNumberEnd?: number }) {
  const { seasonNumber, episodeNumber, episodeNumberEnd } = item;
  if (seasonNumber !== undefined && episodeNumber !== undefined) {
    if (episodeNumberEnd !== undefined && episodeNumberEnd > episodeNumber) {
      return t('library:episodeRange', { season: seasonNumber, episode: episodeNumber, end: episodeNumberEnd });
    }
    return t('library:episodeCode', { season: seasonNumber, episode: episodeNumber });
  }
  if (episodeNumber !== undefined) return t('library:episodeNumber', { episode: episodeNumber });
  return '';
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

export function ServerLibrary({ openSource = openLibrarySource, playback, quickStart, files, localItems, spaces, connectOnEntry, foreground = true }: {
  localItems?: readonly import('./search-sources').LocalSearchItem[];
  foreground?: boolean;
  connectOnEntry?: boolean;
  quickStart?: ReactNode;
  files?(): void;
  spaces?: ReactNode;
  openSource?: () => Source;
  playback?: LibraryPlaybackBackend;
} = {}) {
  const t = useMessages();
  const source = useRef<Source | null>(null);
  const localePrefs = useLocalePreferences(source.current);
  const locales = useAppliedLocales(localePrefs.values);
  const locale = locales.uiLocale;
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const pendingDeviceId = useRef<string | undefined>(undefined);
  const deviceSignIn = useDeviceSignIn();

  const [plugins, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState<string>('');
  const [fieldValues, setFieldValues] = useState<PluginFieldValues>({});
  const [fieldError, setFieldError] = useState<string>();
  const [sourceLabel, setSourceLabel] = useState('');
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState(false);

  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [watchDestinations, setWatchDestinations] = useState<readonly WatchSyncDestination[]>([]);
  const [activeSlotId, setActiveSlotId] = useState<string | undefined>();
  const [mergedMode, setMergedMode] = useState(false);
  const [preferredSlotId, setPreferredSlotId] = useState<string>();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [renewing, setRenewing] = useState<ConnectionSlot>();
  const [notice, setNotice] = useState('');
  const [showForm, setShowForm] = useState(!!connectOnEntry || !quickStart);
  const [revision, setRevision] = useState(0);
  const [autoplay, setAutoplay] = useState(false);
  const [addingSource, setAddingSource] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [startHubOpen, setStartHubOpen] = useState(false);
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
  const [episodes, setEpisodes] = useState<readonly LibraryEpisode[]>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [playing, setPlaying] = useState(false);
  const [preselection, chooseTrack] = useState<{ key: string; selected: Preselection }>();
  const [trail, setTrail] = useState<{ movie?: LibraryMovie; series?: LibrarySeries; seasonId?: string;
    episodes?: readonly LibraryEpisode[]; merged?: MergedCatalogEntry }[]>([]);
  const [busy, setBusy] = useState(true), [error, setError] = useState<LibraryMessage>();
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [invalidated, setInvalidated] = useState<ReadonlyMap<string, number>>(() => new Map());
  const noticeRevision = useRef(0);
  const [adminRevisions, setAdminRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());

  const title = useRef<HTMLHeadingElement>(null), seriesTitle = useRef<HTMLHeadingElement>(null);
  const selected = useRef<HTMLButtonElement | null>(null), selectedSeries = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);

  const enabledPlugins = plugins.filter(plugin => plugin.enabled);
  const selectedPlugin = enabledPlugins.find(plugin => plugin.id === selectedPluginId) ?? enabledPlugins[0];
  const connected = slots.length > 0;
  const keepLibrary = foreground || connected;
  useEffect(() => {
    if (foreground && connectOnEntry && !connected) setShowForm(true);
    if (!foreground) {
      setAutoplay(false);
      setMusicOpen(false);
    }
  }, [foreground, connectOnEntry]);
  const activeSlot = slots.find(slot => slot.slotId === activeSlotId) ?? slots.find(slot => slot.playable) ?? slots[0];
  const adminSlot = slots.find(slot => slot.slotId === adminSlotId && slot.capabilities.includes('declarativeAdmin'));
  const origin = source.current;
  const syncApi = useMemo<SyncLibraryView | undefined>(() => origin ? ({
    open: origin.openGroup,
    details: (id, slotId) => origin.call('details', id, undefined, slotId),
    search: (term, offset, slotId, seriesId) => origin.call('searchSyncItems', slotId, term, offset, seriesId),
  }) : undefined, [origin]);
  const sync = useRoomSession(syncApi, slots.filter(slot => slot.enabled && slot.playable && !slot.isApiKeyAdmin
    && !unavailable.includes(slot.slotId) && slot.capabilities.includes('syncPlay')));
  const { slot: groupSlot, available: groupSlots, state: syncState } = sync;
  const groupSlotId = sync.visible ? groupSlot?.slotId : undefined;
  const group = syncState?.group, groupPlaying = !!syncState?.playback;
  const groupLabel = group ? t('library:groupStatus', { name: group.name, count: group.participants.length })
    : sync.canRejoin ? t('library:groupRejoin') : syncState?.rejoinId ? t('library:groupDisconnected') : undefined;
  const roomStatus = !sync.visible && groupLabel && <button className="room-status" aria-label={groupLabel} disabled={syncState?.pending}
    onClick={sync.resume}><Icon name="people" /><bdi>{groupLabel}</bdi></button>;
  const accountLabel = activeSlot?.username || activeSlot?.serverName || null;
  const mediaSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const personal = mediaSlots.filter(slot => slot.playable);
  const hasMultipleSlots = personal.length > 1;
  const home = useLibraryHome(source.current?.home, { slots, activeSlotId, preferredSlotId, merged: mergedMode, unavailable },
    { locale, television: false }, String(revision));
  const lists = useListNavigation(home);
  function applyOverview(saved: ConnectionOverview) {
    setSlots(saved.slots);
    setPreferredSlotId(saved.preferredSlotId);
    setUnavailable(saved.unavailable);
    setActiveSlotId(saved.activeSlotId);
    setMergedMode(saved.merged);
  }
  function returnHome() {
    setStartHubOpen(false);
    setTrail([]); setSection('home'); setMovie(undefined); setSeries(undefined); setBook(undefined);
    setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
    setPage(undefined); setMergedPage(undefined); setBookPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined);
    setSeasonId(undefined); setEpisodes(undefined); setAutoplay(false);
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch(''); setBookDraft(''); setBookSearch('');
    selected.current = null; selectedSeries.current = null;
  }
  const hasMetadataOnly = mediaSlots.length === 1 && !mediaSlots[0]?.playable;
  const effectiveMerged = mergedMode && hasMultipleSlots && (section === 'movies' || section === 'shows');
  const mergedView = effectiveMerged || (hasMetadataOnly && (section === 'movies' || section === 'shows'));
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
        const initial = list.find(plugin => plugin.enabled);
        if (firstLoad && initial) {
          setSelectedPluginId(initial.id);
          setFieldValues(defaultValuesForSchema(initial.uiSchema));
        }
        applyOverview(saved);
        if (restore) { returnHome(); setRevision(value => value + 1); }
        if (!saved.slots.some(slot => slot.playable && !slot.isApiKeyAdmin && slot.capabilities.includes('music'))) setMusicOpen(false);
        setDownloadSlotId(id => saved.slots.some(slot => slot.slotId === id) ? id : undefined);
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
        const media = saved.slots.filter(slot => !slot.isApiKeyAdmin);
        if (canDownload && !navigator.onLine) {
          const eligible = media.filter(slot => slot.enabled && slot.userId && slot.playable && slot.capabilities.includes('offlineDownload'));
          if (eligible.length) {
            setDownloadSlotId((eligible.find(slot => slot.slotId === saved.activeSlotId) ?? eligible[0])!.slotId);
            return;
          }
        }
        if (saved.landing === 'administration') {
          setSourcesOpen(true);
          if (saved.slots.length === 1 && !saved.unavailable.length) setAdminSlotId(saved.slots[0]?.slotId);
        } else if (saved.landing === 'discovery') {
          const result = await worker.call('browseMerged', 'movie');
          if (active && request === revision) { setSection('movies'); setMergedPage(result); }
        }
      } catch (reason) {
        if (active && revision === request) setError(reason instanceof Error && reason.message === 'unauthorized'
          ? 'library:expired' : 'library:requestError');
      } finally {
        if (active && revision === request && initializing) {
          initializing = false;
          setBusy(false);
        }
      }
    }

    void worker.call('setLocale', locales.metadataLocale).catch(() => {});
    void readLibrary(false);
    worker.subscribe(() => { if (active) void readLibrary(true); });
    worker.subscribeRealtime(notice => {
      if (!active || notice.type === 'disconnected') return;
      const version = ++noticeRevision.current;
      if (notice.type === 'configuration-changed') {
        setRevision(value => value + 1);
        setAdminRevisions(previous => new Map(previous).set(notice.slotId, version));
        return;
      }
      setInvalidated(previous => new Map(previous).set(notice.slotId, version));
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
        if ([...invalidated.keys()].some(id => mergedMode || id === activeSlotId)) setRevision(value => value + 1);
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
        const detail = await worker.call('seriesSeasons', showId, scopedSlotId);
        const season = detail.display === 'episodes' ? undefined : detail.seasons.find(entry => entry.id === seasonId)?.id ?? firstSeasonId(detail);
        const refreshed = await worker.call('seasonEpisodes', showId, season, scopedSlotId);
        if (active) { setSeries(detail); setSeasonId(season); setEpisodes(refreshed); }
      } else if (mergedView) {
        const domain = section === 'shows' ? 'series' : 'movie';
        const warnings = new Set<string>();
        let totalCountKnown = true;
        const result = await refreshVisiblePages(async offset => {
          const page = await worker.call('browseMerged', domain, domain === 'series' ? seriesSearch : search, { offset });
          for (const warning of page.warnings) warnings.add(warning);
          totalCountKnown &&= page.totalCountKnown;
          return { entries: page.entries, next: page.nextOffset };
        }, entry => entry.key, visibleRows, cancelled);
        if (active) setMergedPage({ entries: result.entries, nextOffset: result.next, warnings: [...warnings], totalCountKnown });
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
    search, seriesSearch, bookSearch, visibleRows, mergedMode, activeSlotId]);

  useEffect(() => {
    if (source.current) void source.current.call('setLocale', locale).catch(() => {});
  }, [locale]);

  useEffect(() => {
    if (movie || metadataOnlyItem) title.current?.focus();
    else if (series) {
      if (selected.current?.isConnected) selected.current.focus();
      else seriesTitle.current?.focus();
    } else if (selectedSeries.current) (selectedSeries.current.isConnected ? selectedSeries.current : listHeading.current)?.focus();
    else if (selected.current) (selected.current.isConnected ? selected.current : listHeading.current)?.focus();
  }, [movie?.id, movie?.slotId, metadataOnlyItem, showId, book]);

  function selectPlugin(nextId: string) {
    setFieldError(undefined);
    pendingDeviceId.current = undefined;
    setSelectedPluginId(nextId);
    const plugin = plugins.find(item => item.id === nextId);
    setFieldValues(defaultValuesForSchema(plugin?.uiSchema));
    setSourceLabel('');
  }

  function reauthenticate(slot: ConnectionSlot) {
    const plugin = plugins.find(item => item.id === slot.pluginId);
    if (!plugin) return;
    setError(undefined);
    setFieldError(undefined);
    setSelectedPluginId(plugin.id);
    pendingDeviceId.current = slot.deviceId;
    setFieldValues({ ...defaultValuesForSchema(plugin.uiSchema),
      ...slot.address && { address: slot.address }, ...slot.username && { username: slot.username },
      ...slot.isApiKeyAdmin && { loginMethod: 'api-key' } });
    setSourceLabel(slot.serverName); setRenewing(slot);
    setSourcesOpen(true); setAddingSource(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.server-login input[type=password], .server-login input')?.focus());
  }

  function resetForm() {
    setRenewing(undefined);
    setFieldError(undefined);
    pendingDeviceId.current = undefined;
    setFieldValues(defaultValuesForSchema(selectedPlugin?.uiSchema));
    setSourceLabel('');
  }

  function reset() {
    sync.hide();
    setDownloadSlotId(undefined);
    setLiveOpen(false);
    setSlots([]); setActiveSlotId(undefined); setMergedMode(false); setAddingSource(false); setSourcesOpen(false);
    setStartHubOpen(false);
    setShowForm(true); setUnavailable([]); setPreferredSlotId(undefined); setNotice('');
    setSection('home'); setPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined); setMergedPage(undefined);
    setActiveMergedEntry(undefined); setMetadataOnlyItem(undefined);
    setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined); setMovie(undefined);
    setBook(undefined); setBookPage(undefined); setBookDraft(''); setBookSearch('');
    setDraft(''); setSearch(''); setSeriesDraft(''); setSeriesSearch('');
    resetForm();
    selected.current = null; selectedSeries.current = null;
  }

  async function run<T>(work: (active: Source) => Promise<T>, apply: (result: T) => void) {
    if (busy) return;
    setError(undefined); setBusy(true);
    let active = source.current;
    try {
      active = source.current ??= openSource();
      const result = await work(active);
      if (source.current === active) apply(result);
    } catch (reason) {
      if (source.current !== active) return;
      const code = reason instanceof Error ? reason.message : '';
      if (code === 'unauthorized' && connected && !addingSource) {
        setSourcesOpen(true);
        setError('library:expired');
        setBusy(false);
      } else {
        setError(code === 'identity-mismatch' ? 'library:differentIdentity' : code === 'address' ? 'library:addressError' : code === 'unauthorized' ? 'library:loginError'
          : code === 'forbidden' ? 'library:forbidden' : code === 'response' ? 'library:responseError'
          : code === 'device-sign-in-expired' ? 'library:deviceSignInExpired'
          : code === 'device-sign-in-unavailable' ? 'library:deviceSignInUnavailable' : 'library:requestError');
      }
    } finally { if (source.current === active) setBusy(false); }
  }

  function togglePlugin(pluginId: string, enabled: boolean) {
    void run(async active => {
      const nextList = await active.call('setPluginEnabled', pluginId, enabled);
      const slotList = await active.call('connectionOverview');
      return { nextList, slotList };
    }, ({ nextList, slotList }) => {
      setPlugins(nextList);
      applyOverview(slotList);
      returnHome();
      if (connected && !slotList.slots.length) reset();
      const nextEnabled = nextList.filter(item => item.enabled);
      if (!nextEnabled.some(item => item.id === selectedPluginId)) {
        const fallback = nextEnabled[0];
        setSelectedPluginId(fallback?.id ?? '');
        setFieldValues(defaultValuesForSchema(fallback?.uiSchema));
      }
    });
  }

  function connectSource(withCode = false) {
    if (!selectedPlugin) return;
    const issue = withCode ? undefined : schemaInputError(selectedPlugin.uiSchema, fieldValues);
    setFieldError(issue);
    if (issue) return;
    void run(async active => {
      const request = {
        pluginId: selectedPlugin.id, reauthenticateSlotId: renewing?.slotId,
        values: pluginInputValues(selectedPlugin.uiSchema, fieldValues, false),
        deviceId: pendingDeviceId.current ??= createDeviceId(),
        serverName: sourceLabel.trim() || undefined,
      };
      const created = withCode ? await deviceSignIn.connect({
        beginDeviceSignIn: input => active.call('beginDeviceSignIn', input),
        pollDeviceSignIn: id => active.call('pollDeviceSignIn', id),
        cancelDeviceSignIn: id => active.call('cancelDeviceSignIn', id),
      }, request) : await active.call('connectSlot', request);
      if (!created) return;
      const list = await active.call('connectionOverview');
      const discovery = list.landing === 'discovery' ? await active.call('browseMerged', 'movie', '') : undefined;
      return { created, list, discovery };
    }, result => {
      if (!result) return;
      const { created, list, discovery } = result;
      resetForm();
      setAddingSource(false);
      setSourcesOpen(created.isApiKeyAdmin);
      applyOverview(list);
      setRevision(value => value + 1);
      returnHome();
      if (created.isApiKeyAdmin) { setAdminSlotId(created.slotId); return; }
      if (discovery) { setSection('movies'); setMergedPage(discovery); }
    });
  }

  function browseMovies(query: string, offset = 0, resumeList = section === 'resume', targetSlotId = activeSlotId, useMerged = mergedMode) {
    if (!resumeList && (useMerged && hasMultipleSlots || hasMetadataOnly)) {
      void run(active => active.call('browseMerged', 'movie', query, { offset }), result => {
        setSearch(query); setSection('movies');
        setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
        setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        setMergedPage(current => {
          if (!offset || !current) return result;
          const keys = new Set(current.entries.map(entry => entry.key));
          return {
            ...result,
            warnings: [...new Set([...current.warnings, ...result.warnings])],
            entries: current.entries.concat(result.entries.filter(entry => !keys.has(entry.key))),
          };
        });
      });
      return;
    }
    void run(active => active.call('browse', query, offset, resumeList, targetSlotId), result => {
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

  function browseShows(query: string, offset = 0, targetSlotId = activeSlotId, useMerged = mergedMode) {
    if (useMerged && hasMultipleSlots || hasMetadataOnly) {
      void run(active => active.call('browseMerged', 'series', query, { offset }), result => {
        setSeriesSearch(query); setSection('shows');
        setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
        setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        setMergedPage(current => {
          if (!offset || !current) return result;
          const keys = new Set(current.entries.map(entry => entry.key));
          return {
            ...result,
            warnings: [...new Set([...current.warnings, ...result.warnings])],
            entries: current.entries.concat(result.entries.filter(entry => !keys.has(entry.key))),
          };
        });
      });
      return;
    }
    void run(active => active.call('browseSeries', query, offset, targetSlotId), result => {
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
    void run(active => active.call('nextUp', offset, targetSlotId), result => {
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
    void run(active => active.call('browseBooks', query, offset, slot), result => {
      setSection('books');
      setBookSearch(query);
      setBookPage(current => {
        if (!offset || !current || current.slotId !== result.slotId) return result;
        const ids = new Set(current.entries.map(entry => entry.id));
        return { ...result, entries: current.entries.concat(result.entries.filter(entry => !ids.has(entry.id))) };
      });
    });
  }

  function openSeries(id: string, slotId = activeSlotId) {
    void run(async active => {
      const show = await active.call('seriesSeasons', id, slotId);
      const firstSeason = firstSeasonId(show);
      const list = await active.call('seasonEpisodes', id, firstSeason, slotId);
      return { show, firstSeason, list };
    }, ({ show, firstSeason, list }) => {
      selected.current = null;
      setSeries(show); setSeasonId(firstSeason); setEpisodes(list);
    });
  }

  function openMergedEntry(entry: MergedCatalogEntry) {
    if (entry.metadataOnlyFallback || !entry.playable) {
      void run(async active => {
        const updatedEntry = await active.call('resolveMergedEntry', entry);
        const primary = updatedEntry.playableSources[0];
        if (!primary) return { entry: updatedEntry, resolved: undefined };
        if (entry.domain === 'series') {
          const show = await active.call('seriesSeasons', primary.itemId, primary.slotId);
          const firstSeason = firstSeasonId(show);
          const list = await active.call('seasonEpisodes', primary.itemId, firstSeason, primary.slotId);
          return { entry: updatedEntry, resolved: { kind: 'series' as const, show, firstSeason, list } };
        }
        const detail = await active.call('details', primary.itemId, undefined, primary.slotId);
        return { entry: updatedEntry, resolved: { kind: 'movie' as const, detail } };
      }, ({ entry: nextEntry, resolved }) => {
        setActiveMergedEntry(nextEntry);
        if (!resolved) { setMetadataOnlyItem(nextEntry); return; }
        if (resolved.kind === 'series') {
          selected.current = null;
          setSeries(resolved.show); setSeasonId(resolved.firstSeason); setEpisodes(resolved.list);
        } else {
          setMovie(resolved.detail);
        }
      });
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
    void run(active => active.call('seasonEpisodes', series.id, nextSeasonId, series.slotId), list => {
      setSeasonId(nextSeasonId); setEpisodes(list);
    });
  }

  function reorderSlot(slotId: string, delta: -1 | 1) {
    void run(async active => {
      await active.call('moveSlot', slotId, delta);
      return active.call('connectionOverview');
    }, list => { applyOverview(list); returnHome(); });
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
        if (fallback) setNotice(t('home:preferredChanged', { name: fallback.serverName }));
      }
      applyOverview(list); returnHome();
      setSourcesOpen(list.landing === 'administration');
    });
  }

  function changeScope(nextScope: string) {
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
    selected.current = trigger;
    if (groupPlaying && (['channel', 'recording', 'program'].includes(card.kind) || action === 'download')) {
      setNotice(t('library:groupLiveError')); sync.resume(); return;
    }
    if (card.kind === 'playlist' || card.kind === 'collection') {
      lists.push({ slot: slotId, id: card.id, title: card.title });
      return;
    }
    if (action === 'series' && card.seriesId || card.kind === 'series' || card.kind === 'season') {
      selectedSeries.current = trigger;
      openSeries(card.seriesId ?? card.id, slotId);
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
        setAutoplay(!group && action === 'play'); setMovie(detail);
      });
    }
  }

  const currentEpisodeIndex = movie && episodes ? episodes.findIndex(entry => entry.id === movie.id) : -1;
  const followingEpisode = currentEpisodeIndex >= 0 && episodes
    ? episodes.slice(currentEpisodeIndex + 1).find(entry => !entry.missing) : undefined;
  const detailSlot = slots.find(slot => slot.slotId === (movie?.slotId ?? series?.slotId));
  const display = home.accounts.find(item => item.slot.slotId === detailSlot?.slotId)?.model.settings;
  const editionKey = JSON.stringify([movie?.slotId, movie?.id, movie?.versionId]);
  const tracks = preselection?.key === editionKey ? preselection.selected : {};
  function popRelated() {
    const previous = trail.at(-1);
    if (!previous) return false;
    void run(async () => { await release.current?.(); }, () => {
      setMovie(previous.movie); setSeries(previous.series); setEpisodes(previous.episodes); setSeasonId(previous.seasonId);
      setAutoplay(false); setActiveMergedEntry(previous.merged); setTrail(stack => stack.slice(0, -1));
    });
    return true;
  }
  function related(card: SourceMediaCard, trigger: HTMLButtonElement) {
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
      if (card.kind === 'series') {
        const show = await active.call('seriesSeasons', card.id, slot);
        const season = firstSeasonId(show);
        return { show, season, list: await active.call('seasonEpisodes', card.id, season, slot) };
      }
      return { next: await active.call('details', card.id, card.versionId, slot) };
    }, result => {
      setTrail(stack => [...stack, { movie, series, episodes, seasonId, merged: activeMergedEntry }]);
      setSeries(result.show); setSeasonId(result.season); setEpisodes(result.list);
      setMovie(result.next); setActiveMergedEntry(undefined); setAutoplay(!group && (card.kind === 'trailer' || card.kind === 'video'));
      selected.current = trigger;
    });
  }
  function advance() {
    if (!movie) return;
    void run(async active => {
      await release.current?.();
      const next = await nextPlayable(active.episodes, movie, series && episodes ? { detail: series, seasonId, episodes } : undefined);
      const detail = next ? await active.call('details', next.next.id, undefined, movie.slotId)
        : await active.call('details', movie.id, movie.versionId, movie.slotId);
      return { next, detail };
    }, ({ next, detail }) => {
      if (series && next) { setEpisodes(next.episodes); setSeasonId(next.seasonId); }
      setAutoplay(!!next); setMovie(detail);
      if (!next) home.refresh();
    });
  }
  const headingKey: LibraryMessage = section === 'books' ? 'library:books' : section === 'resume' ? 'library:continueWatching'
    : section === 'shows' ? 'library:shows' : section === 'nextUp' ? 'library:nextUp' : 'library:movies';
  const backKey: LibraryMessage = (trail.at(-1)?.movie && !series || section === 'home' && !series) ? 'library:musicBack' : series ? 'library:backToEpisodes'
    : section === 'nextUp' ? 'library:backToNextUp' : 'library:back';
  const detailEpisodeCode = movie && movie.type === 'episode' ? formatEpisodeTag(t, movie) : '';
  const hasPlayableSlot = slots.some(slot => slot.playable);
  const readerSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('reader'));
  const photoSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('photos'));
  const downloadSlots = canStoreDownloads ? slots.filter(slot => slot.enabled && slot.userId && !slot.isApiKeyAdmin && slot.playable && slot.capabilities.includes('offlineDownload')) : [];
  const downloadSlot = downloadSlots.find(slot => slot.slotId === downloadSlotId);
  const download = movie && downloadSlots.some(slot => slot.slotId === movie.slotId) ? downloadableEdition(movie) : undefined;
  const liveSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('liveTvDvr'));
  const musicSlots = mediaSlots.filter(slot => slot.enabled && slot.playable && slot.capabilities.includes('music'));
  const showMergedList = Boolean(mergedPage && (effectiveMerged || (!hasPlayableSlot && (section === 'movies' || section === 'shows'))));

  const pluginTogglePanel = plugins.length > 0 && <section className="sources-panel" aria-label={t('library:installedPlugins')}>
    <strong>{t('library:installedPlugins')}</strong>
    <div className="sources-list">
      {plugins.map(plugin => <SettingSwitch key={plugin.id}
        label={plugin.playable ? plugin.name : `${plugin.name} · ${t('library:metadataOnlyBadge')}`}
        checked={plugin.enabled}
        disabled={busy}
        onChange={next => togglePlugin(plugin.id, next)} />)}
    </div>
  </section>;

  const challenge = deviceSignIn.challenge;
  useBackAction('library', !foreground ? undefined : connected && startHubOpen ? () => setStartHubOpen(false)
    : connected && hasPlayableSlot && section !== 'home' ? returnHome
    : !connected && (pluginsPanelOpen || showForm && quickStart) ? () => {
      if (pluginsPanelOpen) setPluginsPanelOpen(false);
      else if (!busy) { setShowForm(false); resetForm(); }
    } : undefined);
  useBackAction('confirmation', foreground && challenge ? () => deviceSignIn.cancel() : undefined);
  const connectForm = challenge ? <section className="server-login" aria-label={t('library:deviceSignIn')}>
    {deviceSignIn.image && challenge.qrUrl && <>
      <img alt={t('library:deviceSignInQrAlt')} width="240" height="240" style={{ maxWidth: '100%', height: 'auto' }}
        src={'data:image/png;base64,' + btoa(Array.from(deviceSignIn.image, b => String.fromCharCode(b)).join(''))} />
      <p><bdi>{t('library:deviceSignInQrScan', { host: new URL(challenge.qrUrl).hostname })}</bdi></p>
    </>}
    {challenge.code && <output className="device-sign-in-code" aria-live="polite" dir="ltr">{challenge.code}</output>}
    {(!challenge.qrUrl || challenge.verificationUrl) && <p>{challenge.verificationUrl
      ? t('library:deviceSignInOnline', { address: challenge.verificationUrl }) : t('library:deviceSignInLocal')}</p>}
    <p role="status">{t('library:deviceSignInPending')}</p>
    <button type="button" className="secondary" autoFocus onClick={deviceSignIn.cancel}>{t('common:cancel')}</button>
  </section> : !enabledPlugins.length ? <p>{t('library:noEnabledPlugins')}</p> : <form className="server-login" onSubmit={event => {
    event.preventDefault(); connectSource();
  }}>
    <ChoiceMenu<string> label={t('library:sourcePlugin')} value={selectedPlugin?.id} disabled={busy || !!renewing}
      choices={enabledPlugins.map(plugin => ({
        value: plugin.id,
        label: plugin.playable ? plugin.name : `${plugin.name} · ${t('library:metadataOnlyBadge')}`,
      }))}
      onChange={selectPlugin} />
    {selectedPlugin?.uiSchema && <PluginFields key={selectedPlugin.id} schema={selectedPlugin.uiSchema} locale={locale} scope={selectedPlugin.id}
      values={fieldValues} change={(id, value) => { setFieldError(undefined); setFieldValues(prev => ({ ...prev, [id]: value })); }} busy={busy} />}
    {fieldError && <p role="alert">{fieldError}</p>}
    {renewing && <p dir="auto">{[renewing.serverName, renewing.username].filter(Boolean).join(' · ')}</p>}
    {connected && !renewing && <label>{t('library:sourceLabel')}<input value={sourceLabel} onChange={event => setSourceLabel(event.target.value)} /></label>}
    <div className="library-detail-actions">
      <button className="primary" disabled={busy}>{renewing ? t('home:reconnect') : connected ? t('library:addSource') : t('library:signIn')}</button>
      {!renewing?.isApiKeyAdmin && selectedPlugin?.capabilities.includes('deviceSignIn') && <button type="button" className="secondary" disabled={busy}
        onClick={() => connectSource(true)}>{t('library:deviceSignIn')}</button>}
      {connected && <button type="button" className="secondary" disabled={busy}
        onClick={() => { setAddingSource(false); resetForm(); }}>{t('library:cancelAddSource')}</button>}
    </div>
  </form>;

  if (!keepLibrary) return null;
  const expanded = foreground && musicOpen && musicSlots.length > 0 && !musicPriority.occupied;
  const panel = foreground && secondary();
  const covered = !foreground || expanded || !!panel;
  function withMusic(page: ReactNode) {
    return <BackScope active={foreground}>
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
        <LibraryMusic lists={lists} target={musicTarget} consumed={() => setMusicTarget(undefined)} source={source.current} slots={musicSlots} currentSlot={activeSlotId} playback={playback}
          expanded={musicOpen} expand={setMusicOpen} occupied={musicPriority.occupied} formatTime={locales.formatTime} />
      </Suspense>}
      {foreground && lists.route && lists.account && source.current && !sourcesOpen &&
        (lists.route.itemIds || !expanded && !book && !movie && !series && !photosOpen && !liveOpen && !downloadSlotId && !adminSlot && !sync.visible) &&
        <LibraryPlaylists key={JSON.stringify([lists.route.slot, lists.route.id, lists.route.itemIds, lists.account.model.revision])}
          account={lists.account} client={source.current.playlists} navigation={lists} route={lists.route}
          busy={busy} problem={error ? t(error) : undefined} open={entry => openCard(entry, 'open', null)} />}
    </BackScope>;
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
  const tools = <div className="library-nav">
    {mediaSlots.length > 0 && <>
      <button className="secondary" disabled={busy} onClick={() => browseMovies(search, 0, false)}>{t('library:allMovies')}</button>
      {hasPlayableSlot && <button className="secondary" disabled={busy} onClick={() => browseMovies(search, 0, true)}>{t('library:continueWatching')}</button>}
      <button className="secondary" disabled={busy} onClick={() => browseShows(seriesSearch, 0)}>{t('library:shows')}</button>
      {hasPlayableSlot && <button className="secondary" disabled={busy} onClick={() => browseNextUp(0)}>{t('library:nextUp')}</button>}
    </>}
    {home.accounts.filter(row => row.model.playlists).map(({ slot }) => <button key={slot.slotId} className="secondary"
      disabled={busy} onClick={() => lists.push({ slot: slot.slotId })}>
      {t('catalog:playlistTitle')}{mergedMode && ' · ' + [slot.serverName, slot.username].filter(Boolean).join(' · ')}</button>)}
    {readerSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => browseBooks(bookSearch)}>{t('library:books')}</button>}
    {photoSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => setPhotosOpen(true)}>{t('player:photos')}</button>}
    {musicSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => setMusicOpen(true)}>{t('library:music')}</button>}
  </div>;
  const downloads = !groupPlaying && downloadSlots.length ? () => { setStartHubOpen(false); setDownloadSlotId((downloadSlots.find(slot => slot.slotId === activeSlotId) ?? downloadSlots[0])!.slotId); } : undefined;
  const detail = !!movie || !!series || !!metadataOnlyItem;
  const inHome = section === 'home' && hasPlayableSlot;
  const capsuleProps: ScopeCapsuleProps = {
    scopeLabel: startHubOpen ? t('home:start') : mergedMode ? t('library:allSources') : (activeSlot?.serverName ?? accountLabel ?? t('home:start')),
    inStartHub: startHubOpen,
    slots,
    activeSlotId,
    preferredSlotId,
    mergedMode,
    onStartHub: () => setStartHubOpen(open => !open),
    onLocalMedia: files,
    onSelectScope: selectCapsuleScope,
    onAddSource: () => { setStartHubOpen(false); resetForm(); setAddingSource(true); setSourcesOpen(true); },
    onOpenSettings: () => { setSourcesOpen(true); setAddingSource(false); resetForm(); },
  };
  return withMusic(<section className={'server-library' + (connected && !detail && !covered ? ' catalog-shell' : !connected && !showForm ? ' start-shell' : '')} aria-busy={busy}>
    {!connected && !showForm ? <>
      <StartHubView
        connected={false}
        busy={busy}
        slots={slots}
        preferredSlotId={preferredSlotId}
        spaces={!busy ? spaces : undefined}
        fallbackQuickStart={quickStart}
        pluginsPanel={pluginsPanelOpen ? pluginTogglePanel : undefined}
        onConnect={() => setShowForm(true)}
        onTogglePlugins={() => setPluginsPanelOpen(open => !open)}
        onSelectScope={selectCapsuleScope}
        onLocalMedia={files}
      />
      {busy && <HomeSkeleton />}
    </> : !connected ? <>
      {quickStart && <button type="button" className="secondary" onClick={() => { setShowForm(false); resetForm(); }}>
        <Icon name="back" />{t('home:home')}</button>}
      <div className="library-heading">
        <h1>{t('library:connect')}</h1>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => setPluginsPanelOpen(open => !open)}>{t('library:managePlugins')}</button>
      </div>
      {pluginsPanelOpen && pluginTogglePanel}
      {connectForm}
    </> : <>
      {source.current && <div hidden={detail}>
        <LibraryHomeScreen key={mergedMode ? 'merged' : activeSlotId} covered={covered || detail} roomStatus={roomStatus} lists={lists} home={home} source={source.current} merged={mergedMode} active={inHome && !startHubOpen} busy={busy} tools={tools}
          capsule={capsuleProps}
          openCard={openCard} download={downloads} files={files} localItems={localItems} offline={downloads ? { slots: downloadSlots.map(slot => slot.slotId),
            open: item => void run(active => active.call('openDownloadedFile', item), setLocalResult) } : undefined}
          spaces={spaces} live={!groupPlaying && liveSlots.length ? () => { setStartHubOpen(false); setLiveOpen(true); } : undefined}
          reconnect={reauthenticate} retry={() => void run(async active => {
            await active.call('restorePersistedState'); return active.call('connectionOverview');
          }, list => { applyOverview(list); home.refresh(); })}
          manage={id => { setStartHubOpen(false); setAdminSlotId(id); }} profile={accountLabel ?? ''} count={slots.length} onHome={returnHome}
          sources={() => { setSourcesOpen(open => !open); setAddingSource(false); resetForm(); }} />
        {startHubOpen && !covered && (
          <StartHubView
            connected
            busy={busy}
            slots={slots}
            preferredSlotId={preferredSlotId}
            spaces={spaces}
            onConnect={() => { setStartHubOpen(false); resetForm(); setAddingSource(true); setSourcesOpen(true); }}
            onOpenSettings={() => { setStartHubOpen(false); setSourcesOpen(true); setAddingSource(false); resetForm(); }}
            onSelectScope={selectCapsuleScope}
            onLocalMedia={files}
            onOpenMusic={musicSlots.length ? () => { setStartHubOpen(false); setMusicOpen(true); } : undefined}
            onOpenBooks={readerSlots.length ? () => { setStartHubOpen(false); browseBooks(bookSearch); } : undefined}
            onOpenPhotos={photoSlots.length ? () => { setStartHubOpen(false); setPhotosOpen(true); } : undefined}
            onOpenDownloads={downloads}
          />
        )}
      </div>}
      {notice && <p role="status">{notice}</p>}
      {!covered && sourcesOpen && <Modal title={t('library:sources')} className="profile-modal"
        onCancel={() => { if (!busy) { setSourcesOpen(false); setAddingSource(false); resetForm(); } }}>
        <section className="sources-panel" aria-label={t('library:sources')}>
        <div className="sources-panel-header">
          <button type="button" className="secondary" disabled={busy}
            onClick={() => { resetForm(); setAddingSource(true); }}>{t('library:addSource')}</button>
          <button className="secondary" disabled={busy}
            onClick={() => void run(async active => { await release.current?.(); await active.call('signOut'); }, reset)}>{t('library:signOut')}</button>
          <button className="secondary" disabled={busy}
            onClick={() => { setSourcesOpen(false); setAddingSource(false); resetForm(); }}>{t('common:close')}</button>
          {hasMultipleSlots && <ChoiceMenu<string> label={t('library:activeSource')}
            value={mergedMode ? '__merged__' : (activeSlotId ?? slots[0]?.slotId)} disabled={busy}
            choices={[
              { value: '__merged__', label: t('library:allSources') },
              ...slots.filter(slot => slot.playable).map(slot => ({ value: slot.slotId, label: slot.serverName })),
            ]}
            onChange={changeScope} />}
        </div>
        {addingSource && connectForm}
        {groupSlots.map(slot => <button key={slot.slotId} className="secondary" disabled={busy} onClick={() => { setSourcesOpen(false); sync.open(slot.slotId); }}>
          {t('library:syncPlay')}{groupSlots.length > 1 && ' · ' + [slot.serverName, slot.username].filter(Boolean).join(' · ')}
        </button>)}
        <ol className="sources-list">
          {slots.map((slot, index) => {
            const watchDestination = watchDestinations.find(choice => choice.originSlotId === slot.slotId);
            return <li key={slot.slotId}>
            <div className="source-meta">
              <span className="source-rank">#{index + 1}</span>
              <span dir="auto">{slot.serverName}</span>
              {slot.username && <span dir="auto">{slot.username}</span>}
              {!slot.playable && <span className="source-badge">{slot.isApiKeyAdmin ? t('home:admin') : t('library:metadataOnlyBadge')}</span>}
            </div>
            <div className="source-actions">
              {slot.playable && (preferredSlotId === slot.slotId ? <span className="source-badge">{t('home:preferred')}</span> :
                <button type="button" className="secondary" disabled={busy || unavailable.includes(slot.slotId)}
                  onClick={() => prefer(slot.slotId)}>{t('home:setPreferred')}</button>)}
              <button type="button" className="secondary" disabled={busy} onClick={() => reauthenticate(slot)}>{t('home:reconnect')}</button>
              {watchDestination && <ChoiceMenu<string> label={t('library:watchSyncOrigin', { name: slot.serverName + (slot.username ? ` (${slot.username})` : '') })}
                value={watchDestination.targetSlotId ?? ''} disabled={busy}
                choices={[{ value: '', label: t('common:off') }, ...watchDestination.candidates.map(candidate => ({ value: candidate.slotId, label: candidate.label }))]}
                onChange={target => void run(active => active.call('setWatchSyncDestination', slot.slotId, target || null), setWatchDestinations)} />}
              {slots.length > 1 && <>
                <button type="button" className="secondary" disabled={busy || index === 0}
                  onClick={() => reorderSlot(slot.slotId, -1)}>{t('library:moveUp')}</button>
                <button type="button" className="secondary" disabled={busy || index === slots.length - 1}
                  onClick={() => reorderSlot(slot.slotId, 1)}>{t('library:moveDown')}</button>
              </>}
              {!unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin') && <button type="button" className="secondary" disabled={busy}
                onClick={() => setAdminSlotId(slot.slotId)}>{t('home:manage')}</button>}
              <button type="button" className="secondary" disabled={busy}
                onClick={() => disconnectSingleSlot(slot.slotId)}>{t('library:removeSource')}</button>
            </div>
            {source.current && (!playback || playback.supportsMatroskaWindows) && slot.capabilities.includes('externalMatroskaProxy') &&
              <ProfileProxySettings source={source.current} slotId={slot.slotId} busy={busy} />}
            {slot.playable && slot.capabilities.includes('approveDeviceSignIn') && <ApproveDeviceCode busy={busy}
              approve={code => source.current!.call('approveDeviceSignIn', slot.slotId, code)} />}
          </li>;
          })}
        </ol>
        {source.current && <QualitySettings source={source.current} />}
        {pluginTogglePanel}
        {error && <p role="alert" className="error">{t(error)}</p>}
      </section></Modal>}
      <div hidden={detail || inHome || startHubOpen || !mediaSlots.length}>
        <div className="library-heading">
          <h1 ref={listHeading} tabIndex={-1}>{t(headingKey)}</h1>
          {tools}
        </div>
        {section === 'movies' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseMovies(draft.trim(), 0, false); }}>
          <label>{t('library:searchMovies')}<input type="search" value={draft} onChange={event => setDraft(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>{t('library:search')}</button>
        </form>}
        {section === 'shows' && <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); browseShows(seriesDraft.trim(), 0); }}>
          <label>{t('library:searchShows')}<input type="search" value={seriesDraft} onChange={event => setSeriesDraft(event.target.value)} /></label>
          <button className="secondary" disabled={busy}>{t('library:search')}</button>
        </form>}
        {section === 'books' && bookPage && <>
          {readerSlots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={bookPage.slotId} disabled={busy}
            choices={readerSlots.map(slot => ({ value: slot.slotId, label: [slot.serverName, slot.username].filter(Boolean).join(' · ') }))}
            onChange={slotId => browseBooks(bookSearch, 0, slotId)} />}
          <form className="library-search" role="search" onSubmit={event => {
            event.preventDefault(); browseBooks(bookDraft.trim(), 0, bookPage.slotId);
          }}>
            <label>{t('library:searchBooks')}<input type="search" value={bookDraft} onChange={event => setBookDraft(event.target.value)} /></label>
            <button className="secondary" disabled={busy}>{t('library:search')}</button>
          </form>
          {bookPage.entries.length ? <ul className="mm-discovery-grid">{bookPage.entries.map(entry => <li key={entry.id}>
            <button className="mm-discovery-card" disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              void run(active => active.call('bookManifest', entry.id, bookPage.slotId), setBook);
            }}>
              <span className="mm-discovery-art">
                {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon name="book-open" size={28} />}
              </span>
              <span className="mm-discovery-caption">
                <span className="mm-discovery-title" dir="auto">{entry.title}</span>
              </span>
            </button>
          </li>)}</ul> : <p>{t('library:noBooks')}</p>}
          {bookPage.next != null && <button className="secondary" disabled={busy}
            onClick={() => browseBooks(bookSearch, bookPage.next!, bookPage.slotId)}>{t('library:loadMoreBooks')}</button>}
        </>}
        {showMergedList && mergedPage && <>
          {mergedPage.warnings.length > 0 && <p role="status">{t('library:sourceUnavailable', { names: mergedPage.warnings.join(', ') })}</p>}
          {mergedPage.entries.length ? <ul className="mm-discovery-grid">{mergedPage.entries.map(entry => {
            const sub = [entry.year, entry.metadataOnlyFallback ? t('library:metadataOnlyBadge') : entry.cardServerName].filter(Boolean).join(' · ');
            return <li key={entry.key}>
              <button className="mm-discovery-card" disabled={busy} onClick={event => {
                if (entry.domain === 'series') selectedSeries.current = event.currentTarget;
                else selected.current = event.currentTarget;
                openMergedEntry(entry);
              }}>
                <span className="mm-discovery-art">
                  {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon name="film" size={28} />}
                </span>
                <span className="mm-discovery-caption">
                  <span className="mm-discovery-title" dir="auto">{entry.title}</span>
                  {sub && <>{' '}<span className="mm-discovery-sub">{sub}</span></>}
                </span>
              </button>
            </li>;
          })}</ul> : <p>{t(section === 'shows' ? 'library:noShows' : 'library:empty')}</p>}
          {mergedPage.nextOffset != null && <button className="secondary" disabled={busy}
            onClick={() => section === 'shows' ? browseShows(seriesSearch, mergedPage.nextOffset!) : browseMovies(search, mergedPage.nextOffset!, false)}>
            {t(section === 'shows' ? 'library:loadMoreShows' : 'library:loadMore')}
          </button>}
        </>}
        {!showMergedList && (section === 'movies' || section === 'resume') && page && (page.entries.length ? <ul className="mm-discovery-grid" data-shape={section === 'resume' ? 'landscape' : undefined}>{page.entries.map(entry => {
          const sub = section === 'resume' ? formatPlaybackTime(entry.position) : (entry.year !== undefined ? String(entry.year) : '');
          const progress = section === 'resume' && entry.duration > 0 && entry.position > 0
            ? Math.min(100, Math.round((entry.position / entry.duration) * 100)) : 0;
          return <li key={entry.id}>
            <button className="mm-discovery-card" disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              setActiveMergedEntry(undefined);
              void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
            }}>
              <span className="mm-discovery-art">
                {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon name="film" size={28} />}
                {progress > 0 && <span className="card-progress" style={{ width: `${progress}%` }} />}
              </span>
              <span className="mm-discovery-caption">
                <span className="mm-discovery-title" dir="auto">{entry.title}</span>
                {sub && <>{' '}<span className="mm-discovery-sub">{sub}</span></>}
              </span>
            </button>
          </li>;
        })}</ul> : <p>{t(section === 'resume' ? 'library:noResume' : 'library:empty')}</p>)}
        {!showMergedList && (section === 'movies' || section === 'resume') && page?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseMovies(search, page.next!, section === 'resume')}>{t('library:loadMore')}</button>}
        {!showMergedList && section === 'shows' && seriesPage && (seriesPage.entries.length ? <ul className="mm-discovery-grid">{seriesPage.entries.map(entry => <li key={entry.id}>
          <button className="mm-discovery-card" disabled={busy} onClick={event => {
            selectedSeries.current = event.currentTarget;
            setActiveMergedEntry(undefined);
            openSeries(entry.id, activeSlotId);
          }}>
            <span className="mm-discovery-art">
              {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon name="tv" size={28} />}
            </span>
            <span className="mm-discovery-caption">
              <span className="mm-discovery-title" dir="auto">{entry.title}</span>
              {entry.year !== undefined && <>{' '}<span className="mm-discovery-sub">{entry.year}</span></>}
            </span>
          </button>
        </li>)}</ul> : <p>{t('library:noShows')}</p>)}
        {!showMergedList && section === 'shows' && seriesPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseShows(seriesSearch, seriesPage.next!)}>{t('library:loadMoreShows')}</button>}
        {section === 'nextUp' && nextUpPage && (nextUpPage.entries.length ? <ul className="mm-discovery-grid" data-shape="landscape">{nextUpPage.entries.map(entry => {
          const code = formatEpisodeTag(t, entry);
          const subtitle = [entry.seriesName, code, entry.title].filter(Boolean).join(' · ');
          const timeText = entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : '';
          const progress = entry.duration > 0 && entry.position > 0
            ? Math.min(100, Math.round((entry.position / entry.duration) * 100)) : 0;
          return <li key={entry.id}>
            <button className="mm-discovery-card" disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              setActiveMergedEntry(undefined);
              void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
            }}>
              <span className="mm-discovery-art">
                {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <Icon name="film" size={28} />}
                {progress > 0 && <span className="card-progress" style={{ width: `${progress}%` }} />}
              </span>
              <span className="mm-discovery-caption">
                <span className="mm-discovery-title" dir="auto">{subtitle}</span>
                {timeText && <>{' '}<span className="mm-discovery-sub">{timeText}</span></>}
              </span>
            </button>
          </li>;
        })}</ul> : <p>{t('library:noNextUp')}</p>)}
        {section === 'nextUp' && nextUpPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseNextUp(nextUpPage.next!)}>{t('library:loadMoreNextUp')}</button>}
      </div>
      {!covered && detail && <DetailSheet depth={1 + trail.length + Number(!!series && !!movie)} name={movie?.title ?? series?.title ?? metadataOnlyItem?.title ?? ''} busy={busy}
        tools={<>{roomStatus}<button className="secondary profile-pill" aria-haspopup="dialog"
          aria-label={t('library:sources') + ' (' + slots.length + ')'}
          onClick={() => { setSourcesOpen(true); setAddingSource(false); resetForm(); }}>
          <Icon name="user" /><bdi>{mergedMode ? t('library:allSources') : accountLabel}</bdi><Icon name="down" size={16} />
        </button></>}>
      {metadataOnlyItem && !movie && <article className="library-detail">
        <button className="secondary detail-back" disabled={busy} onClick={() => {
          setError(undefined); setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        }}>{t(section === 'shows' ? 'library:backToShows' : 'library:back')}</button>
        <h1 ref={title} tabIndex={-1} dir="auto">{metadataOnlyItem.title}</h1>
        {metadataOnlyItem.posterUrl && <img className="discovery-poster" src={metadataOnlyItem.posterUrl} referrerPolicy="no-referrer" alt="" />}
        {metadataOnlyItem.year && <p>{metadataOnlyItem.year}</p>}
        <p className="metadata-only-notice">{t('library:metadataOnlyNotice')}</p>
        {metadataOnlyItem.overview && <p dir="auto">{metadataOnlyItem.overview}</p>}
      </article>}
      {series && !movie && source.current && <article className="library-detail" key={series.id}>
        <div className="library-detail-actions">
          <button className="secondary detail-back" disabled={busy} onClick={() => {
            if (popRelated()) return;
            setError(undefined); setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined); setActiveMergedEntry(undefined);
          }}><Icon name="back" />{t(trail.length || section === 'home' ? 'library:musicBack' : 'library:backToShows')}</button>
        </div>
        <Summary item={series} source={source.current} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={seriesTitle} settings={display} />
        <Synopsis text={series.overview} />
        {series.display !== 'episodes' && series.seasons.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:season')}</legend>
          <ChoiceMenu<string> label={t('library:season')} hideLabel value={seasonId} disabled={busy}
            choices={series.seasons.map(entry => ({ value: entry.id, label: entry.name }))}
            onChange={selectSeason} />
        </fieldset>}
        {episodes && (episodes.length ? <ul className="episode-list">{episodes.map(entry => <Episode
          key={entry.id} entry={entry} code={formatEpisodeTag(t, entry)} busy={busy}
          reveal={() => source.current!.call('details', entry.id, undefined, series.slotId, true)}
          open={trigger => {
            selected.current = trigger;
            void run(active => active.call('details', entry.id, undefined, series.slotId), value => { setMovie(value); setAutoplay(false); });
          }} />)}</ul> : <p>{t('library:noEpisodes')}</p>)}
        <Related source={source.current} item={series} open={related} enabled={!!display} />
      </article>}
      {movie && source.current && <article className="library-detail" key={movie.slotId + ':' + movie.id}>
        <div className="library-detail-actions">
          <button className="secondary detail-back" disabled={busy} onClick={() => {
            if (!series && popRelated()) return;
            setAutoplay(false);
            if (section === 'resume') {
              void run(async active => {
                await release.current?.();
                return active.call('browse', '', 0, true, movie.slotId);
              }, result => { setPage(result); setMovie(undefined); });
              return;
            }
            if (section === 'nextUp') {
              void run(async active => {
                await release.current?.();
                return active.call('nextUp', 0, movie.slotId);
              }, result => { setNextUpPage(result); setMovie(undefined); });
              return;
            }
            if (series) {
              void run(async active => {
                await release.current?.();
                return active.call('seasonEpisodes', series.id, seasonId, series.slotId);
              }, list => { setEpisodes(list); setMovie(undefined); });
              return;
            }
            void run(async () => {
              await release.current?.();
            }, () => {
              setError(undefined); setMovie(undefined); setActiveMergedEntry(undefined);
            });
          }}><Icon name="back" />{t(backKey)}</button>
          {followingEpisode && <button className="secondary" disabled={busy} onClick={() => {
            void run(async active => {
              await release.current?.();
              return active.call('details', followingEpisode.id, undefined, series?.slotId ?? movie.slotId);
            }, value => { setAutoplay(false); setMovie(value); });
          }}>{t('library:nextEpisode')}</button>}
        </div>
        <Summary item={movie} source={source.current} locale={locales.formatLocale} hourCycle={locales.hourCycle} heading={title} settings={display}
          context={movie.type === 'episode' ? [movie.seriesName, detailEpisodeCode].filter(Boolean).join(' · ') : undefined} />
        <div className="detail-controls">
        <EditionPlayer key={editionKey} source={source.current} movie={movie} selection={tracks} settings={display}
          release={release} disabled={busy || groupPlaying} playback={playback} autoplay={autoplay && !group} active={setPlaying} stopped={complete => {
            setAutoplay(false);
            if (complete && display?.autoplayNext && movie.type === 'episode' && (series || movie.seriesId)) { advance(); return; }
            void run(active => active.call('details', movie.id, movie.versionId, movie.slotId), value => {
              setMovie(value); home.refresh();
            });
          }} />
        {!movie.missing && groupSlots.some(slot => slot.slotId === movie.slotId) && (group
          ? <button className="secondary" disabled={busy || !!syncState?.pending || !!syncState?.awaiting}
            onClick={() => void run(async () => { await release.current?.(); }, () => sync.enqueue(movie))}>
            <Icon name="people" />{t('library:groupAdd', { name: movie.title })}</button>
          : <button className="secondary" disabled={busy}
            onClick={() => void run(async () => { await release.current?.(); return movie.slotId!; }, sync.open)}>{t('library:syncPlay')}</button>)}
        <Preplay movie={movie} sourceLabel={detailSlot?.serverName} selection={tracks}>
        {detailSlot && !(activeMergedEntry && activeMergedEntry.playableSources.length > 1) &&
          <bdi className="edition-label">{detailSlot.serverName}</bdi>}
        {activeMergedEntry && activeMergedEntry.playableSources.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:playableSource')}</legend>
          <ChoiceMenu<string> label={t('library:playableSource')} hideLabel value={movie.slotId} disabled={busy}
            choices={activeMergedEntry.playableSources.map(src => ({ value: src.slotId, label: src.serverName }))}
            onChange={nextSlotId => {
              if (nextSlotId === movie.slotId) return;
              const target = activeMergedEntry.playableSources.find(src => src.slotId === nextSlotId);
              if (!target) return;
              // H-35: When viewing an episode from a merged series, resolve the matching episode ID on the target server
              // instead of requesting video details with the target server's series ID.
              if (movie.type === 'episode' && activeMergedEntry.domain === 'series') {
                void run(async active => {
                  await release.current?.();
                  return resolveEpisodeSource(active.episodes, movie, target);
                }, result => {
                  setSeries(result.detail); setSeasonId(result.seasonId); setEpisodes(result.episodes);
                  setAutoplay(false); setMovie(result.movie);
                });
                return;
              }
              void run(async active => {
                await release.current?.();
                return active.call('details', target.itemId, undefined, target.slotId);
              }, setMovie);
            }} />
        </fieldset>}
        {movie.versions.length === 1 && editionFor(movie)?.name !== movie.title && <bdi className="edition-label">{editionFor(movie)?.name}</bdi>}
        {movie.versions.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:version')}</legend>
          <ChoiceMenu<string> label={t('library:version')} hideLabel value={movie.versionId} disabled={busy}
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
              }, value => { setAutoplay(false); setMovie(value); });
            }} />
        </fieldset>}
        {!playing && <TrackPicker movie={movie} value={tracks} change={selected => chooseTrack({ key: editionKey, selected })} disabled={busy} />}
        </Preplay>
        {download && <button className="secondary" type="button" disabled={busy} onClick={() => {
          const worker = source.current!;
          void navigator.storage?.persist?.().catch(() => undefined);
          setFailedDownloadSlot(undefined);
          setDownloadSlotId(download.slotId);
          void worker.call('startDownload', download).catch(() => {
            if (worker === source.current) setFailedDownloadSlot(download.slotId);
          });
        }}><Icon name="download" />{t('library:saveOffline')}</button>}
        {!playing && !movie.missing && movie.slotId && lists.available(movie.slotId) &&
          <button className="secondary" type="button" disabled={busy} onClick={() => lists.add(movie.slotId!, [movie.id], movie.title)}>
            <Icon name="plus" />{t('catalog:addToPlaylist')}</button>}
        {movie.favorite !== undefined && <button className="secondary" type="button" aria-pressed={movie.favorite} disabled={busy}
          onClick={() => void run(active => active.call('setFavorite', movie, !movie.favorite), setMovie)}>
          <Icon name="heart" />{t('library:favorite')}</button>}
        {movie.slotId && !movie.missing && !playing && <button className="secondary" disabled={busy} onClick={() => void run(async active => {
          await active.call('setPlayed', movie.slotId!, movie.id, !movie.played);
          return active.call('details', movie.id, movie.versionId, movie.slotId);
        }, value => { setMovie(value); home.refresh(); })}>
          <Icon name="check" />{t(movie.played ? 'home:markUnplayed' : 'home:markPlayed')}</button>}
        </div>
        {movie.spoilerHidden && <button className="secondary" disabled={busy} onClick={() => void run(active =>
          active.call('details', movie.id, movie.versionId, movie.slotId, true), setMovie)}>{t('library:showSpoiler')}</button>}
        <Synopsis text={movie.overview} />
        {movie.positionKnown === false && <p>{t('library:progressUnknown')}</p>}
        <dl>{movie.duration > 0 && <><dt>{t('library:duration')}</dt><dd>{formatPlaybackTime(movie.duration)}</dd></>}
          {movie.position > 0 && <><dt>{t('library:resumePosition')}</dt><dd>{formatPlaybackTime(movie.position)}</dd></>}</dl>
        <Related source={source.current} item={movie} open={related} enabled={!!display && !movie.spoilerHidden} />
        <TechnicalInfo movie={movie} source={source.current} />
        {hasWatchHistory(movie, slots, watchDestinations)
          && <LibraryWatchHistory key={(movie.slotId ?? '') + ':' + movie.id + ':' + movie.versionId} movie={movie} source={source.current} />}
      </article>}
      {busy && <p role="status">{t('library:loading')}</p>}
      {error && !sourcesOpen && <p role="alert" className="error">{t(error)}</p>}
      </DetailSheet>}
    </>}
    {busy && !detail && <p role="status">{t('library:loading')}</p>}
    {error && !detail && !sourcesOpen && <p role="alert" className="error">{t(error)}</p>}
  </section>);
}

function QualitySettings({ source }: { source: Source }) {
  const t = useMessages();
  const [values, setValues] = useState<QualityDefaults>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function update(next?: QualityDefaults) {
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      setValues(await (next ? source.call('setQualityDefaults', next) : source.call('qualityDefaults')));
    } catch { setError(true); }
    finally { setPending(false); }
  }
  return <details onToggle={event => { if (event.currentTarget.open) void update(); }}>
    <summary>{t('library:qualityDefaults')}</summary>
    <div className="server-login">
      <p>{t('library:qualityDefaultsNote')}</p>
      {values && qualitySettings.map(field => <ChoiceMenu<string> key={field.key} label={t(field.labelKey)}
        value={values[field.key]} choices={field.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))} disabled={pending}
        onChange={value => void update(parseQualityDefaults({ ...values, [field.key]: value }))} />)}
      {error && <p role="alert">{t('library:qualityError')}</p>}
    </div>
  </details>;
}

function ProfileProxySettings({ source, slotId, busy }: { source: Source; slotId: string; busy: boolean }) {
  const t = useMessages();
  const [approved, setApproved] = useState<string | null>(), [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState<LibraryMessage>();
  async function settings(value?: string | null) {
    if (pending) return;
    setPending(true); setError(undefined);
    try {
      const base = await source.call('matroskaProxyBase', slotId, value);
      setApproved(base); setDraft(base ?? '');
    } catch (reason) {
      setError(reason instanceof Error && reason.message === 'address'
        ? 'library:webMkvProxyAddressError' : 'library:webMkvProxyAccessError');
    } finally { setPending(false); }
  }
  return <details onToggle={event => { if (event.currentTarget.open) void settings(); }}>
    <summary>{t('library:webMkvProxy')}</summary>
    <form className="server-login" onSubmit={event => { event.preventDefault(); void settings(draft.trim()); }}>
      <label>{t('library:webMkvProxyOperatorUrl')}<input type="url" required disabled={busy || pending} value={draft}
        onChange={event => setDraft(event.currentTarget.value)} /></label>
      <button className="secondary" disabled={busy || pending || approved === undefined || !draft.trim() || draft.trim() === approved}>
        {t(approved ? 'library:webMkvProxySave' : 'library:webMkvProxyEnable')}
      </button>
      {approved && <button className="secondary" type="button" disabled={busy || pending} onClick={() => void settings(null)}>{t('library:webMkvProxyDisable')}</button>}
      {error && <p role="alert">{t(error)}</p>}
    </form>
  </details>;
}

function ApproveDeviceCode({ busy, approve }: { busy: boolean; approve(code: string): Promise<void> }) {
  const t = useMessages();
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<LibraryMessage>();
  return <details>
    <summary>{t('library:approveDeviceSignIn')}</summary>
    <form className="server-login" onSubmit={event => {
      event.preventDefault();
      if (busy || pending) return;
      setPending(true);
      setResult(undefined);
      void approve(code).then(() => {
        setResult('library:deviceSignInApproved');
        setCode('');
      }, reason => {
        setResult(reason instanceof Error && reason.message === 'invalid-device-code'
          ? 'library:deviceSignInInvalid' : 'library:requestError');
      }).finally(() => setPending(false));
    }}>
      <label>{t('library:deviceSignInCode')}<input value={code} required pattern="[0-9]{6}" maxLength={6} inputMode="numeric"
        autoComplete="one-time-code" disabled={pending} onChange={event => { setCode(event.target.value); setResult(undefined); }} /></label>
      <button type="submit" className="primary" disabled={busy || pending}>{t('library:approveDeviceSignIn')}</button>
      {result && <p role={result === 'library:deviceSignInApproved' ? 'status' : 'alert'}>{t(result)}</p>}
    </form>
  </details>;
}
