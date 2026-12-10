import { useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { formatPlaybackTime, i18n, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import {
  isUiFieldVisible, resolveSchemaText, type SourcePluginFieldValues, type UiSchemaDocument, type UiSchemaField,
} from '@mediamanager/plugin-sdk';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  createDeviceId, openLibrarySource,
  type ConnectionSlot, type LibraryBook, type LibraryEpisode, type LibraryMovie, type LibraryNextUpPage, type LibraryPage,
  type LibrarySeries, type LibrarySeriesPage, type MergedBrowseResult, type MergedCatalogEntry,
  type RegisteredSourcePluginInfo, type WatchSyncDestination,
} from './library-source';
import { LibraryWatchHistory } from './library-watch-history';
import { downloadableEdition, LibraryDownloads } from './library-downloads';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import { ChoiceMenu, SettingSwitch } from './selection-controls';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
type LibrarySection = 'movies' | 'resume' | 'shows' | 'nextUp' | 'books';
const BookReader = lazy(() => import('./book-reader'));
const LibraryLiveTv = lazy(() => import('./library-live-tv'));
const LibraryPhotos = lazy(() => import('./library-photos').then(module => ({ default: module.LibraryPhotos })));
const LibraryMusic = lazy(() => import('./library-music'));
const LibrarySyncPlay = lazy(() => import('./library-sync-play'));
const LibraryAdmin = lazy(() => import('./library-admin'));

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

function defaultValuesForSchema(schema?: UiSchemaDocument): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {};
  if (!schema) return values;
  for (const section of schema.sections) {
    for (const field of section.fields) {
      if (field.defaultValue !== undefined) {
        if (typeof field.defaultValue === 'boolean' || typeof field.defaultValue === 'number' || typeof field.defaultValue === 'string') {
          values[field.id] = field.defaultValue;
        }
      } else if (field.kind === 'switch') {
        values[field.id] = false;
      } else if (field.kind === 'select') {
        values[field.id] = field.options?.[0]?.value ?? '';
      } else {
        values[field.id] = '';
      }
    }
  }
  return values;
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

export function ServerLibrary({ openSource = openLibrarySource, playback }: {
  openSource?: () => Source;
  playback?: LibraryPlaybackBackend;
} = {}) {
  const t = useMessages();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en-US';
  const source = useRef<Source | null>(null);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const pendingDeviceId = useRef<string | undefined>(undefined);
  const deviceSignIn = useDeviceSignIn();

  const [plugins, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState<string>('');
  const [fieldValues, setFieldValues] = useState<Record<string, string | number | boolean>>({});
  const [sourceLabel, setSourceLabel] = useState('');
  const [pluginsPanelOpen, setPluginsPanelOpen] = useState(false);

  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [watchDestinations, setWatchDestinations] = useState<readonly WatchSyncDestination[]>([]);
  const [activeSlotId, setActiveSlotId] = useState<string | undefined>();
  const [mergedMode, setMergedMode] = useState(false);
  const [addingSource, setAddingSource] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [groupSlotId, setGroupSlotId] = useState<string>();
  const [adminSlotId, setAdminSlotId] = useState<string>();
  const [section, setSection] = useState<LibrarySection>('movies');
  const [draft, setDraft] = useState(''), [search, setSearch] = useState('');
  const [seriesDraft, setSeriesDraft] = useState(''), [seriesSearch, setSeriesSearch] = useState('');
  const [bookDraft, setBookDraft] = useState(''), [bookSearch, setBookSearch] = useState('');
  const [bookPage, setBookPage] = useState<LibraryPage & { slotId: string }>();
  const [book, setBook] = useState<LibraryBook>();
  const [photosOpen, setPhotosOpen] = useState(false);
  const [canStoreDownloads, setCanStoreDownloads] = useState(false);
  const [downloadSlotId, setDownloadSlotId] = useState<string>();
  const [failedDownloadSlot, setFailedDownloadSlot] = useState<string>();
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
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
  const [busy, setBusy] = useState(true), [error, setError] = useState<LibraryMessage>();
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [invalidated, setInvalidated] = useState<ReadonlyMap<string, number>>(() => new Map());
  const noticeRevision = useRef(0);

  const title = useRef<HTMLHeadingElement>(null), seriesTitle = useRef<HTMLHeadingElement>(null);
  const selected = useRef<HTMLButtonElement | null>(null), selectedSeries = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);

  const enabledPlugins = plugins.filter(plugin => plugin.enabled);
  const selectedPlugin = enabledPlugins.find(plugin => plugin.id === selectedPluginId) ?? enabledPlugins[0];
  const connected = slots.length > 0;
  const activeSlot = slots.find(slot => slot.slotId === activeSlotId) ?? slots.find(slot => slot.playable) ?? slots[0];
  const groupSlots = slots.filter(slot => slot.enabled && slot.playable && !slot.isApiKeyAdmin && slot.capabilities.includes('syncPlay'));
  const groupSlot = groupSlots.find(slot => slot.slotId === groupSlotId);
  const adminSlot = slots.find(slot => slot.slotId === adminSlotId && slot.capabilities.includes('declarativeAdmin'));
  const accountLabel = activeSlot?.username || activeSlot?.serverName || null;
  const mediaSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const hasMultipleSlots = mediaSlots.length > 1;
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
        const [list, saved, hasOfflineStore] = await Promise.all([worker.call('listPlugins'), worker.call('listSlots'), worker.call('downloadsAvailable')]);
        const canDownload = hasOfflineStore && (!import.meta.env.PROD || 'serviceWorker' in navigator);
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
        setSlots(saved.slots);
        setDownloadSlotId(id => saved.slots.some(slot => slot.slotId === id) ? id : undefined);
        setMovie(current => current?.slotId && !saved.slots.some(slot => slot.slotId === current.slotId) ? undefined : current);
        setCanStoreDownloads(canDownload);
        setActiveSlotId(saved.activeSlotId);
        if (!saved.slots.some(slot => slot.playable && !slot.isApiKeyAdmin && slot.capabilities.includes('music'))) setMusicOpen(false);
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
          const eligible = media.filter(slot => slot.capabilities.includes('offlineDownload'));
          if (eligible.length) {
            setDownloadSlotId((eligible.find(slot => slot.slotId === saved.activeSlotId) ?? eligible[0])!.slotId);
            return;
          }
        }
        if (!media.length) {
          setSourcesOpen(true);
          if (firstLoad && saved.slots.length === 1) setAdminSlotId(saved.slots[0]?.slotId);
          return;
        }
        const useMerged = media.length > 1 || !media[0]?.playable;
        setMergedMode(useMerged);
        if (useMerged) {
          const result = await worker.call('browseMerged', 'movie');
          if (active && request === revision) setMergedPage(result);
        } else {
          const result = await worker.call('browse', '', 0, false, saved.activeSlotId);
          if (active && request === revision) setPage(result);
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

    void worker.call('setLocale', locale).catch(() => {});
    void readLibrary(false);
    worker.subscribe(() => { if (active) void readLibrary(true); });
    worker.subscribeRealtime(notice => {
      if (!active || notice.type === 'disconnected') return;
      const version = ++noticeRevision.current;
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
  }, [openSource]);

  useEffect(() => {
    const worker = source.current;
    if (!worker || !visible || busy || movie || book || photosOpen || liveOpen || musicOpen || groupSlotId || downloadSlotId || metadataOnlyItem || !invalidated.size) return;
    const slotsToRefresh = mergedView && !showId ? [...invalidated.keys()] : scopedSlotId ? [scopedSlotId] : [];
    if (!slotsToRefresh.some(id => invalidated.has(id))) return;
    let active = true;
    const cancelled = () => !active;
    const rowId = (entry: { id: string }) => entry.id;

    async function refresh() {
      if (!worker) return;
      if (section === 'shows' && showId) {
        const detail = await worker.call('seriesSeasons', showId, scopedSlotId);
        const season = detail.seasons.find(entry => entry.id === seasonId)?.id ?? detail.seasons[0]?.id;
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
  }, [visible, busy, movie, book, photosOpen, liveOpen, musicOpen, groupSlotId, downloadSlotId, metadataOnlyItem, invalidated, mergedView, scopedSlotId, showId, section, seasonId,
    search, seriesSearch, bookSearch, visibleRows]);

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
  }, [movie, metadataOnlyItem, showId, book]);

  function selectPlugin(nextId: string) {
    pendingDeviceId.current = undefined;
    setSelectedPluginId(nextId);
    const plugin = plugins.find(item => item.id === nextId);
    setFieldValues(defaultValuesForSchema(plugin?.uiSchema));
    setSourceLabel('');
  }

  function resetForm() {
    pendingDeviceId.current = undefined;
    setFieldValues(defaultValuesForSchema(selectedPlugin?.uiSchema));
    setSourceLabel('');
  }

  function reset() {
    setGroupSlotId(undefined);
    setDownloadSlotId(undefined);
    setLiveOpen(false);
    setSlots([]); setActiveSlotId(undefined); setMergedMode(false); setAddingSource(false); setSourcesOpen(false);
    setSection('movies'); setPage(undefined); setSeriesPage(undefined); setNextUpPage(undefined); setMergedPage(undefined);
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
        if (slots.length <= 1) {
          void active?.call('signOut').catch(() => {});
          reset();
        }
        setError('library:expired');
        setBusy(false);
      } else {
        setError(code === 'address' ? 'library:addressError' : code === 'unauthorized' ? 'library:loginError'
          : code === 'forbidden' ? 'library:forbidden' : code === 'response' ? 'library:responseError'
          : code === 'device-sign-in-expired' ? 'library:deviceSignInExpired'
          : code === 'device-sign-in-unavailable' ? 'library:deviceSignInUnavailable' : 'library:requestError');
      }
    } finally { if (source.current === active) setBusy(false); }
  }

  function togglePlugin(pluginId: string, enabled: boolean) {
    void run(async active => {
      const nextList = await active.call('setPluginEnabled', pluginId, enabled);
      const slotList = await active.call('listSlots');
      return { nextList, slotList };
    }, ({ nextList, slotList }) => {
      setPlugins(nextList);
      setSlots(slotList.slots);
      setActiveSlotId(slotList.activeSlotId);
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
    const values: Record<string, string | number | boolean | undefined> = { ...fieldValues };
    void run(async active => {
      const request = {
        pluginId: selectedPlugin.id,
        values: values as SourcePluginFieldValues,
        deviceId: pendingDeviceId.current ??= createDeviceId(),
        serverName: sourceLabel.trim() || undefined,
      };
      const created = withCode ? await deviceSignIn.connect({
        beginDeviceSignIn: input => active.call('beginDeviceSignIn', input),
        pollDeviceSignIn: id => active.call('pollDeviceSignIn', id),
        cancelDeviceSignIn: id => active.call('cancelDeviceSignIn', id),
      }, request) : await active.call('connectSlot', request);
      if (!created) return;
      const list = await active.call('listSlots');
      if (created.isApiKeyAdmin) return { created, list, merged: undefined, single: undefined };
      const useMerged = list.slots.filter(slot => !slot.isApiKeyAdmin).length > 1 || !created.playable;
      if (useMerged) {
        const merged = await active.call('browseMerged', 'movie', '');
        return { created, list, merged, single: undefined as LibraryPage | undefined };
      }
      const single = await active.call('browse', '', 0, false, created.slotId);
      return { created, list, merged: undefined as MergedBrowseResult | undefined, single };
    }, result => {
      if (!result) return;
      const { created, list, merged, single } = result;
      resetForm();
      setAddingSource(false);
      setSlots(list.slots);
      setActiveSlotId(list.activeSlotId);
      if (created.isApiKeyAdmin) { setAdminSlotId(created.slotId); setSourcesOpen(true); return; }
      setSection('movies');
      setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined);
      setMovie(undefined); setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setBook(undefined); setBookPage(undefined);
      if (merged) {
        setMergedMode(true);
        setMergedPage(merged);
        setPage(undefined);
      } else {
        setMergedMode(false);
        setMergedPage(undefined);
        setPage(single);
      }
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

  function browseBooks(query: string, offset = 0, slot = activeSlotId) {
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
      const firstSeason = show.seasons[0]?.id;
      const list = await active.call('seasonEpisodes', id, firstSeason, slotId);
      return { show, firstSeason, list };
    }, ({ show, firstSeason, list }) => {
      selected.current = null;
      setSeries(show); setSeasonId(firstSeason); setEpisodes(list);
    });
  }

  function openMergedEntry(entry: MergedCatalogEntry) {
    if (entry.metadataOnlyFallback || !entry.playable) {
      if (!slots.some(slot => slot.playable)) {
        setActiveMergedEntry(entry);
        setMetadataOnlyItem(entry);
        return;
      }
      // On-demand single search across enabled playable sources before falling back to metadata-only detail.
      void run(async active => {
        const matches = await active.call('resolvePlayableSources', {
          domain: entry.domain, title: entry.title, providerIds: entry.providerIds,
        });
        const primary = matches[0];
        if (!primary) return { entry, resolved: undefined };
        const updatedEntry: MergedCatalogEntry = {
          ...entry, playable: true, metadataOnlyFallback: false,
          targetSlotId: primary.slotId, targetItemId: primary.itemId, playableSources: matches,
        };
        if (entry.domain === 'series') {
          const show = await active.call('seriesSeasons', primary.itemId, primary.slotId);
          const firstSeason = show.seasons[0]?.id;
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
      const list = await active.call('moveSlot', slotId, delta);
      const refreshed = mergedMode && (section === 'movies' || section === 'shows')
        ? await active.call('browseMerged', section === 'shows' ? 'series' : 'movie', section === 'shows' ? seriesSearch : search)
        : undefined;
      return { list, refreshed };
    }, ({ list, refreshed }) => {
      setSlots(list.slots);
      setActiveSlotId(list.activeSlotId);
      if (refreshed) setMergedPage(refreshed);
    });
  }

  function disconnectSingleSlot(slotId: string) {
    void run(async active => {
      await release.current?.();
      const list = await active.call('removeSlot', slotId);
      if (!list.slots.length) return { list, merged: undefined, single: undefined };
      const media = list.slots.filter(slot => !slot.isApiKeyAdmin);
      if (!media.length) return { list, merged: undefined, single: undefined };
      const useMerged = media.length > 1 || !media[0]?.playable;
      if (useMerged) {
        const merged = await active.call('browseMerged', 'movie', '');
        return { list, merged, single: undefined };
      }
      const single = await active.call('browse', '', 0, false, list.activeSlotId);
      return { list, merged: undefined, single };
    }, ({ list, merged, single }) => {
      if (!list.slots.length) { reset(); return; }
      setSlots(list.slots); setActiveSlotId(list.activeSlotId);
      setMovie(undefined); setSeries(undefined); setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
      setSection('movies');
      if (merged) { setMergedMode(true); setMergedPage(merged); setPage(undefined); }
      else { setMergedMode(false); setMergedPage(undefined); setPage(single); }
    });
  }

  function changeScope(nextScope: string) {
    if (nextScope === '__merged__') {
      setMergedMode(true);
      if (section === 'shows') browseShows(seriesSearch, 0, activeSlotId, true);
      else browseMovies(search, 0, false, activeSlotId, true);
      return;
    }
    void run(async active => {
      const list = await active.call('selectSlot', nextScope);
      const nextPage = await active.call('browse', search, 0, false, nextScope);
      return { list, nextPage };
    }, ({ list, nextPage }) => {
      setMergedMode(false);
      setActiveSlotId(list.activeSlotId);
      setSection('movies');
      setPage(nextPage);
      setMergedPage(undefined);
    });
  }

  function renderSchemaField(schema: UiSchemaDocument, field: UiSchemaField) {
    const label = resolveSchemaText(schema, field.labelKey, field.label, locale);
    const current = fieldValues[field.id];
    if (field.kind === 'switch') {
      return <SettingSwitch key={field.id} label={label} checked={Boolean(current)} disabled={busy}
        onChange={next => setFieldValues(prev => ({ ...prev, [field.id]: next }))} />;
    }
    if (field.kind === 'select' && field.options?.length) {
      return <ChoiceMenu<string> key={field.id} label={label} value={typeof current === 'string' ? current : field.options[0]?.value}
        disabled={busy}
        choices={field.options.map(opt => ({ value: opt.value, label: resolveSchemaText(schema, opt.labelKey, opt.label, locale) }))}
        onChange={next => setFieldValues(prev => ({ ...prev, [field.id]: next }))} />;
    }
    if (field.kind === 'multiselect' && field.options?.length) {
      const selectedValues = new Set((typeof current === 'string' ? current.split(',') : []).filter(Boolean));
      return <fieldset key={field.id} className="schema-multiselect" disabled={busy}>
        <legend>{label}</legend>
        <div role="group" aria-label={label} className="library-nav">
          {field.options.map(opt => {
            const active = selectedValues.has(opt.value);
            return <button key={opt.value} type="button" className="secondary" aria-pressed={active} disabled={busy}
              onClick={() => {
                const next = new Set(selectedValues);
                if (active) next.delete(opt.value);
                else next.add(opt.value);
                setFieldValues(prev => ({ ...prev, [field.id]: [...next].join(',') }));
              }}>{resolveSchemaText(schema, opt.labelKey, opt.label, locale)}</button>;
          })}
        </div>
      </fieldset>;
    }
    if (field.kind === 'key-value-table' || field.kind === 'path-rules' || field.kind === 'rule-io') {
      return <label key={field.id}>{label}<textarea className="schema-textarea" rows={3} required={field.required} disabled={busy}
        value={typeof current === 'string' ? current : ''}
        onChange={event => setFieldValues(prev => ({ ...prev, [field.id]: event.target.value }))} /></label>;
    }
    if (field.kind === 'status-card') {
      return <div key={field.id} className="schema-status-card" role="status">
        <strong>{label}</strong>
        <span>{typeof current === 'string' ? current : resolveSchemaText(schema, field.descriptionKey, field.description ?? '', locale)}</span>
      </div>;
    }
    if (field.kind === 'danger-action') {
      const confirmMsg = resolveSchemaText(schema, field.confirmMessageKey, field.confirmMessage ?? label, locale);
      return <button key={field.id} type="button" className="secondary" disabled={busy}
        onClick={() => { if (window.confirm(confirmMsg)) setFieldValues(prev => ({ ...prev, [field.id]: true })); }}>{label}</button>;
    }
    if (field.kind === 'sandbox-html-link') {
      const href = typeof current === 'string' && /^https?:\/\//i.test(current) ? current : undefined;
      return href ? <a key={field.id} className="secondary" href={href} target="_blank" rel="noopener noreferrer">{label}</a>
        : <span key={field.id} className="schema-status-card">{label}</span>;
    }
    if (field.kind === 'number') {
      return <label key={field.id}>{label}<input type="number" required={field.required} min={field.min} max={field.max} step={field.step}
        value={current === undefined ? '' : String(current)}
        onChange={event => setFieldValues(prev => ({ ...prev, [field.id]: event.target.value === '' ? '' : Number(event.target.value) }))} /></label>;
    }
    if (field.kind === 'secret') {
      return <label key={field.id}>{label}<input type="password" required={field.required} autoComplete={field.autocomplete}
        value={typeof current === 'string' ? current : ''}
        onChange={event => setFieldValues(prev => ({ ...prev, [field.id]: event.target.value }))} /></label>;
    }
    return <label key={field.id}>{label}<input type={field.format === 'url' ? 'url' : 'text'} required={field.required}
      autoComplete={field.autocomplete} autoCapitalize="none" spellCheck={false}
      value={typeof current === 'string' ? current : ''}
      onChange={event => setFieldValues(prev => ({ ...prev, [field.id]: event.target.value }))} /></label>;
  }

  const currentEpisodeIndex = movie && episodes ? episodes.findIndex(entry => entry.id === movie.id) : -1;
  const followingEpisode = currentEpisodeIndex >= 0 && episodes ? episodes[currentEpisodeIndex + 1] : undefined;
  const headingKey: LibraryMessage = section === 'books' ? 'library:books' : section === 'resume' ? 'library:continueWatching'
    : section === 'shows' ? 'library:shows' : section === 'nextUp' ? 'library:nextUp' : 'library:movies';
  const backKey: LibraryMessage = section === 'shows' && series ? 'library:backToEpisodes'
    : section === 'nextUp' ? 'library:backToNextUp' : 'library:back';
  const detailEpisodeCode = movie && movie.type === 'episode' ? formatEpisodeTag(t, movie) : '';
  const hasPlayableSlot = slots.some(slot => slot.playable);
  const readerSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('reader'));
  const photoSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('photos'));
  const downloadSlots = canStoreDownloads ? slots.filter(slot => slot.playable && slot.capabilities.includes('offlineDownload')) : [];
  const downloadSlot = downloadSlots.find(slot => slot.slotId === downloadSlotId);
  const download = movie && downloadSlots.some(slot => slot.slotId === movie.slotId) ? downloadableEdition(movie) : undefined;
  const liveSlots = slots.filter(slot => slot.playable && slot.capabilities.includes('liveTvDvr'));
  const musicSlots = mediaSlots.filter(slot => slot.playable && slot.capabilities.includes('music'));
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
  const connectForm = challenge ? <section className="server-login" aria-label={t('library:deviceSignIn')}>
    <output className="device-sign-in-code" aria-live="polite" dir="ltr">{challenge.code}</output>
    <p>{challenge.verificationUrl ? t('library:deviceSignInOnline', { address: challenge.verificationUrl })
      : t('library:deviceSignInLocal')}</p>
    <p role="status">{t('library:deviceSignInPending')}</p>
    <button type="button" className="secondary" autoFocus onClick={deviceSignIn.cancel}>{t('common:cancel')}</button>
  </section> : !enabledPlugins.length ? <p>{t('library:noEnabledPlugins')}</p> : <form className="server-login" onSubmit={event => {
    event.preventDefault(); connectSource();
  }}>
    <ChoiceMenu<string> label={t('library:sourcePlugin')} value={selectedPlugin?.id} disabled={busy}
      choices={enabledPlugins.map(plugin => ({
        value: plugin.id,
        label: plugin.playable ? plugin.name : `${plugin.name} · ${t('library:metadataOnlyBadge')}`,
      }))}
      onChange={selectPlugin} />
    {selectedPlugin?.uiSchema?.sections.map(schemaSection => <div key={schemaSection.id} className="schema-section">
      {schemaSection.fields.filter(field => isUiFieldVisible(field, fieldValues))
        .map(field => renderSchemaField(selectedPlugin.uiSchema!, field))}
    </div>)}
    {connected && <label>{t('library:sourceLabel')}<input value={sourceLabel} onChange={event => setSourceLabel(event.target.value)} /></label>}
    <div className="library-detail-actions">
      <button className="primary" disabled={busy}>{connected ? t('library:addSource') : t('library:signIn')}</button>
      {selectedPlugin?.capabilities.includes('deviceSignIn') && <button type="button" className="secondary" disabled={busy}
        onClick={() => connectSource(true)}>{t('library:deviceSignIn')}</button>}
      {connected && <button type="button" className="secondary" disabled={busy}
        onClick={() => { setAddingSource(false); resetForm(); }}>{t('library:cancelAddSource')}</button>}
    </div>
  </form>;

  if (groupSlot && source.current) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
    <LibrarySyncPlay key={groupSlot.slotId} slot={groupSlot} source={source.current} playback={playback}
      seed={movie?.slotId === groupSlot.slotId ? movie : undefined} close={() => setGroupSlotId(undefined)} />
  </Suspense>;
  if (adminSlot && source.current) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
    <LibraryAdmin key={adminSlot.slotId} slot={adminSlot} source={source.current} locale={locale} close={() => setAdminSlotId(undefined)} />
  </Suspense>;

  if (downloadSlot && source.current) return <LibraryDownloads key={downloadSlot.slotId} source={source.current}
    slots={downloadSlots} slot={downloadSlot} choose={setDownloadSlotId} startFailed={failedDownloadSlot === downloadSlot.slotId}
    close={() => { setDownloadSlotId(undefined); setFailedDownloadSlot(undefined); }} />;

  if (book && source.current) return <section className="server-library">
    <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
      <BookReader key={book.slotId + ':' + book.id} book={book} source={source.current} release={release}
        back={() => setBook(undefined)} />
    </Suspense>
  </section>;

  if (musicOpen && source.current && musicSlots.length) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
    <LibraryMusic source={source.current} slots={musicSlots} currentSlot={activeSlotId} playback={playback} close={() => setMusicOpen(false)} />
  </Suspense>;
  if (liveOpen && source.current && liveSlots.length) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
    <LibraryLiveTv source={source.current} playback={playback} slots={liveSlots} currentSlot={activeSlotId}
      locale={locale} close={() => setLiveOpen(false)} />
  </Suspense>;
  if (photosOpen && source.current && photoSlots.length) return <Suspense fallback={<p role="status">{t('library:loading')}</p>}>
    <LibraryPhotos source={source.current} slots={photoSlots} currentSlot={activeSlotId} close={() => setPhotosOpen(false)} />
  </Suspense>;
  return <section className="server-library" aria-busy={busy}>
    {!connected ? <>
      <div className="library-heading">
        <h1>{t('library:connect')}</h1>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => setPluginsPanelOpen(open => !open)}>{t('library:managePlugins')}</button>
      </div>
      {pluginsPanelOpen && pluginTogglePanel}
      {connectForm}
    </> : <>
      <div className="library-account">
        <span>{accountLabel}</span>
        <div className="library-nav">
          <button type="button" className="secondary" disabled={busy}
            onClick={() => setSourcesOpen(open => !open)}>{t('library:sources')} ({slots.length})</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => { setSourcesOpen(true); setAddingSource(true); }}>{t('library:addSource')}</button>
          <button className="secondary" disabled={busy}
            onClick={() => void run(async active => {
              await release.current?.();
              await active.call('signOut');
            }, reset)}>{t('library:signOut')}</button>
        </div>
      </div>
      {sourcesOpen && <section className="sources-panel" aria-label={t('library:sources')}>
        <div className="sources-panel-header">
          <strong>{t('library:sources')}</strong>
          {hasMultipleSlots && <ChoiceMenu<string> label={t('library:activeSource')}
            value={mergedMode ? '__merged__' : (activeSlotId ?? slots[0]?.slotId)} disabled={busy}
            choices={[
              { value: '__merged__', label: t('library:allSources') },
              ...slots.filter(slot => slot.playable).map(slot => ({ value: slot.slotId, label: slot.serverName })),
            ]}
            onChange={changeScope} />}
        </div>
        <ol className="sources-list">
          {slots.map((slot, index) => {
            const watchDestination = watchDestinations.find(choice => choice.originSlotId === slot.slotId);
            return <li key={slot.slotId}>
            <div className="source-meta">
              <span className="source-rank">#{index + 1}</span>
              <span dir="auto">{slot.serverName}</span>
              {slot.username && <span dir="auto">{slot.username}</span>}
              {!slot.playable && <span className="source-badge">{slot.isApiKeyAdmin ? 'Administrator' : t('library:metadataOnlyBadge')}</span>}
            </div>
            <div className="source-actions">
              {watchDestination && <ChoiceMenu<string> label={`Sync watch history from ${slot.serverName}${slot.username ? ` (${slot.username})` : ''}`}
                value={watchDestination.targetSlotId ?? ''} disabled={busy}
                choices={[{ value: '', label: 'Off' }, ...watchDestination.candidates.map(candidate => ({ value: candidate.slotId, label: candidate.label }))]}
                onChange={target => void run(active => active.call('setWatchSyncDestination', slot.slotId, target || null), setWatchDestinations)} />}
              {slots.length > 1 && <>
                <button type="button" className="secondary" disabled={busy || index === 0}
                  onClick={() => reorderSlot(slot.slotId, -1)}>{t('library:moveUp')}</button>
                <button type="button" className="secondary" disabled={busy || index === slots.length - 1}
                  onClick={() => reorderSlot(slot.slotId, 1)}>{t('library:moveDown')}</button>
              </>}
              {slot.capabilities.includes('declarativeAdmin') && <button type="button" className="secondary" disabled={busy}
                onClick={() => setAdminSlotId(slot.slotId)}>Manage server</button>}
              <button type="button" className="secondary" disabled={busy}
                onClick={() => disconnectSingleSlot(slot.slotId)}>{t('library:removeSource')}</button>
            </div>
            {slot.playable && slot.capabilities.includes('approveDeviceSignIn') && <ApproveDeviceCode busy={busy}
              approve={code => source.current!.call('approveDeviceSignIn', slot.slotId, code)} />}
          </li>;
          })}
        </ol>
        {pluginTogglePanel}
        {addingSource && connectForm}
      </section>}
      <div hidden={!!movie || !!series || !!metadataOnlyItem}>
        <div className="library-heading">
          <h1 ref={listHeading} tabIndex={-1}>{t(headingKey)}</h1>
          <div className="library-nav">
            {section !== 'movies' && <button className="secondary" disabled={busy}
              onClick={() => browseMovies(search, 0, false)}>{t('library:allMovies')}</button>}
            {hasPlayableSlot && section !== 'resume' && <button className="secondary" disabled={busy}
              onClick={() => browseMovies(search, 0, true)}>{t('library:continueWatching')}</button>}
            {section !== 'shows' && <button className="secondary" disabled={busy}
              onClick={() => browseShows(seriesSearch, 0)}>{t('library:shows')}</button>}
            {hasPlayableSlot && section !== 'nextUp' && <button className="secondary" disabled={busy}
              onClick={() => browseNextUp(0)}>{t('library:nextUp')}</button>}
            {readerSlots.length > 0 && section !== 'books' && <button className="secondary" disabled={busy}
              onClick={() => browseBooks(bookSearch)}>{t('library:books')}</button>}
            {groupSlots.map(slot => <button key={slot.slotId} className="secondary" disabled={busy} onClick={() => setGroupSlotId(slot.slotId)}>
              {t('library:syncPlay')}{groupSlots.length > 1 && ' · ' + [slot.serverName, slot.username].filter(Boolean).join(' · ')}
            </button>)}
            {downloadSlots.length > 0 && <button className="secondary" onClick={() => {
              setDownloadSlotId((downloadSlots.find(slot => slot.slotId === activeSlotId) ?? downloadSlots[0])!.slotId);
            }}>{t('library:downloads')}</button>}
            {photoSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => setPhotosOpen(true)}>{t('player:photos')}</button>}
            {liveSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => setLiveOpen(true)}>{t('library:liveTv')}</button>}
            {musicSlots.length > 0 && <button className="secondary" disabled={busy} onClick={() => setMusicOpen(true)}>{t('library:music')}</button>}
          </div>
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
            choices={readerSlots.map(slot => ({ value: slot.slotId, label: slot.serverName }))}
            onChange={slotId => browseBooks(bookSearch, 0, slotId)} />}
          <form className="library-search" role="search" onSubmit={event => {
            event.preventDefault(); browseBooks(bookDraft.trim(), 0, bookPage.slotId);
          }}>
            <label>{t('library:searchBooks')}<input type="search" value={bookDraft} onChange={event => setBookDraft(event.target.value)} /></label>
            <button className="secondary" disabled={busy}>{t('library:search')}</button>
          </form>
          {bookPage.entries.length ? <ul className="library-movies">{bookPage.entries.map(entry => <li key={entry.id}>
            <button disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              void run(active => active.call('bookManifest', entry.id, bookPage.slotId), setBook);
            }}>
              <span className="library-item-title">
                {entry.posterUrl && <img className="library-poster" src={entry.posterUrl} alt="" loading="lazy" />}
                <span dir="auto">{entry.title}</span>
              </span>
            </button>
          </li>)}</ul> : <p>{t('library:noBooks')}</p>}
          {bookPage.next != null && <button className="secondary" disabled={busy}
            onClick={() => browseBooks(bookSearch, bookPage.next!, bookPage.slotId)}>{t('library:loadMoreBooks')}</button>}
        </>}
        {showMergedList && mergedPage && <>
          {mergedPage.warnings.length > 0 && <p role="status">{t('library:sourceUnavailable', { names: mergedPage.warnings.join(', ') })}</p>}
          {mergedPage.entries.length ? <ul className="library-movies">{mergedPage.entries.map(entry => <li key={entry.key}>
            <button disabled={busy} onClick={event => {
              if (entry.domain === 'series') selectedSeries.current = event.currentTarget;
              else selected.current = event.currentTarget;
              openMergedEntry(entry);
            }}>
              <span className="library-item-title">
                {entry.posterUrl && <img className="library-poster" src={entry.posterUrl} alt="" loading="lazy" />}
                <span dir="auto">{entry.title}</span>
              </span>
              <span>{[entry.year, entry.metadataOnlyFallback ? t('library:metadataOnlyBadge') : entry.cardServerName].filter(Boolean).join(' · ')}</span>
            </button>
          </li>)}</ul> : <p>{t(section === 'shows' ? 'library:noShows' : 'library:empty')}</p>}
          {mergedPage.nextOffset != null && <button className="secondary" disabled={busy}
            onClick={() => section === 'shows' ? browseShows(seriesSearch, mergedPage.nextOffset!) : browseMovies(search, mergedPage.nextOffset!, false)}>
            {t(section === 'shows' ? 'library:loadMoreShows' : 'library:loadMore')}
          </button>}
        </>}
        {!showMergedList && (section === 'movies' || section === 'resume') && page && (page.entries.length ? <ul className="library-movies">{page.entries.map(entry => <li key={entry.id}>
          <button disabled={busy} onClick={event => {
            selected.current = event.currentTarget;
            setActiveMergedEntry(undefined);
            void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
          }}>
            <span className="library-item-title">
              {entry.posterUrl && <img className="library-poster" src={entry.posterUrl} alt="" loading="lazy" />}
              <span dir="auto">{entry.title}</span>
            </span>
            <span>{section === 'resume' ? formatPlaybackTime(entry.position) : entry.year}</span>
          </button>
        </li>)}</ul> : <p>{t(section === 'resume' ? 'library:noResume' : 'library:empty')}</p>)}
        {!showMergedList && (section === 'movies' || section === 'resume') && page?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseMovies(search, page.next!, section === 'resume')}>{t('library:loadMore')}</button>}
        {!showMergedList && section === 'shows' && seriesPage && (seriesPage.entries.length ? <ul className="library-movies">{seriesPage.entries.map(entry => <li key={entry.id}>
          <button disabled={busy} onClick={event => {
            selectedSeries.current = event.currentTarget;
            setActiveMergedEntry(undefined);
            openSeries(entry.id, activeSlotId);
          }}><span dir="auto">{entry.title}</span><span>{entry.year}</span></button>
        </li>)}</ul> : <p>{t('library:noShows')}</p>)}
        {!showMergedList && section === 'shows' && seriesPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseShows(seriesSearch, seriesPage.next!)}>{t('library:loadMoreShows')}</button>}
        {section === 'nextUp' && nextUpPage && (nextUpPage.entries.length ? <ul className="library-movies">{nextUpPage.entries.map(entry => {
          const code = formatEpisodeTag(t, entry);
          const subtitle = [entry.seriesName, code, entry.title].filter(Boolean).join(' · ');
          return <li key={entry.id}>
            <button disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              setActiveMergedEntry(undefined);
              void run(active => active.call('details', entry.id, undefined, activeSlotId), setMovie);
            }}><span dir="auto">{subtitle}</span><span>{entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : ''}</span></button>
          </li>;
        })}</ul> : <p>{t('library:noNextUp')}</p>)}
        {section === 'nextUp' && nextUpPage?.next != null && <button className="secondary" disabled={busy}
          onClick={() => browseNextUp(nextUpPage.next!)}>{t('library:loadMoreNextUp')}</button>}
      </div>
      {metadataOnlyItem && !movie && <article className="library-detail">
        <button className="secondary" disabled={busy} onClick={() => {
          setError(undefined); setMetadataOnlyItem(undefined); setActiveMergedEntry(undefined);
        }}>{t(section === 'shows' ? 'library:backToShows' : 'library:back')}</button>
        <h1 ref={title} tabIndex={-1} dir="auto">{metadataOnlyItem.title}</h1>
        {metadataOnlyItem.year && <p>{metadataOnlyItem.year}</p>}
        <p className="metadata-only-notice">{t('library:metadataOnlyNotice')}</p>
        {metadataOnlyItem.overview && <p dir="auto">{metadataOnlyItem.overview}</p>}
      </article>}
      {series && !movie && <article className="library-detail">
        <button className="secondary" disabled={busy} onClick={() => {
          setError(undefined); setSeries(undefined); setSeasonId(undefined); setEpisodes(undefined); setActiveMergedEntry(undefined);
        }}>{t('library:backToShows')}</button>
        <h1 ref={seriesTitle} tabIndex={-1} dir="auto">{series.title}</h1>
        {series.year && <p>{series.year}</p>}
        {series.overview && <p dir="auto">{series.overview}</p>}
        {series.seasons.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:season')}</legend>
          <ChoiceMenu<string> label={t('library:season')} hideLabel value={seasonId} disabled={busy}
            choices={series.seasons.map(entry => ({ value: entry.id, label: entry.name }))}
            onChange={selectSeason} />
        </fieldset>}
        {episodes && (episodes.length ? <ul className="library-movies">{episodes.map(entry => {
          const code = formatEpisodeTag(t, entry);
          return <li key={entry.id}>
            <button disabled={busy} onClick={event => {
              selected.current = event.currentTarget;
              void run(active => active.call('details', entry.id, undefined, series.slotId), setMovie);
            }}><span dir="auto">{code ? code + ' · ' + entry.title : entry.title}</span>
              <span>{entry.position > 0 ? formatPlaybackTime(entry.position) : entry.duration > 0 ? formatPlaybackTime(entry.duration) : ''}</span></button>
          </li>;
        })}</ul> : <p>{t('library:noEpisodes')}</p>)}
      </article>}
      {movie && <article className="library-detail">
        <div className="library-detail-actions">
          <button className="secondary" disabled={busy} onClick={() => {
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
            if (section === 'shows' && series) {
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
          }}>{t(backKey)}</button>
          {followingEpisode && <button className="secondary" disabled={busy} onClick={() => {
            void run(async active => {
              await release.current?.();
              return active.call('details', followingEpisode.id, undefined, series?.slotId ?? movie.slotId);
            }, setMovie);
          }}>{t('library:nextEpisode')}</button>}
        </div>
        {movie.type === 'episode' && (movie.seriesName || detailEpisodeCode) && <p className="library-context" dir="auto">
          {[movie.seriesName, detailEpisodeCode].filter(Boolean).join(' · ')}
        </p>}
        <h1 ref={title} tabIndex={-1} dir="auto">{movie.title}</h1>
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
                  const targetShow = await active.call('seriesSeasons', target.itemId, target.slotId);
                  const matchedSeason = movie.seasonNumber !== undefined
                    ? targetShow.seasons.find(s => s.number === movie.seasonNumber)
                    : targetShow.seasons[0];
                  const targetEpisodes = await active.call('seasonEpisodes', target.itemId, matchedSeason?.id, target.slotId);
                  const matchedEpisode = targetEpisodes.find(ep =>
                    (movie.seasonNumber === undefined || ep.seasonNumber === movie.seasonNumber)
                    && movie.episodeNumber !== undefined && ep.episodeNumber === movie.episodeNumber)
                    ?? targetEpisodes.find(ep => ep.title.trim().toLowerCase() === movie.title.trim().toLowerCase());
                  if (!matchedEpisode) throw new Error('response');
                  const nextDetail = await active.call('details', matchedEpisode.id, undefined, target.slotId);
                  return { targetShow, matchedSeasonId: matchedSeason?.id, targetEpisodes, nextDetail };
                }, ({ targetShow, matchedSeasonId, targetEpisodes, nextDetail }) => {
                  setSeries(targetShow);
                  setSeasonId(matchedSeasonId);
                  setEpisodes(targetEpisodes);
                  setMovie(nextDetail);
                });
                return;
              }
              void run(async active => {
                await release.current?.();
                return active.call('details', target.itemId, undefined, target.slotId);
              }, setMovie);
            }} />
        </fieldset>}
        {movie.versions.length > 1 && <fieldset className="audio-options library-version" disabled={busy}>
          <legend>{t('library:version')}</legend>
          <ChoiceMenu<string> label={t('library:version')} hideLabel value={movie.versionId} disabled={busy}
            choices={movie.versions.map(entry => ({
              value: entry.id,
              label: entry.position > 0 ? t('library:versionResume', { name: entry.name, position: formatPlaybackTime(entry.position) }) : entry.name,
            }))}
            onChange={nextVersionId => {
              if (nextVersionId === movie.versionId) return;
              void run(async active => {
                const stopped = await release.current?.();
                if (stopped) return active.call('details', movie.id, nextVersionId, movie.slotId);
                const selectedVersion = movie.versions.find(entry => entry.id === nextVersionId);
                return selectedVersion ? { ...movie, versionId: selectedVersion.id, duration: selectedVersion.duration,
                  position: selectedVersion.position, chapters: selectedVersion.chapters } : movie;
              }, setMovie);
            }} />
        </fieldset>}
        {source.current && <LibraryMoviePlayer key={(movie.slotId ?? '') + ':' + movie.id + ':' + movie.versionId} movie={movie} source={source.current} release={release} disabled={busy} playback={playback}
          onStopped={() => void run(active => active.call('details', movie.id, movie.versionId, movie.slotId), setMovie)} />}
        {download && <button className="secondary" type="button" disabled={busy} onClick={() => {
          const worker = source.current!;
          void navigator.storage.persist?.().catch(() => undefined);
          setFailedDownloadSlot(undefined);
          setDownloadSlotId(download.slotId);
          void worker.call('startDownload', download).catch(() => {
            if (worker === source.current) setFailedDownloadSlot(download.slotId);
          });
        }}>{t('library:saveOffline')}</button>}
        {groupSlots.some(slot => slot.slotId === movie.slotId) && <button className="secondary" disabled={busy}
          onClick={() => void run(async () => { await release.current?.(); return movie.slotId; }, setGroupSlotId)}>{t('library:syncPlay')}</button>}
        {movie.favorite !== undefined && <button className="secondary" type="button" aria-pressed={movie.favorite} disabled={busy}
          onClick={() => void run(active => active.call('setFavorite', movie, !movie.favorite), setMovie)}>Favorite</button>}
        {movie.year && <p>{movie.year}</p>}
        {movie.overview && <p dir="auto">{movie.overview}</p>}
        <dl>{movie.duration > 0 && <><dt>{t('library:duration')}</dt><dd>{formatPlaybackTime(movie.duration)}</dd></>}
          {movie.position > 0 && <><dt>{t('library:resumePosition')}</dt><dd>{formatPlaybackTime(movie.position)}</dd></>}</dl>
        {source.current && Object.keys(movie.providerIds ?? {}).length > 0
          && (slots.some(slot => slot.slotId === movie.slotId && slot.capabilities.includes('crossSourceSyncHub'))
            || watchDestinations.some(destination => destination.originSlotId === movie.slotId && destination.targetSlotId))
          && <LibraryWatchHistory key={(movie.slotId ?? '') + ':' + movie.id + ':' + movie.versionId} movie={movie} source={source.current} />}
      </article>}
    </>}
    {busy && <p role="status">{t('library:loading')}</p>}
    {error && <p role="alert" className="error">{t(error)}</p>}
  </section>;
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
