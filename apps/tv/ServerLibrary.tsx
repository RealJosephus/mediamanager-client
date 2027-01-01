import { PlaybackRecovery, type LocalRecovery } from '@mediamanager/app-state/playback-recovery';
import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import { backStack } from '@mediamanager/app-state/back-stack';
import { useRoomSession, type SyncLibraryView } from '@mediamanager/app-state/sync-play-view';
import { openTvGroup } from './group-connection';
import { useLibraryEvents } from './library-realtime';
import { changeReceiverQueue, isReceiverQueueCommand, openPlaybackReceiver, ReceivedAudio, receiverHasNext, receiverVideoQueue, type ReceiverMessage, type ReceiverQueue, type ReceiverState } from '@mediamanager/app-state/playback-receiver';
import type { ReceiverPreview } from '@mediamanager/app-state/playback-receiver';
import { TVReceiverMessage, TVReceiverPreview } from './TVReceiverMessage';
import type { DeviceTransport, MergedBrowseCursor, MergedBrowseResult } from '@mediamanager/app-state/library';
import { localizeConnectionGuide, type SourceReceiverCommand } from '@mediamanager/plugin-sdk';
import { nextPlaylistVideo, playlistVideoDetail, useListNavigation } from '@mediamanager/app-state/playlists';
import { useAdminTarget } from '@mediamanager/app-state/admin';
import { TVPlaylists } from './TVPlaylists';
import { canPlayVideo, currentVideoSources, discoveryWork, followingEpisode, watchHistoryTarget, playbackFailure, resolveEpisodeSource, resolveVideoStep, resumeAt, retryTranscode,
  episodeHeading, mediaHeading, opensGuide, refreshEditedVideo, seasonPlayedAction, videoPlan, videoSelection, videoStartFailure, type Preselection, type VideoStep } from '@mediamanager/app-state/video';
import { TVDiscoveryDetail, TVVideoDetail, VideoFailure, WorkPanel, type TVWork, type VideoIssue } from './TVVideoDetail';
import { catalogWork } from '@mediamanager/app-state/catalog';
import { appendEntries, cardKey, refreshVisiblePages, useLibraryHome, type CatalogCard, type ConnectionOverview, type VideoPlaylist } from '@mediamanager/app-state/home';
import { useProfileLock, type ProfileRenewal } from '@mediamanager/app-state/profile-lock';
import { playbackSlotLabels } from '@mediamanager/app-state/playback-plugins';
import { usePlaybackPlugins } from './playback-plugins';
import { TVHome, type HomeLocation } from './TVHome';
import { TVDeviceDisplaySwitches } from './TVHomeSettings';
import { parseQualityDefaults, qualitySettings, type QualityDefaults } from '@mediamanager/app-state/quality-preferences';
import { useTransferTest } from '@mediamanager/app-state/transfer-test';
import { discoveryOrders, useLocalePreferences, usePreference } from '@mediamanager/app-state/preferences';
import { deviceApprovalLabel, useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { useConnectionForm, withoutSecrets } from '@mediamanager/app-state/connection-form';
import { toBase64 } from '@exodus/bytes/base64.js';
import { ForegroundPlayback, usePlaybackPriority } from '@mediamanager/app-state/music-playback';
import { FlashList } from '@shopify/flash-list';
import { useAppliedLocales, useMessages } from '@mediamanager/i18n/react';
import type { LibraryMovie, LibrarySeries, LibraryStream, MergedCatalogEntry, MergedSourceRef, RegisteredSourcePluginInfo } from '@mediamanager/app-state/library';
import { readTVSeries, type Series } from './series';
import { accessibleMediaSlots, isDirectoryOnly, isPersonalMediaSlot, type ConnectionSlot } from '@mediamanager/host-core';
import { useMediaDirectory } from '@mediamanager/app-state/files';
import { FileLibrary } from './FileLibrary';
import { accountChoices, sourceAlias, sourceRemovalReview, type SourceRemoval } from '@mediamanager/app-state/accounts';
import { restoreSchemaValues, isUiFieldVisible, pluginInputValues, type QualityOption, type SourceCatalogEntry, type SourceMediaCard, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { canReplaceStream, playbackChanged, protectedStream, reportClock, streamSample, type TrackDelays } from './stream-playback';
import { openDecoderChoice } from './subtitle-choice';
import { Text } from './LocalizedText';
import { AppState, BackHandler, findNodeHandle, Image, Linking, Platform, Pressable, ScrollView, TextInput, TVEventControl, View, type PressableInstance } from 'react-native';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles';
import { Action, BrowseSearch, LibraryHeading, NavigationAction, PageFooter, RetryNotice, actionListContent } from './Action';
import { TVFolioAppIcon } from './Brand';
import { closeLibrary, createLibraryDeviceId, openLibrary } from './library';
import { VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';
import { refreshRecording, videoContext, videoTrackRequest } from './video-context';
import { PhotoLibrary } from './PhotoLibrary';
import { LiveTv } from './LiveTv';
import { MusicLibrary, TVReceivedMusic } from './MusicLibrary';
import { BookLibrary } from './reader/BookLibrary';
import { PluginFields, TVChoices } from './PluginFields';
import { ConnectionGuide, guideBack, type GuidePosition } from './ConnectionGuide';
import { FormScroll } from './FormScroll';
import { LibraryAdmin } from './LibraryAdmin';
import { SyncPlay } from './SyncPlay';
import { TVLocaleSettings } from './TVLocaleSettings';
import { TVDownloads, type DownloadPage } from './TVDownloads';
import { TVProxySettings } from './TVProxySettings';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type TextInputHandle = ComponentRef<typeof TextInput>;
type Inset = { paddingHorizontal: number; paddingVertical: number };
type Shelf = 'movie' | 'series' | 'resume' | 'next' | 'trending';
type Card = { key: string; id: string; title: string; kind: 'movie' | 'series' | 'episode'; slotId?: string; poster?: string; merged?: MergedCatalogEntry };
type Catalog = {
  entries: Card[]; next: number | null; cursor?: MergedBrowseCursor; retryCursor?: MergedBrowseCursor; warnings?: string[];
  pageCount?: number; loaded?: MergedBrowseResult['loaded'];
};
type Sequence = { main: LibraryMovie; steps: VideoStep[]; index: number; tracks: Preselection; playlist?: VideoPlaylist; receiver?: ReceiverQueue };
type Run = { generation: number; cancelled?: boolean; queue: Sequence; movie: LibraryMovie; stream: LibraryStream; network: NetworkPlayback; seen?: PlaybackState;
  transport?: (command: DeviceTransport) => void | Promise<void>; deferred?: DeviceTransport[];
  replacement?: Promise<void>; advancing?: boolean; commandActive?: () => boolean; lastTracks?: Preselection;
  readTracks?: Parameters<NetworkPlayback['observe']>[1]; reportedAt: number; running: Promise<unknown>; stopped: boolean; started: boolean };
type ResumeOptions = { levels?: import('@mediamanager/app-state/playback-levels').PlaybackLevels; mediaSourceId?: string;
  rendition?: QualityOption;
  audioStreamIndex?: number; subtitleStreamIndex?: number; subtitleExplicit?: boolean; paused?: boolean; delays?: TrackDelays; quality?: QualityOption };

function card(entry: SourceCatalogEntry, kind: Card['kind'], slotId?: string): Card {
  return { key: `${slotId ?? ''}:${entry.id}`, id: entry.id, title: entry.title, kind, slotId, poster: entry.posterUrl };
}

function mergedCard(entry: MergedCatalogEntry): Card {
  return { key: entry.key, id: entry.targetItemId, kind: entry.domain, title: entry.title,
    slotId: entry.targetSlotId, poster: entry.posterUrl, merged: entry };
}

function ConnectionPortal({ url, image }: { url: string; image?: Uint8Array }) {
  const t = useMessages(), [failed, fail] = useState(false);
  const scan = t('library:externalPageQr', { host: new URL(url).hostname });
  return <View className="gap-3">
    <View className="flex-row gap-5 items-center">
      {image && <Image accessibilityLabel={scan} source={{ uri: 'data:image/png;base64,' + toBase64(image) }}
        style={{ width: 256, height: 256 }} />}
      <View className="flex-1 gap-2">
        {image && <Text className="text-ink text-xl">{scan}</Text>}
        <Text className="text-secondary text-lg" style={{ writingDirection: 'ltr' }}>{url}</Text>
      </View>
    </View>
    <View className="items-start">
      <Action label={t('library:openExternalPage')} press={() => {
        fail(false);
        void Linking.openURL(url).catch(() => fail(true));
      }} />
      {failed && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:unavailableExternal')}</Text>}
    </View>
  </View>;
}

function QualitySettings({ hub, slots, locale, autoLoad = false }: {
  hub: Hub; slots: readonly ConnectionSlot[]; locale: string; autoLoad?: boolean;
}) {
  const t = useMessages();
  const tests = useTransferTest(hub, slots, locale);
  const [values, setValues] = useState<QualityDefaults>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function update(next?: QualityDefaults) {
    if (pending) return;
    setPending(true);
    setError(false);
    try { setValues(await (next ? hub.setQualityDefaults(next) : hub.qualityDefaults())); }
    catch { setError(true); }
    finally { setPending(false); }
  }
  useEffect(() => {
    if (autoLoad && !values && !pending) void update();
  }, [autoLoad]);
  return <View className="gap-3">
    {!autoLoad && <Action label={t('library:qualityDefaults')} checked={!!values} press={() => {
      if (!pending) values ? setValues(undefined) : void update();
    }} />}
    {autoLoad && <Text className="text-secondary text-lg">{t('library:qualityDefaultsNote')}</Text>}
    {autoLoad && !values && !error && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {values && qualitySettings.map(field => <View key={field.key} className="gap-2 rounded-xl bg-stage p-4">
      <Text className="text-ink text-xl font-semibold">{t(field.labelKey)}</Text>
      <TVChoices
        label={t(field.labelKey)}
        disabled={pending}
        selected={[values[field.key]]}
        choices={field.choices.map(({ labelKey, value }) => ({ value, label: t(labelKey) }))}
        choose={value => void update(parseQualityDefaults({ ...values, [field.key]: value }))}
      />
    </View>)}
    {error && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:qualityError')}</Text>}
    {autoLoad && error && !values && <Action label={t('common:retry')} press={() => void update()} />}
    {(!autoLoad || values || error) && tests.length > 0 && <>
      <Text className="text-ink text-xl font-semibold">{t('library:transferTitle')}</Text>
      <Text className="text-secondary text-lg">{t('library:transferNote')}</Text>
      {tests.map(row => <View key={row.slotId} className="gap-2 rounded-xl bg-stage p-4">
        <Text className="text-ink text-xl font-semibold">{row.label}</Text>
        {row.status && <Text accessibilityLiveRegion="polite" accessibilityRole={row.failed ? 'alert' : undefined}
          className={row.failed ? 'text-red-200 text-lg' : 'text-secondary text-lg'}>{row.status}</Text>}
        {row.suggestion && <Text className="text-ink text-lg">{row.suggestion}</Text>}
        <Action label={row.action} accessibilityLabel={row.action + ' · ' + row.label} disabled={row.disabled} press={row.press} />
      </View>)}
    </>}
  </View>;
}

interface ServerLibraryProps { insets: Inset; close(): void; notices(): void }

export function ServerLibrary(props: ServerLibraryProps) {
  const [generation, reset] = useState(0);
  const suspend = useMemo(() => () => reset(value => value + 1), []);
  return <LibrarySession key={generation} {...props} suspend={suspend} />;
}

function LibrarySession({ insets, close, notices, suspend }: ServerLibraryProps & { suspend(): void }) {
  const t = useMessages();
  const [hub, setHub] = useState<Hub>();
  const localePrefs = useLocalePreferences(hub);
  const locales = useAppliedLocales(localePrefs.values);
  const movieOrder = usePreference(hub, 'discovery_order', 'popular');
  const seriesOrder = usePreference(hub, 'discovery_series_order', 'popular');
  const period = usePreference(hub, 'trending_window', 'day');
  const [settingsTab, setSettingsTab] = useState<'sources' | 'display' | 'language' | 'quality' | 'proxy'>('sources');
  const [installedSources, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const plugins = useMemo(() => installedSources.map(plugin => ({ ...plugin, name: pluginLabel(plugin) })),
    [installedSources, locales.resolvedLanguage]);
  const [removal, setRemoval] = useState<SourceRemoval>();
  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const events = useLibraryEvents(hub, slots);
  const [overview, setOverview] = useState<ConnectionOverview>();
  const [visibilityRevision, invalidateVisibility] = useState(0);
  useEffect(() => {
    if (!hub || !events.accessRevision) return;
    let active = true;
    void hub.connectionOverview().then(saved => {
      if (active) { setSlots(saved.slots); setOverview(saved); }
    }).catch(() => undefined);
    return () => { active = false; };
  }, [hub, events.accessRevision]);
  const [revision, setRevision] = useState(0);
  const [renewing, setRenewing] = useState<ProfileRenewal>();
  const [resetDiscovery, setResetDiscovery] = useState(false);
  const [location, navigate] = useState<HomeLocation>({ path: [] });
  const [legacy, setLegacy] = useState(false);
  const [targetCard, setTargetCard] = useState<CatalogCard>();
  const [notice, setNotice] = useState('');
  const [scope, setScope] = useState('');
  const [shelf, setShelf] = useState<Shelf>('movie');
  const discoveryOrder = shelf === 'series' ? seriesOrder : movieOrder;
  const [catalog, setCatalog] = useState<Catalog | null>();
  const [paging, setPaging] = useState<'more' | 'retry'>();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState(false);
  const { adminSlot, setAdminSlotId, adminEntry, adminKey, editMetadata, openAccount } = useAdminTarget(slots, overview?.unavailable, overview?.locked);
  const [destinations, setDestinations] = useState<Awaited<ReturnType<Hub['watchSyncDestinations']>>>([]);
  const [login, setLogin] = useState<RegisteredSourcePluginInfo>();
  const [reading, readGuide] = useState<GuidePosition>();
  const guide = useMemo(() => login?.connectionGuide && localizeConnectionGuide(login.connectionGuide, locales.uiLocale),
    [login, locales.uiLocale]);
  const topic = guide?.topics.find(row => row.id === reading?.topic);
  const [alias, setAlias] = useState('');
  const [editingAlias, setEditingAlias] = useState<string>();
  const [values, setValues] = useState<SourcePluginFieldValues>({});
  const [series, setSeries] = useState<Series>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [alternatives, setAlternatives] = useState<MergedCatalogEntry>();
  const [issue, setIssue] = useState<VideoIssue>();
  const [trail, setTrail] = useState<{ movie?: LibraryMovie; series?: Series; alternatives?: MergedCatalogEntry;
    discovery?: MergedCatalogEntry; selected?: string; work?: TVWork }[]>([]);
  const [work, selectWork] = useState<TVWork>();
  const [lastEpisode, selectEpisode] = useState<string>();
  const changed = useRef(false);
  const [discovery, setDiscovery] = useState<MergedCatalogEntry>();
  const [player, setPlayer] = useState<Run>();
  const playerGeneration = useRef(0);
  const [receiver, listen] = useState<ConnectionSlot>();
  const [receiverState, showReceiver] = useState<ReceiverState>('connecting');
  const [receiverMessage, showReceiverMessage] = useState<ReceiverMessage>();
  const [receiverPreview, showReceiverPreview] = useState<ReceiverPreview>();
  const remote = useRef<ReturnType<typeof openPlaybackReceiver> | undefined>(undefined);
  const remoteAudio = useRef<ReceivedAudio | undefined>(undefined);
  const [receivedAudio, setReceivedAudio] = useState<ReceivedAudio>();
  const [, refreshReceiverQueue] = useState(0);
  const [photosOpen, setPhotosOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
  const musicPriority = usePlaybackPriority();
  const [booksOpen, setBooksOpen] = useState(false);
  const [downloadPage, showDownloads] = useState<DownloadPage>();
  const closeDownloads = useCallback(() => showDownloads(undefined), []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const deviceSignIn = useDeviceSignIn();
  const assistance = useConnectionForm();
  const assistancePage = assistance.form?.page;
  const mounted = useRef(false), operation = useRef<symbol | undefined>(undefined), focus = useRef<string | null>(null);
  const catalogOperation = useRef<AbortController>(undefined);
  const playerRef = useRef<Run | null>(null), device = useRef<string | null>(null);
  const credentials = useRef(new Map<string, TextInputHandle>());
  const loginFields = (assistance.active ? assistancePage?.schema : login?.uiSchema)?.sections.flatMap(section => section.fields)
    .filter(field => isUiFieldVisible(field, assistance.form?.values ?? values)) ?? [];
  const urlField = loginFields.find(field => field.format === 'url');
  const urlValue = urlField && values[urlField.id];
  const loginUrl = typeof urlValue === 'string' ? urlValue.trim() : '';
  const setupProbe = useRef<{ url: string; request: Promise<boolean> } | undefined>(undefined);
  const [setupAddress, setSetupAddress] = useState<string>();
  const needsSetup = !!loginUrl && setupAddress === loginUrl;
  useLayoutEffect(() => {
    setSetupAddress(undefined);
    return () => { setupProbe.current = undefined; };
  }, [hub, login, loginUrl, assistance.active]);
  function checkSetup(url: string) {
    if (!hub || !login || renewing || assistance.active || !login.serverProbe?.info?.setupComplete
      || !login.capabilities.includes('connectionFlow') || !url || url !== loginUrl) return;
    if (setupProbe.current?.url === url) return setupProbe.current.request;
    const request = hub.detectSource(url, login.id).then(result => result?.id === login.id && result.setupRequired === true, () => false);
    setupProbe.current = { url, request };
    void request.then(required => {
      if (setupProbe.current?.request !== request || !required) return;
      setError('');
      setValues(previous => withoutSecrets(login.uiSchema, previous));
      setSetupAddress(url);
    });
    return request;
  }
  const firstFieldId = loginFields[0]?.id;
  const [formEntry, setFormEntry] = useState<number>();
  useLayoutEffect(() => {
    const first = firstFieldId && credentials.current.get(firstFieldId);
    setFormEntry(first ? findNodeHandle(first) ?? undefined : undefined);
  }, [login, firstFieldId, deviceSignIn.challenge, assistancePage, reading]);
  useEffect(() => {
    if (!assistancePage) return;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'background') return;
      for (const section of assistancePage.schema?.sections ?? []) {
        for (const field of section.fields) if (field.kind === 'secret') credentials.current.get(field.id)?.clear();
      }
      assistance.clearSecrets();
    });
    return () => subscription.remove();
  }, [assistancePage, assistance.clearSecrets]);
  const inputFields = loginFields.filter(field => field.kind === 'text' || field.kind === 'secret' || field.kind === 'number');
  const profile = useProfileLock(overview, (id, pin, unlock) => unlock ? hub!.unlockProfile(id, pin!) : hub!.setProfileLock(id, pin),
    async id => {
      if (id) { await hub!.selectSlot(id); await hub!.writePreference('view_scope', 'single'); }
      return refreshSlots(hub!);
    }, (next, select) => { applySlots(next); if (select) setSources(false); });
  const prompt = profile.prompt;
  const sensitive = profile.sensitive || !!renewing && (profile.enabled(renewing.slotId)
    || renewing.capabilities.includes('profileLock') && !!overview?.unavailable.includes(renewing.slotId));
  useEffect(() => {
    if (!sensitive) return;
    const subscription = AppState.addEventListener('change', state => { if (state === 'background') suspend(); });
    if (AppState.currentState === 'background') suspend();
    return () => subscription.remove();
  }, [sensitive, suspend]);
  const originSlots = overview ? accessibleMediaSlots(overview) : [];
  const downloadSlots = overview ? accessibleMediaSlots(overview, 'downloads') : [];
  const accounts = accountChoices(slots, locales.formatLocale);
  const discoveryIds = new Set(plugins.filter(plugin => plugin.directDiscovery).map(plugin => plugin.id));
  const syncApi = useMemo<SyncLibraryView | undefined>(() => hub ? ({
    open: id => openTvGroup(hub, id), details: (id, slotId) => hub.details(id, undefined, slotId),
    search: (term, offset, slotId, seriesId) => hub.searchSyncItems(slotId, term, offset, seriesId),
  }) : undefined, [hub]);
  const sync = useRoomSession(syncApi, originSlots.filter(slot => slot.capabilities.includes('syncPlay')));
  const { slot: groupSlot, available: groupSlots, state: syncState } = sync;
  const group = syncState?.group, groupPlaying = !!syncState?.playback;
  const groupLabel = group ? t('library:groupStatus', { name: group.name, count: group.participants.length })
    : sync.canRejoin ? t('library:groupRejoin') : syncState?.rejoinId ? t('library:groupDisconnected') : undefined;
  const sourceSlot = overview?.landing === 'discovery' ? undefined :
    originSlots.find(slot => slot.slotId === (scope || overview?.activeSlotId)) ?? (scope ? undefined : originSlots[0]);
  const catalogSlot = shelf === 'next' || shelf === 'resume' ? sourceSlot?.slotId ?? '' : scope;
  const home = useLibraryHome(hub, { ...(overview ?? { slots: [], unavailable: [], merged: false }), visibilityRevision },
    { television: true, locale: locales.uiLocale }, String(revision), hub, plugins);
  const lists = useListNavigation(home);
  const photoSlots = originSlots.filter(slot => slot.capabilities.includes('photos'));
  const fileSlots = originSlots.filter(slot => slot.capabilities.includes('vfs'));
  const folders = useMediaDirectory(hub, fileSlots, locales, detail => {
    setTrail([]); setAlternatives(undefined); setMovie(detail);
  });
  const openFolders = !groupPlaying && fileSlots.length ? () => folders.select(sourceSlot?.slotId) : undefined;
  const liveSlots = originSlots.filter(slot => slot.capabilities.includes('liveTvDvr'));
  const musicSlots = originSlots.filter(slot => slot.capabilities.includes('music'));
  const readerSlots = originSlots.filter(slot => slot.capabilities.includes('reader'));
  const occupied = musicPriority.occupied || !!player || !!receiver;
  function revokeVideo(session: Run) {
    if (!hub || playerRef.current !== session) return;
    session.cancelled = true;
    if (receiver) remote.current?.output();
    playerRef.current = null;
    setPlayer(undefined);
    if (session.stopped) return;
    session.stopped = true;
    void report(hub, session, 'stop', session.seen ?? {
      time: session.network.position, duration: session.movie.duration, paused: true, ended: false,
    });
  }
  useLayoutEffect(() => {
    const grant = player?.stream.accessSignal;
    if (!grant || !player) return;
    const revoke = () => revokeVideo(player);
    if (grant.aborted) { revoke(); return; }
    grant.addEventListener('abort', revoke, { once: true });
    return () => grant.removeEventListener('abort', revoke);
  }, [player, hub]);
  useLayoutEffect(() => hub?.subscribeCatalogRevoked(id => {
    invalidateVisibility(value => value + 1);
    setOverview(current => !current || current.unavailable.includes(id) ? current
      : { ...current, unavailable: [...current.unavailable, id] });
    if (lists.route?.slot === id) lists.close();
    if (downloadSlots.some(slot => slot.slotId === id)) closeDownloads();
    const current = playerRef.current;
    if (current?.movie.slotId === id) revokeVideo(current);
    if (receiver?.slotId === id) leaveReceiver();
    if (targetCard?.slot.slotId === id) {
      setTargetCard(undefined); setLiveOpen(false); setBooksOpen(false); setPhotosOpen(false); setMusicOpen(false);
    }
    if (sourceSlot?.slotId === id || !catalogSlot || overview?.merged) {
      navigate({ path: [] });
      setCatalog(undefined); setPaging(undefined); setAlternatives(undefined);
      setDiscovery(undefined); setTrail([]);
      setLegacy(overview?.landing === 'discovery');
    }
    if (movie?.slotId === id || series?.detail.slotId === id || work?.origin?.slotId === id) {
      setMovie(undefined); setSeries(undefined); selectEpisode(undefined); selectWork(undefined);
      setAlternatives(undefined); setDiscovery(undefined); setTrail([]); setIssue(undefined);
    }
  }));
  const expanded = musicOpen && !adminSlot && musicSlots.length > 0 && !occupied;
  type FocusButton = PressableInstance & { requestTVFocus?(): void };
  const cards = useRef(new Map<string, FocusButton>());
  const musicButton = useRef<FocusButton>(null);
  const compactTitle = useRef<FocusButton>(null);
  const homeCard = useRef<FocusButton>(null);
  const wasExpanded = useRef(false);
  useLayoutEffect(() => {
    const covered = expanded || sync.visible;
    const returning = wasExpanded.current && !covered;
    wasExpanded.current = covered;
    if (!returning || occupied) return;
    // Keep focus on the minimized player. If playback ended, restore the catalog instead.
    const frame = requestAnimationFrame(() => {
      const last = focus.current && cards.current.get(focus.current);
      const fallback = homeCard.current ?? cards.current.get(catalog?.entries[0]?.key ?? '') ?? musicButton.current;
      (compactTitle.current || last || fallback)?.requestTVFocus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, occupied, sync.visible]);

  async function load(target: Hub, kind: Shelf, slotId: string, term: string, offset: number, cursor?: MergedBrowseCursor,
    refresh?: MergedBrowseResult['loaded'], signal?: AbortSignal): Promise<Catalog> {
    if (!slotId && (kind === 'next' || kind === 'resume')) return { entries: [], next: null };
    if (kind === 'next') {
      const { entries, next } = await target.nextUp(offset, slotId, signal);
      return { next, entries: entries.map(entry => ({ key: `${slotId}:${entry.id}`, id: entry.id, kind: 'episode',
        title: episodeHeading(entry).text, slotId: slotId || undefined })) };
    }
    if ((!slotId || overview?.landing === 'discovery') && kind !== 'resume') {
      const options = { discoverySlotId: slotId || undefined, refresh,
        discoveryOrder: kind === 'trending' ? period.value : overview?.landing === 'discovery' ? discoveryOrder.value : undefined };
      let result = await target.browseMerged(kind, term, { ...options, cursor }, signal);
      while (result.refreshing && result.cursor && !signal?.aborted) {
        result = await target.browseMerged(kind, term, { ...options, cursor: result.cursor }, signal);
      }
      return { next: result.nextOffset, cursor: result.cursor, retryCursor: result.retryCursor, loaded: result.loaded,
        warnings: result.warnings, entries: result.entries.map(mergedCard) };
    }
    const result = kind === 'series' ? await target.browseSeries(term, offset, slotId, signal)
      : await target.browse(term, offset, kind === 'resume', slotId || undefined, signal);
    return { next: result.next, entries: result.entries.map(entry => card(entry, kind === 'series' ? 'series' : 'movie', slotId)) };
  }

  async function runCatalog<T>(work: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void) {
    if (operation.current) return;
    const owner = new AbortController();
    catalogOperation.current = owner;
    try {
      await run(async () => {
        try { return await work(owner.signal); }
        catch (error) { if (owner.signal.aborted) throw Error('cancelled'); throw error; }
      }, result => { if (!owner.signal.aborted) apply(result); });
    } finally { if (catalogOperation.current === owner) catalogOperation.current = undefined; }
  }

  async function run<T>(work: () => Promise<T>, apply: (result: T) => void) {
    if (operation.current) return;
    const token = Symbol();
    operation.current = token;
    setError(''); setBusy(true);
    try { const result = await work(); if (operation.current === token) apply(result); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      if (code === 'Playback cancelled' || code === 'cancelled') return;
      if (operation.current === token) setError(t(code === 'identity-mismatch' ? 'library:differentIdentity' : code === 'unauthorized' ? login ? 'library:loginError' : 'library:expired'
        : code === 'playback-limit' ? 'library:playbackLimit'
        : code === 'forbidden' ? 'library:forbidden'
        : code === 'unsupported' ? 'library:unsupported'
        : code === 'stop-failed' ? 'library:disableSourceFailed'
        : code === 'device-sign-in-expired' ? 'library:deviceSignInExpired'
        : code === 'device-sign-in-unavailable' ? 'library:deviceSignInUnavailable' : 'library:requestError'));
    } finally {
      if (operation.current === token) { operation.current = undefined; setBusy(false); }
    }
  }

  useEffect(() => {
    mounted.current = true;
    void run(async () => {
      const target = await openLibrary();
      return { target, info: await refreshSlots(target) };
    }, ({ target, info }) => {
      setHub(target);
      applySlots(info);
      const [saved] = info;
      if (saved.landing === 'administration') {
        setSources(true);
        if (saved.slots.length === 1 && !saved.unavailable.length) setAdminSlotId(saved.slots[0]!.slotId);
      }
    });
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void openLibrary().then(target => target.flushWatchQueue()).catch(() => undefined);
    });
    return () => {
      catalogOperation.current?.abort();
      operation.current = undefined; mounted.current = false; subscription.remove(); closeLibrary();
    };
  }, []);

  useEffect(() => {
    if (!legacy || !hub || !slots.length || movie || series || discovery || sources || folders.slot || photosOpen || liveOpen || booksOpen) return;
    if (overview?.landing === 'discovery' && (!discoveryOrder.loaded || !period.loaded)) return;
    const owner = new AbortController();
    load(hub, shelf, catalogSlot, query, 0, undefined, undefined, owner.signal).then(page => {
      if (!owner.signal.aborted) setCatalog(page);
    }, () => {
      if (owner.signal.aborted) return;
      if (catalog) setError(t('library:requestError'));
      else setCatalog(null);
    });
    return () => owner.abort();
  }, [legacy, hub, slots, shelf, catalogSlot, query, sources, movie, series, discovery, folders.slot, photosOpen, liveOpen, booksOpen, overview?.landing, discoveryOrder.loaded, discoveryOrder.value, period.loaded, period.value, t]);

  const warning = catalog?.warnings?.length ? t('library:sourceUnavailable', { names: catalog.warnings.join(', ') }) : undefined;
  const canReconcile = events.foreground && !busy && !occupied && !sources && !adminSlot && !sync.visible &&
    !movie && !series && !discovery && !folders.slot && !photosOpen && !liveOpen && !booksOpen && !musicOpen && !lists.route;
  useEffect(() => {
    if (!hub || !canReconcile || !events.changes.size || (legacy && catalog === undefined)) return;
    const owner = new AbortController();
    let active = true;
    const timer = setTimeout(() => {
      const relevant = [...events.changes].filter(([id]) => !catalogSlot || overview?.merged || catalogSlot === id);
      if (!relevant.length) { events.acknowledge(); return; }
      if (relevant.some(([, change]) => !change.cardsOnly)) home.refresh();
      else home.refreshCards();
      if (!legacy) { events.acknowledge(); return; }
      const read = (offset: number) => load(hub, shelf, catalogSlot, query, offset, undefined, catalog?.loaded, owner.signal);
      const refreshed = catalog?.loaded || !catalog ? read(0) :
        refreshVisiblePages(read, entry => entry.key, catalog.pageCount ?? 1, () => !active);
      void refreshed.then(page => { if (active) setCatalog(page); }, () => {
        if (active) setError(t('library:requestError'));
      }).finally(() => { if (active) events.acknowledge(); });
    }, 350);
    return () => { active = false; owner.abort(); clearTimeout(timer); };
  }, [hub, canReconcile, events.changes, slots, legacy, catalog, shelf, catalogSlot, query, discoveryOrder.value, period.value, t]);
  function readCatalog(mode: 'more' | 'retry') {
    if (!hub || busy || operation.current) return;
    const cursor = mode === 'retry' ? catalog?.retryCursor : catalog?.cursor;
    const offset = mode === 'more' ? catalog?.next : 0;
    if (offset == null) return;
    setPaging(mode);
    void runCatalog(signal => load(hub, shelf, catalogSlot, query, offset, cursor, undefined, signal), page => {
      // Merged reads include all settled sources. Only single-source appends need combining.
      setCatalog(current => {
        if (current !== catalog) return current;
        if (cursor || !catalog || !offset) return page;
        return { ...page, pageCount: (catalog.pageCount ?? 1) + 1,
          entries: appendEntries(catalog.entries, page.entries, item => item.key) };
      });
    }).finally(() => setPaging(undefined));
  }

  function refreshSlots(target: Hub) {
    return Promise.all([target.connectionOverview(), target.listPlugins(), target.watchSyncDestinations()]);
  }

  function togglePlugin(plugin: RegisteredSourcePluginInfo, confirmed = false) {
    if (!hub || busy) return;
    if (plugin.enabled && !confirmed && slots.some(slot => slot.pluginId === plugin.id)) {
      setRemoval({ kind: 'plugin', plugin });
      return;
    }
    void run(async () => { await hub.setPluginEnabled(plugin.id, !(plugin.enabled || plugin.onDemand)); return refreshSlots(hub); }, applySlots);
  }

  function confirmRemoval() {
    if (!hub || busy || !removal) return;
    setRemoval(undefined);
    if (removal.kind === 'plugin') { togglePlugin(removal.plugin, true); return; }
    const { slotId } = removal;
    void run(async () => { await hub.removeSlot(slotId); return refreshSlots(hub); }, result => {
      const [next] = result, selected = next.slots.find(item => item.slotId === next.preferredSlotId);
      if (overview?.preferredSlotId === slotId && selected) setNotice(t('home:preferredChanged', { name: home.sourceName(selected) }));
      applySlots(result);
    });
  }

  function openDiscovery(plugin: RegisteredSourcePluginInfo) {
    if (!hub || busy) return;
    void run(async () => {
      const catalog = await hub.openDiscoveryCatalog(plugin.id);
      await hub.selectSlot(catalog.slotId);
      await hub.writePreference('view_scope', 'single');
      return refreshSlots(hub);
    }, saved => { applySlots(saved); setSources(false); });
  }

  function applySlots([saved, registered, watch]: Awaited<ReturnType<typeof refreshSlots>>) {
    setSlots(saved.slots); setPlugins(registered); setDestinations(watch);
    setOverview(saved);
    setScope(saved.merged || saved.landing === 'administration' ? '' : saved.activeSlotId ?? '');
    if (saved.landing === 'discovery' && overview?.landing !== 'discovery') {
      setShelf('trending'); setSearch(''); setQuery('');
    } else if (saved.landing !== 'discovery' && shelf === 'trending') setShelf('movie');
    setLegacy(saved.landing === 'discovery');
    navigate({ path: [] });
    setCatalog(undefined);
  }
  function changeScope(slotId: string) {
    if (!hub) return;
    const slot = slots.find(slot => slot.slotId === slotId);
    if (slot && profile.isLocked(slotId)) { profile.open(slot, true); return; }
    void run(async () => {
      if (slotId) await hub.selectSlot(slotId);
      await hub.writePreference('view_scope', slotId ? 'single' : 'all');
      return refreshSlots(hub);
    }, saved => { applySlots(saved); setSources(false); });
  }

  function open(entry: Card, options: { explicitSource?: boolean; related?: SourceMediaCard; visit?: TVWork; autoplay?: boolean } = {}) {
    if (!hub) return;
    if (!options.related && !options.explicitSource && !entry.merged?.unavailableSources?.length) focus.current = entry.key;
    void runCatalog(async signal => {
      let target = entry;
      if (!options.explicitSource && entry.merged) {
        const merged = await hub.resolveMergedEntry(entry.merged, signal);
        signal.throwIfAborted();
        if (merged.metadataOnlyFallback) return { discovery: merged };
        target = { ...entry, id: merged.targetItemId, slotId: merged.targetSlotId, merged };
      }
      if (target.kind === 'series') return { series: await readTVSeries(hub, target.id, target.slotId, target.merged, undefined, signal) };
      const selection = videoSelection(target.merged, target.slotId, target.id);
      const version = target.merged ? options.explicitSource ? undefined : target.merged.mediaCard?.versionId : options.related?.versionId;
      return { movie: await hub.details(target.id, version, target.slotId, false, selection, signal), alternatives: target.merged };
    }, result => {
      if (options.related) setTrail(rows => [...rows, { movie, series, alternatives, discovery, selected: lastEpisode, work: options.visit }]);
      selectWork(undefined);
      setDiscovery(result.discovery); setMovie(result.movie); setSeries(result.series);
      setAlternatives(result.alternatives); selectEpisode(undefined);
      const target = result.movie;
      if (target && (options.related?.kind === 'trailer' || options.related?.kind === 'video')) queueMicrotask(() => {
        if (mounted.current) begin(target, 0, {}, 'skip');
      });
      else if (target && options.autoplay && !group && result.alternatives?.playable) queueMicrotask(() => {
        if (mounted.current) begin(target, resumeAt(target, displayFor(target)));
      });
    });
  }

  function report(target: Hub, session: Run, event: 'start' | 'progress' | 'stop', state: PlaybackState,
    readTracks = session.readTracks) {
    const previous = session.running;
    const queue = session.queue.receiver;
    const output = queue ? { ...state.levels, queue: receiverVideoQueue(queue, session.movie.id) } : state.levels;
    const clock = reportClock(state, session.network.position, !session.movie.growingRecording && !session.stream.isLive);
    const selected = readTracks?.().catch(() => undefined);
    session.running = previous.catch(() => undefined).then(async () => {
      const tracks = await selected ?? session.lastTracks;
      if (tracks) session.lastTracks = tracks;
      await target.update(session.stream.id, event, clock.position, clock.paused, tracks, clock.completed, clock.duration, output);
    });
    void session.running.catch(() => { if (mounted.current) setError(t('library:reportError')); });
    return session.running;
  }

  function displayFor(target: LibraryMovie | LibrarySeries) {
    return home.accounts.find(row => row.slot.slotId === target.slotId)?.model.settings;
  }
  function playPlaylistVideo(playlist: VideoPlaylist) {
    if (!hub || group || receiver) return;
    void runCatalog(signal => playlistVideoDetail(playlist, (id, version, slot) =>
      hub.details(id, version, slot, false, undefined, signal)), detail => {
      setMovie(detail);
      setAlternatives(undefined);
      queueMicrotask(() => {
        if (mounted.current) begin(detail, resumeAt(detail, displayFor(detail)), {}, 'all', undefined, playlist);
      });
    });
  }
  function begin(main: LibraryMovie, position: number, tracks: Preselection = {}, mode: 'all' | 'main' | 'skip' = 'all',
    next?: Sequence, playlist = next?.playlist) {
    if (!hub || operation.current || !canPlayVideo(originSlots, main.slotId)) return;
    if (groupPlaying) { sync.resume(); return; }
    setIssue(undefined);
    void run(async () => {
      let step: VideoStep | undefined;
      try {
        const queue = next ?? { main, tracks, index: 0, playlist, steps: await videoPlan(hub, main, position,
          mode === 'all' && (await hub.readPreference('cinema_mode').catch(() => null)) === 'true', mode === 'main', () => mounted.current) };
        step = queue.steps[queue.index]!;
        const target = await resolveVideoStep(hub, main, step);
        return { queue, target, preference: videoTrackRequest(target, localePrefs.values, step.role === 'main' ? queue.tracks : undefined) };
      } catch (reason) {
        const code = reason instanceof Error ? reason.message : '';
        if (['unauthorized', 'configuration-changed', 'forbidden'].includes(code)) throw reason;
        const issue = videoStartFailure(reason, step);
        const failure: VideoIssue = { ...issue, retry: () => begin(main, position, tracks, mode, next, playlist),
          skip: issue.fallback ? () => begin(main, position, tracks, issue.fallback, undefined, playlist) : undefined };
        return { failure };
      }
    }, result => {
      if (result.failure) { setIssue(result.failure); return; }
      const { queue, target, preference } = result;
      queueMicrotask(() => {
        if (mounted.current) void play(queue, target, target.position, preference);
      });
    });
  }

  function advance(main: LibraryMovie, autoplay: boolean) {
    if (!hub) return;
    void runCatalog(async signal => {
      const result = await followingEpisode(hub, main, series, signal);
      const detail = result ? await hub.details(result.next.id, undefined, main.slotId, false, undefined, signal)
        : await hub.details(main.id, main.versionId, main.slotId, false, undefined, signal);
      return { result, detail };
    }, ({ result, detail }) => {
      setMovie(detail);
      if (!result) return;
      if (series) { setSeries({ ...series, ...result }); selectEpisode(detail.id); }
      if (autoplay) queueMicrotask(() => { if (mounted.current) begin(detail, resumeAt(detail, displayFor(detail))); });
    });
  }

  function previousPlaylistVideo(playlist?: VideoPlaylist): VideoPlaylist | undefined {
    return playlist && playlist.entries[playlist.index - 1] ? { ...playlist, index: playlist.index - 1 } : undefined;
  }

  function stopPlayback(completed = false, skipItem?: 'previous' | 'next') {
    if (!hub) return;
    const session = playerRef.current;
    if (!session) return;
    if (session.stopped) {
      if (!skipItem) session.cancelled = true;
      return;
    }
    const { queue } = session;
    const next = completed && queue.index + 1 < queue.steps.length;
    const previous = skipItem === 'previous';
    const canStep = previous ? !!queue.receiver?.index : receiverHasNext(queue.receiver);
    if (receiver && remote.current && (next || (completed || skipItem) && canStep)) {
      if (session.advancing) return;
      session.advancing = true;
      const current = () => playerRef.current === session && !session.stopped && mounted.current && !session.stream.accessSignal?.aborted;
      const endpoint = remote.current;
      const transition = next ? endpoint.transition(current, async valid => {
        session.stopped = true;
        endpoint.output();
        const state = session.seen ?? { time: session.movie.duration, duration: session.movie.duration, paused: true, ended: true };
        try { await report(hub, session, 'stop', state); }
        finally {
          if (playerRef.current === session) {
            playerRef.current = null;
            if (mounted.current) setPlayer(undefined);
          }
        }
        changed.current = true;
        const active = () => valid() && !session.cancelled && !session.stream.accessSignal?.aborted && mounted.current && remote.current === endpoint;
        if (!active()) return;
        const index = queue.index + 1;
        const target = await resolveVideoStep(hub, queue.main, queue.steps[index]!);
        if (!active()) return;
        const opened = await openSession(hub, { ...queue, index }, target, target.position, {
          ...videoTrackRequest(target, localePrefs.values), levels: endpoint.savedSound(),
        }, new PlaybackRecovery(), active);
        if (active()) activate(opened);
        else await hub.update(opened.stream.id, 'stop', target.position, true);
      }) : endpoint.advance(current, skipItem);
      void transition.finally(() => {
        session.advancing = false;
        if (completed && current()) stopPlayback();
      });
      return;
    }
    const playlist = !receiver && !next && (completed || skipItem) ? queue.playlist : undefined;
    const following = previous ? previousPlaylistVideo(playlist) : nextPlaylistVideo(playlist);
    if (skipItem && !following) return;
    session.stopped = true;
    if (receiver) remote.current?.output();
    const autoplay = !receiver && !queue.playlist && completed && !next && queue.main.type === 'episode' && !!displayFor(queue.main)?.autoplayNext;
    void run(async () => {
      const state = session.seen ?? { time: session.network.position, duration: session.movie.duration, paused: true, ended: false };
      try { await report(hub, session, 'stop', state); }
      finally {
        if (playerRef.current === session) { playerRef.current = null; if (mounted.current) setPlayer(undefined); }
      }
      if (session.cancelled || session.stream.accessSignal?.aborted) return;
      if (!receiver && !next && !autoplay && !following)
        return hub.details(queue.main.id, queue.main.growingRecording ? undefined : queue.main.versionId, queue.main.slotId);
    }, detail => {
      if (session.cancelled || session.stream.accessSignal?.aborted) return;
      changed.current = true;
      if (detail) setMovie(detail);
      else queueMicrotask(() => {
        if (!mounted.current) return;
        if (next) begin(queue.main, queue.steps.find(row => row.role === 'main')!.position, queue.tracks, 'all', { ...queue, index: queue.index + 1 });
        else if (following) playPlaylistVideo(following);
        else if (autoplay) advance(queue.main, true);
      });
    });
  }

  function activate(session: Run) {
    playerRef.current = session;
    setPlayer(session);
  }

  async function play(queue: Sequence, target: LibraryMovie, position: number, resume: ResumeOptions = {}, valid?: () => boolean) {
    if (!hub) return;
    await run(() => openSession(hub, queue, target, position, resume, new PlaybackRecovery(), valid), activate);
  }

  async function openSession(hub: Hub, queue: Sequence, target: LibraryMovie, position: number, resume: ResumeOptions,
    recovery: PlaybackRecovery, valid?: () => boolean, previous?: Run, localRecovery?: LocalRecovery): Promise<Run> {
    const cancelled = () => !mounted.current || !!previous?.stream.accessSignal?.aborted || !!valid && !valid();
    if (cancelled()) throw Error('Playback cancelled');
    if (target.growingRecording && target.slotId) {
      const { video, selection } = await refreshRecording(hub, target.slotId, target.id, target, displayFor(target), localePrefs.values);
      if (cancelled()) throw Error('Playback cancelled');
      target = video;
      if (selection) {
        position = selection.position;
        resume = { levels: resume.levels, paused: resume.paused, mediaSourceId: selection.mediaSourceId,
          audioStreamIndex: selection.restoreAudio, subtitleStreamIndex: selection.restoreSubtitle };
      }
      if (queue.steps[queue.index]?.role === 'main') queue = { ...queue, main: video };
    }
    const release = musicPriority.claim();
    const mediaSourceId = resume.mediaSourceId ?? (target.versionIdIsPlaceholder ? undefined : target.versionId);
    const stream = await (localRecovery && previous ? Promise.resolve(previous.stream)
      : recovery.prepare(previous?.stream, recoveryId => hub.prepare(target.id, position, ['application/vnd.apple.mpegurl'], true, {
        mediaSourceId,
        ...(target.growingRecording ? { growingRecording: true } : { watchItem: target }),
        slotId: target.slotId, audioStreamIndex: resume.audioStreamIndex, subtitleStreamIndex: resume.subtitleStreamIndex,
        preferSeparateSubtitles: (resume.delays?.secondaryIndex ?? -1) >= 0 || !!resume.delays?.manifestSecondary || !!resume.delays?.samiSecondary || undefined,
        qualityId: resume.quality?.id, preferredTier: previous?.stream.preferredTier, recoveryId,
        supportsExternalAudio: !target.protectedContent, directVideoProfiles: nativeDirectVideoProfiles,
      }), cancelled)).finally(release);
    const onDemand = !target.growingRecording && !stream.isLive;
    const replaceable = canReplaceStream(stream, onDemand, target.protectedContent);
    const reauthorizeOnResume = replaceable && !!stream.renewable && Array.isArray(stream.recovery?.alternatives);
    const choice = await openDecoderChoice(onDemand && !cancelled() && !stream.accessSignal?.aborted ? hub : undefined,
      stream, { ...resume, mediaSourceId });
    const session: Run = { queue, movie: target, stream, generation: ++playerGeneration.current, reportedAt: 0,
      running: Promise.resolve(), started: !!localRecovery && !!previous?.started, stopped: false,
      network: { stream: protectedStream(stream, target.protectedContent), growingRecording: target.growingRecording,
        reauthorizeOnResume,
        position, localRecovery, refreshStream: hub.refreshStream, paused: resume.paused, ...choice, levels: resume.levels,
        ...videoContext(hub, target, stream),
        bindTransport: receiver ? receive => {
          session.transport = receive;
          for (const command of session.deferred?.splice(0) ?? []) void Promise.resolve(receive(command))
            .catch(() => { if (!session.stopped) showReceiver('command-failed'); });
          return () => {
            if (session.transport !== receive) return;
            session.transport = undefined;
            if (playerRef.current === session && !session.stopped && session.seen?.receiverTracks?.toggleStatistics)
              remote.current?.output();
          };
        } : undefined,
        beginSeek: () => recovery.beginSeek(),
        failed(reason, delays, levels) {
          if (session.stopped || playerRef.current !== session || !mounted.current) return;
          session.stopped = true;
          const state = session.seen ?? { time: position, duration: target.duration, paused: !!resume.paused, ended: false };
          // Reauthorizing a suspended decoder is a normal lifecycle change.
          // It must not consume this session's transport failure retry.
          const retry = reauthorizeOnResume && reason === 'reauthorize' ? { kind: 'source' as const }
            : replaceable ? recovery.next(stream, reason, true) : undefined;
          if (receiver) remote.current?.output();
          const continuing = () => mounted.current && playerRef.current === session && !session.cancelled && !stream.accessSignal?.aborted;
          session.replacement = run(async () => {
            await session.running.catch(() => undefined);
            const tracks = await session.readTracks?.().catch(() => undefined) ?? session.lastTracks;
            const restore: ResumeOptions = { ...resume, paused: state.paused, levels: levels ?? session.seen?.levels ?? resume.levels, delays: delays ?? choice.delays,
              rendition: session.seen?.rendition ?? choice.restoreRendition,
              mediaSourceId: stream.mediaSourceId, audioStreamIndex: tracks?.audio ?? choice.restoreAudio ?? stream.audioIndex,
              subtitleStreamIndex: tracks?.subtitle ?? choice.restoreSubtitle ?? stream.subtitleIndex };
            if (retry?.kind === 'local' && continuing()) {
              try {
                const next = await openSession(hub, queue, target, state.time, restore, recovery, continuing, session, retry.mode);
                return { next };
              } catch (error) { reason = error; }
            }
            await report(hub, session, 'stop', state, async () => tracks ?? {}).catch(() => undefined);
            if (retry?.kind === 'source' && continuing()) {
              try { return { next: await openSession(hub, queue, target, state.time, restore, recovery, continuing, session) }; }
              catch (error) { return { reason: error, restore }; }
            }
            return { reason, restore };
          }, result => {
            if (result.next && continuing()) { activate(result.next); return; }
            if (result.next) void hub.update(result.next.stream.id, 'stop', state.time, true).catch(() => {});
            if (playerRef.current !== session) return;
            playerRef.current = null;
            setPlayer(undefined);
            if (session.cancelled || stream.accessSignal?.aborted || !result.restore) return;
            const problem = playbackFailure(result.reason, !!stream.isLive);
            const transcode = replaceable ? retryTranscode(stream, problem) : undefined;
            const manual = (quality = resume.quality) => {
              setIssue(undefined);
              if (stream.isLive) void play(queue, target, 0, { levels: result.restore?.levels });
              else void play(queue, target, state.time, { ...result.restore, quality });
            };
            setIssue({ stage: 'playback', problem, retry: () => manual(), transcode: transcode ? () => manual(transcode) : undefined });
          });
        },
        switchStream: !replaceable ? undefined : async (change, delays, levels) => {
          if (session.stopped || !session.seen || playerRef.current !== session) return;
          const quality = stream.qualities.find(entry => entry.id === (change.qualityId ?? stream.selectedQualityId));
          if (change.qualityId !== undefined && (!quality || quality.id === stream.selectedQualityId)) return;
          const state = session.seen;
          session.stopped = true;
          if (receiver) remote.current?.output();
          const command = session.commandActive;
          const valid = () => mounted.current && !session.cancelled && !stream.accessSignal?.aborted && (!command || command());
          const selected = await session.readTracks?.().catch(() => undefined) ?? session.lastTracks;
          try { await report(hub, session, 'stop', state, selected ? async () => selected : undefined); }
          catch { return; }
          finally {
            if (playerRef.current === session) { playerRef.current = null; if (mounted.current) setPlayer(undefined); }
          }
          if (valid()) await play(queue, target, state.time, {
            mediaSourceId: stream.mediaSourceId,
            audioStreamIndex: change.audioIndex ?? selected?.audio ?? stream.audioIndex ?? choice.restoreAudio,
            subtitleStreamIndex: selected?.subtitle ?? choice.restoreSubtitle ?? stream.subtitleIndex,
            paused: state.paused, delays, levels: levels ?? state.levels,
            rendition: change.audioIndex === undefined ? undefined : state.rendition,
            quality: change.qualityId === undefined && quality?.original ? resume.quality : quality,
          }, valid);
        },
        observe(state, tracks) {
          if (session.stopped) return;
          const previous = session.seen;
          state = streamSample(state, previous, position);
          session.seen = state; session.readTracks = tracks;
          if (state.pictureClosed) return;
          const now = Date.now();
          recovery.observe(state.time, state.paused || !!state.buffering, performance.now(), state.levels?.rate);
          if (receiver && playerRef.current === session) remote.current?.output(state.levels, state.receiverTracks);
          if (!session.started || !state.ended && (playbackChanged(state, previous) || now - session.reportedAt >= (receiver ? 3000 : 10000))) {
            void report(hub, session, session.started ? 'progress' : 'start', state);
            session.started = true; session.reportedAt = now;
          }
          if (state.ended) stopPlayback(onDemand);
        } } };
    if (cancelled() || stream.accessSignal?.aborted) {
      // Local recovery reuses the failed decoder's session. Its caller owns
      // the single stop, even when revocation wins the subtitle lookup race.
      if (!localRecovery) await hub.update(stream.id, 'stop', position, true);
      throw Error('Playback cancelled');
    }
    return session;
  }

  function showAudio(value?: ReceivedAudio) {
    remoteAudio.current = value;
    if (mounted.current) setReceivedAudio(value);
  }
  async function stopAudio(clip: ReceivedAudio) {
    try { await clip.stop(); }
    finally { if (remoteAudio.current === clip) showAudio(); }
  }

  const receive = useRef<(command: SourceReceiverCommand, active: () => boolean) => Promise<void>>(async () => {});
  receive.current = async (command, active) => {
    if (!hub || !receiver || !active() || group) throw Error('Playback unavailable');
    const recovering = playerRef.current;
    if (command.type === 'play' || command.type === 'stop') setIssue(undefined);
    if (recovering?.replacement) {
      if (command.type === 'play' || command.type === 'stop') recovering.cancelled = true;
      await recovering.replacement;
      if (!active()) return;
    }
    if (operation.current) throw Error('Playback unavailable');
    const previous = playerRef.current;
    const music = remoteAudio.current;
    if (music && music.entry.slotId !== receiver.slotId) return;
    if (!isReceiverQueueCommand(command)) {
      if (music) {
        if (command.type === 'stop') await stopAudio(music);
        else await music.send(command, active);
        return;
      }
      if (!previous || previous.stopped || previous.movie.slotId !== receiver.slotId) return;
      if (command.type === 'stop') { stopPlayback(); await previous.running; }
      else if (previous.transport) {
        previous.commandActive = active;
        try { await previous.transport(command); }
        finally { previous.commandActive = undefined; }
        if ((command.type === 'audio-track' || command.type === 'subtitle-track') && active() &&
            playerRef.current === previous && !previous.stopped && previous.seen) {
          await report(hub, previous, 'progress', previous.seen);
        }
      }
      else if ((previous.deferred?.length ?? 0) < 16) (previous.deferred ??= []).push(command);
      return;
    }
    if (previous && (previous.stopped || previous.movie.slotId !== receiver.slotId || !previous.queue.receiver)) return;
    const change = changeReceiverQueue(command, previous?.queue.receiver ?? music?.queue, createLibraryDeviceId);
    if (!change) return;
    if (change.action === 'stop') {
      if (music) await stopAudio(music);
      if (previous) { stopPlayback(); await previous.running; }
      return;
    }
    const { queue } = change;
    if (music && change.action === 'update') {
      music.change(queue);
      refreshReceiverQueue(value => value + 1);
      return;
    }
    if (previous && change.action === 'update') {
      previous.queue.receiver = queue;
      refreshReceiverQueue(value => value + 1);
      if (previous.started && previous.seen) await report(hub, previous, 'progress', previous.seen);
      return;
    }
    const entry = queue.entries[queue.index]!;
    const position = command.type === 'play' ? command.position : 0;
    const media = await hub.receiverMedia(receiver.slotId, entry.itemId, entry.versionId);
    if (!active()) return;
    const duration = media.kind === 'audio' ? media.track.duration : media.movie.duration;
    if (duration > 0 && position > duration || (media.kind === 'audio' ? media.slotId !== receiver.slotId :
        media.movie.slotId !== receiver.slotId || media.movie.missing || entry.versionId && media.movie.versionId !== entry.versionId)) {
      throw Error('Unavailable edition');
    }
    const steps = media.kind === 'video' ? await videoPlan(hub, media.movie, position, false, false, active) : undefined;
    if (!active() || operation.current || previous !== playerRef.current || previous?.stopped || music !== remoteAudio.current) return;
    if (music) await stopAudio(music);
    if (previous) {
      previous.stopped = true;
      remote.current?.output();
      const state = previous.seen ?? { time: previous.network.position, duration: previous.movie.duration, paused: true, ended: false };
      try { await report(hub, previous, 'stop', state); }
      finally {
        playerRef.current = null;
        if (mounted.current) setPlayer(undefined);
      }
    }
    if (!active() || !mounted.current || !remote.current) return;
    if (media.kind === 'audio') {
      showAudio(new ReceivedAudio(media, position, queue, remote.current, () => {
        if (mounted.current && active()) showReceiver('command-failed');
      }));
      return;
    }
    const detail = media.movie;
    const tracks = { audio: entry.audio, subtitle: entry.subtitle };
    await play({ main: detail, index: 0, steps: steps!, tracks, receiver: queue }, detail, position, {
      ...videoTrackRequest(detail, localePrefs.values, tracks), levels: remote.current.savedSound(),
    }, active);
    if (active() && !playerRef.current) throw Error('Cannot start receiver');
  };
  useEffect(() => {
    if (!receiver || !hub) return;
    const subscription = openPlaybackReceiver(hub, receiver.slotId, showReceiver,
      (command, active) => receive.current(command, active), undefined, showReceiverMessage, true,
      { idle: () => !playerRef.current && !remoteAudio.current, show: showReceiverPreview });
    remote.current = subscription;
    const changes = AppState.addEventListener('change', state => {
      subscription.enable(state === 'active');
      if (state !== 'active' && playerRef.current) subscription.output();
    });
    subscription.enable(!AppState.currentState || AppState.currentState === 'active');
    return () => {
      changes.remove();
      remote.current = undefined;
      if (remoteAudio.current) void stopAudio(remoteAudio.current).catch(() => undefined);
      void subscription.close();
    };
  }, [hub, receiver]);

  useEffect(() => {
    if (receiver && !remoteAudio.current) remote.current?.output(player?.seen?.levels, player?.seen?.receiverTracks);
  }, [player, receiver]);

  function leaveReceiver() {
    remote.current?.enable(false);
    const audio = remoteAudio.current;
    if (audio) {
      showAudio();
      void audio.stop().catch(() => undefined);
    }
    setIssue(undefined);
    listen(undefined);
    setError('');
    if (changed.current) { changed.current = false; home.refresh(); }
  }

  function switchSource(target: MergedSourceRef) {
    if (!hub || operation.current) return;
    if (movie && movie.type === 'episode' && series?.alternatives) {
      const sources = currentVideoSources(series.alternatives, originSlots);
      void runCatalog(signal => resolveEpisodeSource(hub, movie, target, series.detail.episodeOrder, sources, series.alternatives, signal), result => {
        setSeries({ ...series, detail: result.detail, seasonId: result.seasonId, episodes: result.episodes });
        setMovie(result.movie); selectEpisode(result.movie?.id);
      });
    } else if (movie) void runCatalog(signal => hub.details(target.itemId, undefined, target.slotId, false,
      videoSelection(alternatives, target.slotId, target.itemId), signal), setMovie);
    else if (series) open({ key: series.alternatives?.key ?? target.itemId, id: target.itemId,
      slotId: target.slotId, kind: 'series', title: series.detail.title, merged: series.alternatives }, { explicitSource: true });
  }

  function related(item: SourceMediaCard, visit?: TVWork) {
    if (!hub || operation.current) return;
    if (discovery) {
      const next = discoveryWork(discovery, item);
      if (next) open(mergedCard(next), { related: item, visit });
      return;
    }
    const slot = originSlots.find(row => row.slotId === (movie?.slotId ?? series?.detail.slotId ?? work?.origin?.slotId));
    if (!slot) return;
    if (item.kind === 'track') { setTargetCard({ slot, card: item }); setMusicOpen(true); return; }
    open(card(item, item.kind === 'series' ? 'series' : 'movie', slot.slotId), { related: item, visit });
  }

  function closeDetail() {
    if (operation.current) return;
    if (work && !work.origin) { selectWork(undefined); return; }
    setIssue(undefined); setError('');
    if (movie && series && hub) {
      setMovie(undefined);
      if (changed.current) void run(() => hub.seasonEpisodes(series.detail.id, series.seasonId, series.detail.slotId),
        episodes => setSeries({ ...series, episodes }));
      return;
    }
    const previous = trail.at(-1);
    setDiscovery(previous?.discovery); selectWork(previous?.work);
    setMovie(previous?.movie); setSeries(previous?.series); setAlternatives(previous?.alternatives);
    selectEpisode(previous?.selected); setTrail(stack => stack.slice(0, -1));
    if (!previous && changed.current) { changed.current = false; home.refresh(); }
  }

  const backAction = () => {
    if (catalogOperation.current) catalogOperation.current.abort();
    else if (removal) setRemoval(undefined);
    else if (prompt) prompt.close();
    else if (sync.visible) sync.hide();
    else if (playerRef.current) stopPlayback();
    else if (downloadPage) closeDownloads();
    else if (receiver && issue) setIssue(undefined);
    else if (receiver && receiverPreview) receiverPreview.dismiss();
    else if (receiver) leaveReceiver();
    else if (adminSlot) setAdminSlotId(undefined);
    else if (assistance.active) {
      if (assistance.back && !assistance.form?.busy) assistance.submit(assistance.back.values);
      else assistance.cancel();
    }
    else if (reading) readGuide(guideBack(reading));
    else if (login) {
      deviceSignIn.cancel();
      if (!deviceSignIn.challenge) { setLogin(undefined); setRenewing(undefined); setValues({}); device.current = null; }
    }
    else if (editingAlias) { setEditingAlias(undefined); setAlias(''); }
    else if (sources) { if (overview?.landing === 'administration') close(); else setSources(false); }
    else if (issue) setIssue(undefined);
    else if (movie || series || discovery || work) closeDetail();
    else if (folders.slot) folders.back();
    else if (legacy && overview?.landing === 'home') setLegacy(false);
    else if (location.path.length) navigate({ path: location.path.slice(0, -1) });
    else return false;
    return true;
  };
  const backRef = useRef(backAction);
  backRef.current = backAction;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (backStack.consume('remote')) return true;
      return backRef.current();
    });
    return () => subscription.remove();
  }, []);
  // tvOS cannot redispatch an intercepted Menu press to the system. Leave the root gesture to UIKit.
  const handlesBack = !!(catalogOperation.current || removal || prompt || sync.visible || player || receiver || adminSlot || login || sources || discovery || issue || movie || series || work ||
    legacy && overview?.landing === 'home' || location.path.length || expanded || folders.slot || photosOpen || liveOpen || booksOpen || downloadPage);
  useEffect(() => {
    if (Platform.OS !== 'ios' || !handlesBack) return;
    TVEventControl.enableTVMenuKey();
    return () => TVEventControl.disableTVMenuKey();
  }, [handlesBack]);

  const changeShelf = (next: Shelf) => {
    if (legacy && next === shelf && query === '') return;
    setLegacy(true);
    focus.current = null; setCatalog(undefined); setSearch(''); setQuery(''); setShelf(next);
  };
  const startAssistance = () => {
    if (!hub || !login || !loginUrl) { setError(t('library:addressError')); return; }
    setError('');
    setValues(previous => withoutSecrets(login.uiSchema, previous));
    assistance.begin(hub, { pluginId: login.id, deviceId: device.current ??= createLibraryDeviceId(),
      address: loginUrl, id: createLibraryDeviceId() });
  };
  const signIn = (withCode = false, submitted = values) => {
    if (!hub || !login) return;
    const probe = checkSetup(loginUrl);
    if (needsSetup) { startAssistance(); return; }
    let inputs: SourcePluginFieldValues;
    try { inputs = pluginInputValues(login.uiSchema, submitted, !withCode); }
    catch (error) { setError(error instanceof Error ? error.message : localText('library:formError')); return; }
    device.current ??= createLibraryDeviceId();
    const request = { pluginId: login.id, deviceId: device.current, values: inputs, reauthenticateSlotId: renewing?.slotId,
      serverName: renewing ? undefined : alias.trim() || undefined };
    void run(async () => {
      if (probe && (await probe || setupProbe.current?.request !== probe)) return;
      const connected = login.directDiscovery ? await hub.openDiscoveryCatalog(login.id, { values: inputs, slotId: renewing?.slotId, reset: resetDiscovery })
        : withCode ? await deviceSignIn.connect(hub, request) : await hub.connectSlot(request);
      if (!connected) return;
      if (connected.playable && (!renewing || renewing.selectAfterSignIn)) await hub.selectSlot(connected.slotId);
      if (renewing?.selectAfterSignIn) await hub.writePreference('view_scope', 'single');
      return { connected, saved: await refreshSlots(hub) };
    }, result => {
      if (!result) return;
      const { connected, saved } = result;
      applySlots(saved); setRenewing(undefined); setRevision(value => value + 1); setLogin(undefined); setValues({}); setSources(false); device.current = null;
      if (connected.isApiKeyAdmin) { setAdminSlotId(connected.slotId); setSources(true); }
    });
  };
  const startLogin = (plugin: RegisteredSourcePluginInfo, target?: ProfileRenewal) => {
    assistance.cancel();
    readGuide(undefined);
    setResetDiscovery(false);
    setAlias(''); setEditingAlias(undefined);
    setRenewing(target); setError('');
    setValues({ ...restoreSchemaValues(plugin.uiSchema, target && plugin.discoverySettings?.[target.slotId]), ...target?.address && { address: target.address },
      ...target?.username && { username: target.username }, ...target?.isApiKeyAdmin && { loginMethod: 'api-key' } });
    device.current = target?.deviceId ?? createLibraryDeviceId(); setLogin(plugin);
  };
  function renameServer(slot: ConnectionSlot, value: string) {
    if (!hub || busy || !sourceAlias(slot).changed(value)) return;
    void run(async () => { await hub.setServerAlias(slot.slotId, value); return refreshSlots(hub); }, result => {
      applySlots(result); setEditingAlias(undefined); setAlias('');
    });
  }
  function reauthenticate(slot: ProfileRenewal) {
    const plugin = plugins.find(item => item.id === slot.pluginId);
    if (plugin) startLogin(plugin, slot);
  }
  function openCard(entry: CatalogCard, action: 'open' | 'series' | 'play') {
    const { card: item, slot } = entry;
    if (!hub) return;
    focus.current = cardKey(entry);
    if (entry.videoSequence) { playPlaylistVideo(entry.videoSequence); return; }
    if (entry.merged) {
      open({ ...card(item, entry.merged.domain, slot.slotId), key: cardKey(entry), merged: entry.merged }, { autoplay: action === 'play' });
      return;
    }
    const visit = catalogWork(item);
    if (visit) {
      setError('');
      selectWork({ ...visit, origin: { slotId: slot.slotId, id: item.id } });
      return;
    }
    if (item.kind === 'playlist' || item.kind === 'collection') {
      lists.push({ slot: slot.slotId, id: item.id, title: item.title });
      return;
    }
    if (action === 'series' || item.kind === 'series' || item.kind === 'season') {
      open({ ...card(item, 'series', slot.slotId), id: item.seriesId ?? item.id, merged: entry.merged });
    } else if (item.kind === 'book') {
      setTargetCard(entry); setBooksOpen(true);
    } else if (item.kind === 'photo') {
      setTargetCard(entry); setPhotosOpen(true);
    } else if (['album', 'artist', 'track', 'audiobook'].includes(item.kind)) {
      setTargetCard(entry); setMusicOpen(true);
    } else if (opensGuide(item)) {
      if (groupPlaying) { sync.resume(); return; }
      setTargetCard(entry); setLiveOpen(true);
    } else void runCatalog(signal => hub.details(item.id, item.versionId, slot.slotId, false,
      videoSelection(entry.merged, slot.slotId, item.id), signal), detail => {
      setMovie(detail); setAlternatives(entry.merged);
      if (action === 'play' && !group) queueMicrotask(() => { if (mounted.current) begin(detail, resumeAt(detail, displayFor(detail))); });
    });
  }

  function withMusic(page: ReactNode) {
    const hidden = expanded || sync.visible;
    return <View className="flex-1 bg-canvas">
      <ForegroundPlayback.Provider value={musicPriority.claim}>
        <View className="flex-1" style={hidden ? { display: 'none' } : undefined}
          importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'} accessibilityElementsHidden={hidden}>
          {groupLabel && !player && <View className="flex-row justify-end" style={{ paddingHorizontal: insets.paddingHorizontal, paddingTop: insets.paddingVertical }}>
            <Action label={groupLabel} icon="people" tabularNums disabled={syncState?.pending} press={sync.resume} />
          </View>}
          {page}
        </View>
        {hub && syncApi && groupSlot && sync.room && <SyncPlay key={groupSlot.slotId} slot={groupSlot} hub={hub} insets={insets}
          seed={movie?.slotId === groupSlot.slotId && !movie.missing ? movie : undefined} close={sync.hide}
          visible={sync.visible} api={syncApi} room={sync.room} occupied={!!player || liveOpen || !!downloadPage} />}
      </ForegroundPlayback.Provider>
      {hub && musicSlots.length > 0 && <MusicLibrary key={JSON.stringify(overview?.locked)} lists={lists} target={musicOpen ? targetCard : undefined} consumed={() => setTargetCard(undefined)} hub={hub} slots={musicSlots} insets={insets} currentSlot={sourceSlot?.slotId}
        expanded={musicOpen && !adminSlot} expand={setMusicOpen} occupied={occupied} compactTitle={compactTitle}
        editMetadata={editMetadata} editing={musicOpen && !!adminEntry} />}
      {hub && lists.route && lists.account && !sources && !downloadPage &&
        (lists.route.itemIds || !expanded && !movie && !series && !booksOpen && !photosOpen && !liveOpen && !sync.visible && !adminSlot) &&
        <TVPlaylists key={JSON.stringify([lists.route.slot, lists.route.id, lists.route.collection, lists.route.itemIds, lists.account.model.revision])}
          account={lists.account} client={hub} devices={hub} navigation={lists} route={lists.route}
          busy={busy} videoPlayback={!group && !receiver} problem={error} open={entry => openCard(entry, 'open')} />}
      {receiver && receiverMessage && <TVReceiverMessage message={receiverMessage} server={receiver.serverName} />}
    </View>;
  }
  const review = removal && sourceRemovalReview(removal, slots, locales.formatLocale);
  if (review) return withMusic(<View className="flex-1 bg-canvas gap-5 justify-center" style={insets}>
    <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{review.title}</Text>
    {review.pluginName && <Text className="text-ink text-2xl">{review.pluginName}</Text>}
    <Text className="text-secondary text-xl">{review.hint}</Text>
    <ScrollView style={{ maxHeight: 220 }}>
      {review.accounts.map(({ value, label }) => <Text key={value} className="text-ink text-xl">{label}</Text>)}
    </ScrollView>
    <View className="flex-row gap-3">
      <Action preferred label={t('common:cancel')} press={() => setRemoval(undefined)} />
      <Action disabled={busy} label={review.action} press={confirmRemoval} />
    </View>
  </View>);
  if (prompt) return withMusic(<View className="flex-1 bg-canvas gap-5 justify-center" style={insets}>
    <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t(prompt.title)}</Text>
    <Text className="text-ink text-2xl">{[prompt.slot.serverName, prompt.slot.username].filter(Boolean).join(' · ')}</Text>
    <Text className="text-secondary text-xl">{t(prompt.hint)}</Text>
    {prompt.action !== 'disable' && <TextInput autoFocus secureTextEntry autoCorrect={false} autoComplete="off" autoCapitalize="none"
      accessibilityLabel={t('library:profilePin')} placeholder={t('library:profilePin')}
      className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
      value={prompt.pin} editable={!prompt.busy} onChangeText={prompt.edit} onSubmitEditing={() => void prompt.submit()} />}
    {prompt.error && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t(prompt.error)}</Text>}
    <View className="flex-row flex-wrap gap-3">
      <Action primary label={t(prompt.title)} disabled={!prompt.ready} press={() => void prompt.submit()} />
      <Action label={t('common:cancel')} preferred={prompt.action === 'disable'} disabled={prompt.busy} press={prompt.close} />
      {prompt.action === 'unlock' && <Action label={t('library:profilePassword')} disabled={prompt.busy}
        press={() => { prompt.close(); reauthenticate({ ...prompt.slot, selectAfterSignIn: prompt.select }); }} />}
    </View>
  </View>);
  const editor = adminSlot && hub && <LibraryAdmin key={adminKey} slot={adminSlot} entry={adminEntry} hub={hub} insets={insets}
    guide={plugins.find(plugin => plugin.enabled && plugin.id === adminSlot.pluginId)?.connectionGuide}
    revision={events.adminRevisions.get(adminSlot.slotId)}
    close={removed => {
      setAdminSlotId(undefined);
      if (!adminEntry) return;
      if (removed !== undefined) {
        setTargetCard(undefined); setPhotosOpen(false); setBooksOpen(false); setMusicOpen(false);
        setDiscovery(undefined); selectWork(undefined); setMovie(undefined); setSeries(undefined);
        setAlternatives(undefined); selectEpisode(undefined); setTrail([]);
        setIssue(undefined); setError(''); setNotice(removed);
        changed.current = false;
        home.refresh();
        return;
      }
      const id = adminSlot.slotId;
      if (movie?.slotId === id) {
        changed.current = true;
        void run(() => refreshEditedVideo(movie, hub.details), detail => setMovie(current => current === movie ? detail : current));
      } else if (series?.detail.slotId === id) {
        changed.current = true;
        void run(() => readTVSeries(hub, series.detail.id, id, series.alternatives, series.seasonId),
          value => setSeries(current => current === series ? value : current));
      } else home.refresh();
    }} />;
  if (editor && !(adminEntry && (photosOpen && photoSlots.length || booksOpen && readerSlots.length))) return withMusic(editor);
  if (hub && downloadPage && downloadSlots.length && !player && !receiver && !groupPlaying)
    return withMusic(<TVDownloads store={hub.downloads} slots={downloadSlots} insets={insets} page={downloadPage}
      close={closeDownloads} />);
  if (player) return withMusic(<VideoPlayer key={player.generation} item={{ uri: player.stream.url, name: player.movie.title }}
    receiverDialog={!!receiverMessage && !receiverMessage.timed}
    previousInPlaylist={player.queue.receiver?.index ||
      previousPlaylistVideo(player.queue.playlist) && player.queue.steps[player.queue.index]?.role === 'main'
      ? () => { if (playerRef.current === player) stopPlayback(false, 'previous'); } : undefined}
    nextInPlaylist={receiverHasNext(player.queue.receiver) ||
      nextPlaylistVideo(player.queue.playlist) && player.queue.steps[player.queue.index]?.role === 'main'
      ? () => { if (playerRef.current === player) stopPlayback(false, 'next'); } : undefined}
    movie={player.movie} seriesLogo={series && player.movie.seriesId === series.detail.id && player.movie.slotId === series.detail.slotId
      ? series.detail.logoUrl : undefined}
    insets={insets} close={() => stopPlayback()} network={player.network} />);
  if (receiver && receivedAudio && hub) return withMusic(<TVReceivedMusic key={receivedAudio.entry.key} hub={hub}
    clip={receivedAudio} insets={insets} leave={leaveReceiver}
    current={() => remoteAudio.current === receivedAudio}
    clear={() => { if (remoteAudio.current === receivedAudio) showAudio(); }}
    status={receiverState === 'listening' ? undefined : receiverState === 'connecting' ? localText('library:connecting')
      : receiverState === 'command-failed' ? localText('library:playbackFailed') : localText('library:registrationFailed')}
    retry={receiverState === 'registration-failed' ? () => remote.current?.enable(true) : undefined} />);
  if (receiver) return withMusic(<View style={insets} className="flex-1 bg-canvas justify-center items-center gap-6">
    <Text className="text-ink text-3xl font-semibold">{localText('library:receive')}</Text>
    <Text className="text-secondary text-xl">{[receiver.serverName, receiver.username].filter(Boolean).join(' · ')}</Text>
    {receiverPreview ? <TVReceiverPreview preview={receiverPreview} /> :
    <Text className="text-ink text-xl" accessibilityLiveRegion="polite">{receiverState === 'listening'
      ? localText('library:castInstructions')
      : receiverState === 'connecting' ? localText('library:connecting') : receiverState === 'disconnected' ? localText('admin:loading')
      : receiverState === 'registration-failed' ? localText('library:registrationFailed') : localText('library:playbackFailed')}</Text>}
    {!!error && <Text className="text-secondary text-lg">{error}</Text>}
    {receiverState === 'registration-failed' && <Action label={localText('common:retry')} press={() => remote.current?.enable(true)} />}
    <Action preferred={!receiverPreview} label={localText('library:stopReceiver')} press={leaveReceiver} />
    {issue && <VideoFailure issue={issue} close={() => setIssue(undefined)} />}
  </View>);
  if (liveOpen && hub && liveSlots.length) return withMusic(<LiveTv hub={hub} slots={liveSlots} insets={insets}
    recordingRevisions={events.recordingRevisions} foreground={events.foreground}
    guideSettings={id => home.accounts.find(row => row.slot.slotId === id)?.model.settings}
    target={targetCard?.card} currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setLiveOpen(false); setTargetCard(undefined); }} />);
  if (folders.slot && !movie && !series && !discovery && !sources && !login) {
    return withMusic(<FileLibrary files={folders} insets={insets} />);
  }
  if (photosOpen && hub && photoSlots.length) return withMusic(<PhotoLibrary hub={hub} slots={photoSlots} insets={insets}
    editMetadata={editMetadata} editor={editor}
    currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setPhotosOpen(false); setTargetCard(undefined); }} />);
  if (booksOpen && hub && readerSlots.length) return withMusic(<BookLibrary hub={hub} slots={readerSlots} insets={insets}
    editMetadata={editMetadata} editor={editor}
    initialBook={targetCard?.card.id} currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setBooksOpen(false); setTargetCard(undefined); }} />);

  if (hub && !sources && !login && (movie || series || discovery)) {
    const choices = discovery ?? alternatives ?? series?.alternatives;
    const sourceFailure = choices?.unavailableSources?.length ? {
      names: choices.unavailableSources.map(source => source.label).join(', '),
      retry() {
        if (discovery) {
          open({ key: discovery.key, id: discovery.targetItemId, title: discovery.title, kind: discovery.domain,
            slotId: discovery.targetSlotId, merged: discovery });
        } else {
          void runCatalog(signal => hub.resolveMergedEntry(choices, signal), updated => {
            if (alternatives) setAlternatives(updated);
            else if (series) setSeries({ ...series, alternatives: updated });
          });
        }
      },
    } : undefined;
    const navigation = { hub, busy, error, insets, work, selectWork, prefs: home.videoPrefs, sourceName: home.sourceName, switchSource, related, close: closeDetail,
      sourceFailure, formatLocale: locales.formatLocale, hourCycle: locales.hourCycle };
    if (discovery) return withMusic(<TVDiscoveryDetail key={discovery.key} entry={discovery} {...navigation} />);
    const item = movie ?? series!.detail;
    const slot = slots.find(row => row.slotId === item.slotId);
    const seasonAction = !movie && series && slot && isPersonalMediaSlot(slot)
      ? seasonPlayedAction(series.detail, series.seasonId) : undefined;
    const markSeriesPart = (id: string, played: boolean) => {
      if (!series || !slot || !isPersonalMediaSlot(slot)) return;
      void run(async () => {
        await hub.setPlayed(slot.slotId, id, played);
        return readTVSeries(hub, series.detail.id, slot.slotId, choices, series.seasonId);
      }, value => { changed.current = true; setSeries(current => current === series ? value : current); });
    };
    const shared = { ...navigation, context: displayFor(item), name: [slot?.serverName, slot?.username].filter(Boolean).join(' · '),
      alternatives: choices && currentVideoSources(choices, originSlots) };
    const next = series && movie ? series.episodes.findIndex(row => row.id === movie.id) : -1;
    const add = item.slotId && lists.available(item.slotId) ? () => lists.add(item.slotId!, [item.id], mediaHeading(item).text) : undefined;
    const collect = item.slotId && lists.canCollect(item.slotId) ? () => lists.collect(item.slotId!, [item.id], mediaHeading(item).text) : undefined;
    const edit = item.slotId ? editMetadata(item.slotId, item.metadataPage, mediaHeading(item).text, item.metadataPageLabel) : undefined;
    return withMusic(<>
      {movie ? <TVVideoDetail {...shared} key={JSON.stringify([movie.slotId, movie.id, movie.versionId])} movie={movie} trackPreferences={localePrefs.values}
        playbackAllowed={canPlayVideo(originSlots, movie.slotId)}
        downloads={!groupPlaying && downloadSlots.some(slot => slot.slotId === movie.slotId) ? showDownloads : undefined}
        canCast={!group && !!slot?.enabled && slot.capabilities.includes('devicePlayback') && !overview?.unavailable.includes(slot.slotId)}
        add={add} collect={collect} edit={edit}
        historyTarget={watchHistoryTarget(movie, originSlots, destinations)} play={(at, tracks) => begin(movie, at, tracks)}
        favorite={() => void run(() => hub.setFavorite(movie, !movie.favorite), detail => { changed.current = true; setMovie(detail); })}
        played={() => void run(async () => {
          await hub.setPlayed(movie.slotId!, movie.id, !movie.played);
          return hub.details(movie.id, movie.versionId, movie.slotId);
        }, detail => { changed.current = true; setMovie(detail); })}
        next={next >= 0 && series?.episodes.slice(next + 1).some(row => !row.missing) ? () => advance(movie, false) : undefined}
        groupMember={!!group} groupBusy={syncState?.pending || !!syncState?.awaiting}
        watchTogether={!movie.missing && groupSlots.some(row => row.slotId === movie.slotId)
          ? () => group ? sync.enqueue(movie) : sync.open(movie.slotId!) : undefined}
        changeVersion={id => void runCatalog(signal => hub.details(movie.id, id, movie.slotId, false,
          movie.type === 'movie' ? videoSelection(alternatives, movie.slotId, movie.id) : undefined, signal), setMovie)}
        showSpoiler={() => void runCatalog(signal => hub.details(movie.id, movie.versionId, movie.slotId, true, undefined, signal), setMovie)} />
        : series && <TVVideoDetail {...shared} key={JSON.stringify([series.detail.slotId, series.detail.id, series.seasonId])}
          seasonAction={seasonAction && { label: seasonAction.title, press: () => markSeriesPart(seasonAction.id, !seasonAction.played) }}
          actions={slot && isPersonalMediaSlot(slot) ? {
            add, collect, edit,
            favorite: () => void run(async () => {
              await hub.setCardFavorite(slot.slotId, { id: item.id, kind: 'series' }, !item.favorite);
              return { ...series.detail, favorite: !item.favorite };
            }, detail => { changed.current = true; setSeries({ ...series, detail }); }),
            played: () => markSeriesPart(item.id, !item.played),
          } : undefined}
          show={series} selected={lastEpisode} season={id => {
            if (id !== series.seasonId) void runCatalog(signal => hub.seasonEpisodes(series.detail.id, id, series.detail.slotId, signal), episodes => {
              setSeries({ ...series, episodes, seasonId: id }); selectEpisode(undefined);
            });
          }} episode={id => void runCatalog(signal => hub.details(id, undefined, series.detail.slotId, false, undefined, signal), detail => {
            selectEpisode(id); setMovie(detail);
          })} />}
      {issue && <VideoFailure issue={issue} close={() => setIssue(undefined)} />}
    </>);
  }
  const heading = reading && guide ? topic?.title ?? guide.title
    : assistance.active ? assistancePage?.title ?? t('library:connectionFlow')
    : login?.name ?? (sources ? t('library:sources') : discovery?.title ?? movie?.title ?? series?.detail.title ?? t('library:library'));
  const visibleError = error && <Text accessibilityRole="alert" className="text-lg text-red-200">{error}</Text>;
  const challenge = deviceSignIn.challenge;
  if (!sources && !login && !movie && !series && !discovery && !legacy) {
    if (!hub || !slots.length) return <View style={insets} className="flex-1 bg-canvas justify-center gap-6">
      <View className="flex-row items-center gap-4">
        <TVFolioAppIcon size={52} />
        <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t('home:welcome')}</Text>
      </View>
      {visibleError}
      {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>}
      <View className="flex-row gap-5">
        {hub && <View className="flex-1 rounded-2xl p-6 bg-stage gap-4 border border-[#262628]">
          <Text className="text-ink text-2xl font-semibold">{t('library:connect')}</Text>
          <Text className="text-secondary text-lg">{t('home:loginHint')}</Text>
          <Action label={t('library:library')} icon="library" primary preferred press={() => { setSettingsTab('sources'); setSources(true); }} />
          {plugins.filter(plugin => plugin.directDiscovery && (plugin.enabled || plugin.onDemand)).map(plugin =>
            <Action key={plugin.id} label={t('library:discover') + ' · ' + plugin.name} disabled={busy} press={() => openDiscovery(plugin)} />)}
        </View>}
        <View className="flex-1 rounded-2xl p-6 bg-stage gap-4 border border-[#262628]">
          <Text className="text-ink text-2xl font-semibold">{t(Platform.OS === 'ios' ? 'home:temporary' : 'home:cache')}</Text>
          <Text className="text-secondary text-lg">{t('home:cacheHint')}</Text>
          <Action label={t('home:files')} icon="folder" press={close} />
        </View>
      </View>
      {Platform.OS === 'ios' && <Text className="text-secondary text-lg">{t('home:deviceStorage')}</Text>}
      <View className="flex-row flex-wrap gap-3 items-start">
        {hub && <Action label={t('home:languageAndRegion')} icon="globe" press={() => { setSettingsTab('language'); setSources(true); }} />}
        {hub && <Action label={t('home:display')} icon="sliders" press={() => { setSettingsTab('display'); setSources(true); }} />}
        <Action label={t('player:thirdPartyNotices')} press={notices} />
      </View>
    </View>;
    return withMusic(<><TVHome localePrefs={localePrefs} preferredRef={homeCard} lists={lists} editMetadata={editMetadata} hub={hub} plugins={plugins} home={home} insets={insets} merged={!!overview?.merged} busy={busy} message={work ? '' : error || notice}
      location={location} navigate={navigate} open={openCard} files={close} sources={() => { setSettingsTab('sources'); setSources(true); }}
      retry={() => void run(async () => { await hub.restorePersistedState(); return refreshSlots(hub); }, result => {
        applySlots(result); setRevision(value => value + 1);
      })} reconnect={slot => profile.isLocked(slot.slotId) ? profile.open(slot) : reauthenticate(slot)}
      live={!groupPlaying && liveSlots.length ? () => setLiveOpen(true) : undefined}
      downloads={!groupPlaying && downloadSlots.length ? () => showDownloads({}) : undefined}
      music={musicSlots.length ? () => setMusicOpen(true) : undefined}
      photos={photoSlots.length ? () => setPhotosOpen(true) : undefined}
      folders={openFolders} catalog={!!overview?.merged
        ? originSlots.some(slot => !isDirectoryOnly(slot)) : !!sourceSlot && !isDirectoryOnly(sourceSlot)}
      personal={!!sourceSlot && !isDirectoryOnly(sourceSlot)}
      books={readerSlots.length ? () => setBooksOpen(true) : undefined}
      shelf={changeShelf} groups={groupSlots} group={sync.open} />
      {work?.origin && <WorkPanel hub={hub} slotId={work.origin.slotId} item={work.origin} visit={work}
        open={related} close={closeDetail} busy={busy} error={error} />}
    </>);
  }
  return withMusic(<View className="flex-1 gap-4 bg-canvas" style={insets}>
    <LibraryHeading title={heading} lang={discovery?.titleLanguage} preferred={!!discovery || !!login && !challenge && !reading}
      nextFocusDown={login && !challenge && !reading ? formEntry : undefined} back={() => { if (!backAction()) close(); }}>
      {hub && !sources && !movie && !series && !discovery && <Action label={t('library:sources')} press={() => setSources(true)} />}
    </LibraryHeading>
    {visibleError}
    {busy && !paging && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {reading && guide ? <ConnectionGuide guide={guide} reading={reading} readGuide={readGuide}
      hub={hub} pluginId={login?.id} locale={locales.uiLocale} />
      : assistance.form ? <FormScroll key={assistancePage?.revision ?? 'pending'}>
      {assistance.form.busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
      {assistance.identity && <Text className="text-secondary text-xl">
        {[assistance.identity.label, assistance.identity.text].filter(Boolean).join(' · ')}
      </Text>}
      {assistance.blocks ? assistance.blocks.map((block, index) =>
        <Text key={index} className={block.kind === 'warning' ? 'text-ink text-xl' : 'text-secondary text-xl'}
          accessibilityLiveRegion={block.kind === 'warning' ? 'assertive' : undefined}>
          {block.label ? block.label + '\n' + block.text : block.text}
        </Text>) : !!assistancePage?.description && <Text className="text-secondary text-xl">{assistancePage.description}</Text>}
      {assistancePage?.externalUrl && <ConnectionPortal url={assistancePage.externalUrl} image={assistance.form.externalImage} />}
      {assistance.choices ? assistance.choices.map((choice, index) =>
        <Action key={index} preferred={index === 0} label={choice.label} disabled={!!assistance.form?.busy}
          icon={choice.hint?.icon} description={choice.hint?.description} primary={choice.hint?.primary}
          press={() => assistance.submit(choice.values)} />) : assistancePage && assistance.inputs && <PluginFields scope={'connection-' + assistancePage.revision}
        schema={assistance.inputs} locale={locales.uiLocale} busy={assistance.form.busy}
        values={assistance.form.values} change={assistance.change} validation={{ issue: assistance.form.issue }}
        inputRef={(id, input) => { if (input) credentials.current.set(id, input); else credentials.current.delete(id); }}
        nativeCredentials lastInput={inputFields.at(-1)?.id} submit={(id, text) => {
          const next = inputFields[inputFields.findIndex(field => field.id === id) + 1];
          const current = inputFields.find(field => field.id === id);
          const useText = current?.kind === 'text' || current?.kind === 'secret';
          if (useText) assistance.change(id, text);
          if (next) credentials.current.get(next.id)?.focus();
          else assistance.submit(useText ? { ...assistance.form?.values, [id]: text } : assistance.form?.values);
        }} />}
      {assistancePage?.details && <Text selectable className="text-secondary text-lg">
        {assistancePage.details.label + '\n' + assistancePage.details.text}
      </Text>}
      {!!assistance.form.issue && <Text accessibilityLiveRegion="assertive" className="text-ink text-lg">{assistance.form.issue.message}</Text>}
      {!!assistance.form.error && <Text accessibilityLiveRegion="assertive" className="text-ink text-lg">{t(assistance.form.error)}</Text>}
      <View className="flex-row flex-wrap gap-2">
        {!assistance.choices && assistancePage?.submitLabel && <Action primary label={assistancePage.submitLabel}
          disabled={assistance.form.busy} press={() => assistance.submit()} />}
        {assistance.back && <Action label={assistance.back.label} disabled={assistance.form.busy}
          press={() => assistance.submit(assistance.back?.values)} />}
        <Action label={t(assistancePage?.pollIntervalMs ? 'common:close' : assistance.form.busy || assistancePage?.submitLabel ? 'common:cancel' : 'common:done')}
          preferred={!assistancePage?.submitLabel} press={assistance.cancel} />
      </View>
    </FormScroll> : challenge ? <View className="items-start gap-3">
      {!!deviceSignIn.image && challenge.qrUrl && <View className="flex-row gap-5 items-center">
        <Image accessibilityLabel={t('library:deviceSignInQrAlt')} source={{ uri: 'data:image/png;base64,' + toBase64(deviceSignIn.image) }}
          style={{ width: 256, height: 256 }} />
        <Text className="text-ink text-xl flex-1">{t('library:deviceSignInQrScan', { host: new URL(challenge.qrUrl).hostname })}</Text>
      </View>}
      {!!challenge.code && <Text accessibilityLiveRegion="polite" className="text-ink" style={{ fontSize: 48, fontWeight: '600',
        letterSpacing: 7.68, fontVariant: ['tabular-nums'], writingDirection: 'ltr' }}>{challenge.code}</Text>}
      {(!challenge.qrUrl || challenge.verificationUrl) && <Text className="text-ink text-xl">{challenge.verificationUrl
        ? t('library:deviceSignInOnline', { address: challenge.verificationUrl }) : t('library:deviceSignInLocal')}</Text>}
      <Text className="text-secondary text-lg">{t('library:deviceSignInPending')}</Text>
      <Action label={t('common:cancel')} preferred press={deviceSignIn.cancel} />
    </View> : hub && login ? <FormScroll>
      {!!guide && !renewing && !needsSetup && <Action label={guide.title} disabled={busy} press={() => readGuide({ step: 0 })} />}
      {!resetDiscovery && renewing && login.discoverySlotsWithKey?.includes(renewing.slotId) &&
        <Text className="text-secondary text-lg">{t('library:discoveryKeySaved')}</Text>}
      {login.uiSchema && <PluginFields key={login.id} scope={JSON.stringify([login.id, device.current])}
        schema={needsSetup ? { ...login.uiSchema, sections: login.uiSchema.sections.map(section => ({ ...section,
          fields: section.fields.filter(field => field === urlField) })).filter(section => section.fields.length) } : login.uiSchema}
        locale={locales.uiLocale} endEditing={(id, text) => { if (id === urlField?.id) checkSetup(text.trim()); }}
        values={values} busy={busy} change={(id, value) => setValues(prev => ({ ...prev, [id]: value }))}
        inputRef={(id, input) => { if (input) credentials.current.set(id, input); else credentials.current.delete(id); }}
        nativeCredentials={!login.directDiscovery} lastInput={inputFields.at(-1)?.id} submit={(id, text) => {
          const next = inputFields[inputFields.findIndex(field => field.id === id) + 1];
          const current = inputFields.find(field => field.id === id);
          const useText = current?.kind === 'text' || current?.kind === 'secret';
          if (useText) setValues(prev => ({ ...prev, [id]: text }));
          if (needsSetup && text.trim() === loginUrl) startAssistance();
          else if (next) credentials.current.get(next.id)?.focus();
          else signIn(false, useText ? { ...values, [id]: text } : values);
        }} />}
      {needsSetup && <Text accessibilityLiveRegion="polite" className="text-ink text-xl">{t('library:setupNeeded')}</Text>}
      {!needsSetup && !renewing && !login.directDiscovery && <TextInput accessibilityLabel={t('library:sourceLabel')} placeholder={t('library:sourceLabel')}
        className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
        value={alias} editable={!busy} onChangeText={setAlias} onSubmitEditing={() => signIn()} />}
      <View className="flex-row flex-wrap gap-2">
        {!needsSetup && !renewing?.isApiKeyAdmin && !(renewing && profile.enabled(renewing.slotId)) && login.capabilities.includes('deviceSignIn') && <Action primary label={t('library:deviceSignIn')} disabled={busy} press={() => signIn(true)} />}
        {!needsSetup && <Action label={t(login.directDiscovery ? 'common:apply' : renewing ? 'home:reconnect' : 'library:signIn')} disabled={busy} press={() => signIn()} />}
        {login.directDiscovery && <Action label={t('library:restoreDefaults')} disabled={busy} press={() => {
          setResetDiscovery(true); setValues(restoreSchemaValues(login.uiSchema, undefined)); setError('');
        }} />}
        {!renewing?.isApiKeyAdmin && !(renewing && profile.enabled(renewing.slotId)) && login.capabilities.includes('connectionFlow')
          && urlField && <Action label={t(needsSetup ? 'library:setupServer' : 'library:connectionFlow')} primary={needsSetup}
            preferred={needsSetup} disabled={busy} press={startAssistance} />}
      </View>
    </FormScroll> : hub && sources ? <ScrollView contentContainerStyle={actionListContent}>
      <View className="flex-row flex-wrap gap-3 pb-1">
        {([
          ['sources', 'home:sourcesAndPlugins'],
          ['display', 'home:display'],
          ['language', 'home:languageAndRegion'],
          ['quality', 'library:qualityDefaults'],
          ['proxy', 'home:outboundProxy'],
        ] as const).map(([tabKey, labelKey]) => (
          <Action key={tabKey} label={t(labelKey)} checked={settingsTab === tabKey} press={() => setSettingsTab(tabKey)} />
        ))}
      </View>
      {settingsTab === 'sources' ? <>
        {Platform.OS === 'ios' && <Text className="text-secondary text-lg">{t('library:tvStorageWarning')}</Text>}
        {slots.map((slot, index) => slots.length === 1 && discoveryIds.has(slot.pluginId) ? null : <View key={slot.slotId} className="gap-2 rounded-xl bg-stage p-4 border border-[#262628]">
          <Text className="text-ink text-xl font-semibold">{accounts[index]!.label}</Text>
          {editingAlias === slot.slotId && <>
            <TextInput autoFocus accessibilityLabel={t('library:sourceLabel')} placeholder={sourceAlias(slot).original}
              className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
              value={alias} editable={!busy} onChangeText={setAlias} onSubmitEditing={() => renameServer(slot, alias)} />
            <View className="flex-row flex-wrap gap-2">
              <Action primary label={t('home:save')} disabled={busy || !sourceAlias(slot).changed(alias)} press={() => renameServer(slot, alias)} />
              {slot.reportedServerName && <Action label={t('library:useServerName')} disabled={busy} press={() => renameServer(slot, '')} />}
              <Action label={t('common:cancel')} disabled={busy} press={() => setEditingAlias(undefined)} />
            </View>
          </>}
          <View className="flex-row flex-wrap gap-2">
            {!discoveryIds.has(slot.pluginId) && editingAlias !== slot.slotId && <Action label={t('library:editAlias')} disabled={busy}
              press={() => { setEditingAlias(slot.slotId); setAlias(sourceAlias(slot).value); }} />}
            {!slot.isApiKeyAdmin && <Action label={t('library:activeSource')} checked={scope === slot.slotId}
              accessibilityLabel={t('library:activeSource') + ' · ' + accounts[index]!.label}
              press={() => changeScope(slot.slotId)} />}
            {slot.enabled && slot.capabilities.includes('devicePlayback') && !overview?.unavailable.includes(slot.slotId) &&
              <Action label={localText('library:receive')} icon="tv" disabled={busy || !!group}
                press={() => { setError(''); showReceiver('connecting'); listen(slot); }} />}
            {slot.playable && <Action label={t('home:preferred')} checked={overview?.preferredSlotId === slot.slotId}
              accessibilityLabel={t('home:preferred') + ' · ' + accounts[index]!.label}
              disabled={overview?.unavailable.includes(slot.slotId)}
              press={() => void run(async () => { await hub.writePreference('preferred_slot', slot.slotId); return refreshSlots(hub); }, applySlots)} />}
            {slot.capabilities.includes('profileLock') && (!overview?.unavailable.includes(slot.slotId) || profile.isLocked(slot.slotId)) &&
              <Action label={t(profile.isLocked(slot.slotId) ? 'library:unlockProfile' : profile.enabled(slot.slotId)
                ? 'library:disableProfileLock' : 'library:enableProfileLock')} disabled={busy} press={() => profile.open(slot)} />}
            {!profile.isLocked(slot.slotId) && <Action label={t(slot.playable || slot.isApiKeyAdmin ? 'home:reconnect' : 'home:settings')} press={() => reauthenticate(slot)} />}
            {index > 0 && <Action label={t('library:moveUp')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, -1); return refreshSlots(hub); }, applySlots)} />}
            {index < slots.length - 1 && <Action label={t('library:moveDown')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, 1); return refreshSlots(hub); }, applySlots)} />}
            {!overview?.unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && slot.capabilities.includes('declarativeAccount') &&
              <Action label={t('home:myAccount')} disabled={busy} press={() => openAccount(slot.slotId)} />}
            {!overview?.unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && slot.capabilities.includes('declarativeAdmin') && <Action label={t('home:manage')} press={() => setAdminSlotId(slot.slotId)} />}
            {(!discoveryIds.has(slot.pluginId) || slots.some(other => other !== slot && other.pluginId === slot.pluginId)) &&
            <Action label={t(discoveryIds.has(slot.pluginId) ? 'common:delete' : 'library:removeSource')} disabled={busy}
              press={() => setRemoval({ kind: 'slot', slotId: slot.slotId, discovery: discoveryIds.has(slot.pluginId) })} />}
          </View>
          {originSlots.some(origin => origin.slotId === slot.slotId) && slot.capabilities.includes('approveDeviceSignIn')
            && <ApproveDeviceCode rule={plugins.find(entry => entry.id === slot.pluginId)?.deviceApproval}
              approve={code => hub.approveDeviceSignIn(slot.slotId, code)} />}
          {destinations.filter(item => item.originSlotId === slot.slotId).map(item => <View className="gap-2" key={item.originSlotId}>
            <Text className="text-ink text-lg">{t('library:watchSyncTo')}</Text>
            <View className="flex-row flex-wrap gap-2">{[{ slotId: null, label: t('common:off'), unavailable: false }, ...item.candidates].map(candidate =>
              <Action key={candidate.slotId ?? ''} disabled={busy || !!candidate.unavailable}
                label={candidate.unavailable && candidate.slotId ? candidate.label + ' · ' + t(profile.isLocked(candidate.slotId)
                  ? 'library:profileLocked' : 'home:offline') : candidate.label} checked={item.targetSlotId === candidate.slotId}
                press={() => void run(() => hub.setWatchSyncDestination(slot.slotId, candidate.slotId), setDestinations)} />)}</View>
          </View>)}
        </View>)}
        {slots.filter(slot => !slot.isApiKeyAdmin).length > 1 && <Action label={t('library:allSources')} checked={!scope} press={() => changeScope('')} />}
        <Text className="text-ink text-xl font-semibold">{t('library:addSource')}</Text>
        {!plugins.some(plugin => plugin.enabled) && <Text className="text-secondary text-lg">{t('library:noEnabledPlugins')}</Text>}
        {plugins.filter(plugin => !plugin.directDiscovery).map(plugin => <View key={plugin.id} className="flex-row gap-3">
          <Action label={pluginLabel(plugin)} checked={plugin.enabled} disabled={busy} press={() => togglePlugin(plugin)} />
          {plugin.enabled && <Action label={t('home:connectTo', { name: plugin.name })} press={() => startLogin(plugin)} />}
        </View>)}
        {plugins.filter(plugin => plugin.directDiscovery).map(plugin => <View key={plugin.id} className="flex-row gap-3">
          <Action label={plugin.name} checked={plugin.enabled || !!plugin.onDemand} disabled={busy} press={() => togglePlugin(plugin)} />
          {(plugin.enabled || plugin.onDemand) && <>
            <Action label={t('library:discover')} disabled={busy} press={() => openDiscovery(plugin)} />
            <Action label={t('home:settings')} disabled={busy} press={() => startLogin(plugin, slots.find(slot => slot.pluginId === plugin.id))} />
          </>}
        </View>)}
        <InstalledPlaybackPlugins />
      </> : settingsTab === 'display' ? <View className="gap-3 rounded-xl bg-stage p-4 border border-[#262628]">
        <TVDeviceDisplaySwitches home={home} />
      </View> : settingsTab === 'proxy' ? <TVProxySettings /> : settingsTab === 'language' ? (
        <TVLocaleSettings
          localePrefs={localePrefs}
          preferredAccount={home.accounts.find(row => row.slot.slotId === (overview?.preferredSlotId ?? sourceSlot?.slotId)) ?? home.accounts[0]}
          homeClient={hub}
          home={home}
        />
      ) : (
        <QualitySettings hub={hub} slots={originSlots} locale={locales.formatLocale} autoLoad />
      )}
    </ScrollView> : hub && <>
      <View className="flex-row flex-wrap gap-3">
        {overview?.landing === 'discovery' && <Action label={t('catalog:trending')} checked={shelf === 'trending'} press={() => changeShelf('trending')} />}
        <Action label={t('library:allMovies')} checked={shelf === 'movie'} press={() => changeShelf('movie')} />
        <Action label={t('library:shows')} checked={shelf === 'series'} press={() => changeShelf('series')} />
        {!!sourceSlot && <Action label={t('library:continueWatching')} checked={shelf === 'resume'} press={() => changeShelf('resume')} />}
        {!!sourceSlot && <Action label={t('library:nextUp')} checked={shelf === 'next'} press={() => changeShelf('next')} />}
        {photoSlots.length > 0 && <Action label={t('player:photos')} press={() => setPhotosOpen(true)} />}
        {openFolders && <Action icon="folder" label={t('library:serverFiles')} press={openFolders} />}
        {accountChoices(groupSlots).map(({ value, label }) => <Action key={value} label={t('library:syncPlay')
          + (groupSlots.length > 1 ? ' · ' + label : '')} press={() => sync.open(value)} />)}
        {!groupPlaying && liveSlots.length > 0 && <Action label={t('library:liveTv')} press={() => setLiveOpen(true)} />}
        {musicSlots.length > 0 && <Action ref={musicButton} label={t('library:music')} press={() => setMusicOpen(true)} />}
        {readerSlots.length > 0 && <Action label={t('library:books')} press={() => setBooksOpen(true)} />}
      </View>
      {(shelf === 'movie' || shelf === 'series') && <BrowseSearch label={t(shelf === 'movie' ? 'library:searchMovies' : 'library:searchShows')}
        draft={search} change={setSearch} query={query} search={text => {
          if (text !== query) { focus.current = null; setCatalog(undefined); setQuery(text); }
          else if (catalog === null) readCatalog('retry');
        }} />}
      {shelf === 'trending' && <TVChoices label={t('catalog:trending')} disabled={busy} selected={[period.value]}
        choices={(['day', 'week'] as const).map(value => ({ value, label: t(`catalog:trend-${value}` as const) }))}
        choose={value => {
          if ((value === 'day' || value === 'week') && value !== period.value) { focus.current = null; setCatalog(undefined); period.update(value); }
        }} />}
      {overview?.landing === 'discovery' && shelf !== 'trending' && !query && <TVChoices label={t('catalog:sort')} disabled={busy} selected={[discoveryOrder.value]}
        choices={discoveryOrders.map(value => ({ value, label: t(shelf === 'series' && value === 'release' ? 'catalog:rank-series' : `catalog:rank-${value}` as const) }))}
        choose={value => {
          const order = discoveryOrders.find(option => option === value);
          if (order && order !== discoveryOrder.value) { focus.current = null; setCatalog(undefined); discoveryOrder.update(order); }
        }} />}
      {warning && (catalog?.retryCursor ? <RetryNotice error={warning} retry={() => readCatalog('retry')}
        loading={paging === 'retry'} disabled={busy && paging !== 'retry'} /> : <Text className="text-secondary text-lg">{warning}</Text>)}
      <FlashList data={catalog?.entries ?? []} numColumns={4} drawDistance={480} keyExtractor={entry => entry.key}
        ListEmptyComponent={catalog && !warning && catalog.next === null ? <Text className="text-secondary text-lg">{t('library:empty')}</Text> : undefined}
        ListFooterComponent={<PageFooter more={catalog?.next != null} moreLabel={t(shelf === 'movie' ? 'library:loadMore' : shelf === 'series' ?
          'library:loadMoreShows' : shelf === 'next' ? 'library:loadMoreNextUp' : 'home:more')}
          loading={catalog === undefined || paging === 'more' || catalog === null && paging === 'retry'}
          error={catalog === null ? t('library:requestError') : undefined} disabled={busy && !paging || !!catalog && paging === 'retry'}
          retry={() => readCatalog('retry')} load={() => readCatalog('more')} />}
        renderItem={({ item, target, index }) => <Pressable focusable={target === 'Cell'} accessibilityRole="imagebutton" accessibilityLabel={item.title}
          ref={target !== 'Cell' ? undefined : node => {
            if (node) cards.current.set(item.key, node);
            else cards.current.delete(item.key);
          }}
          onFocus={() => { focus.current = item.key; }}
          hasTVPreferredFocus={target === 'Cell' && (focus.current ? focus.current === item.key : index === 0)} onPress={() => open(item)}
          className="m-1 rounded-xl p-2 border-2 border-transparent focus:border-white">
          <View className="bg-stage rounded-lg aspect-[16/9] overflow-hidden">{item.poster && target === 'Cell'
            && <Image source={{ uri: item.poster }} resizeMode="cover" style={{ width: '100%', height: '100%' }} />}</View>
          <Text lang={item.merged?.titleLanguage} className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
        </Pressable>} />
    </>}
  </View>);
}

function InstalledPlaybackPlugins() {
  const t = useMessages(), { plugins, failed, change } = usePlaybackPlugins();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const toggle = (id: string, enabled: Parameters<typeof change>[1]) => {
    if (busy) return;
    setBusy(true); setError(false);
    void change(id, enabled).catch(() => setError(true)).finally(() => setBusy(false));
  };
  return <View className="gap-3">
    <Text className="text-ink text-xl font-semibold">{t('library:playbackPlugins')}</Text>
    <Text className="text-secondary text-lg">{t('library:playbackPluginHint')}</Text>
    {(failed || error) && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('common:preferenceError')}</Text>}
    {plugins.map(plugin => <View key={plugin.id} className="gap-2">
      <Text className="text-secondary text-lg">{[t(playbackSlotLabels[plugin.slot]), plugin.version,
        plugin.onDemand && t('library:firstUsePlugin')].filter(Boolean).join(' · ')}</Text>
      <TVChoices label={pluginLabel(plugin)} disabled={busy}
        selected={[plugin.onDemand ? 'on-demand' : plugin.enabled ? 'on' : 'off']}
        choices={[{ value: 'on-demand', label: t('library:pluginOnDemand') },
          { value: 'on', label: t('common:on') }, { value: 'off', label: t('common:off') }]}
        choose={next => toggle(plugin.id, next === 'on-demand' ? next : next === 'on')} />
    </View>)}
  </View>;
}

function ApproveDeviceCode({ approve, rule }: {
  approve(code: string): Promise<void>; rule?: RegisteredSourcePluginInfo['deviceApproval'];
}) {
  const t = useMessages();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [result, setResult] = useState<'library:deviceSignInApproved' | 'library:deviceSignInInvalid' | 'library:requestError'>();
  const pending = useRef(false);
  async function submit() {
    if (pending.current) return;
    pending.current = true;
    setResult(undefined);
    try {
      await approve(code);
      setCode('');
      setResult('library:deviceSignInApproved');
    } catch (reason) {
      setResult(reason instanceof Error && reason.message === 'invalid-device-code'
        ? 'library:deviceSignInInvalid' : 'library:requestError');
    } finally { pending.current = false; }
  }
  return <View className="items-start gap-2">
    {open ? <NavigationAction icon="close" press={() => setOpen(false)} />
      : <Action label={t('library:approveDeviceSignIn')} press={() => setOpen(true)} />}
    {open && <>
      <TextInput className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
        accessibilityLabel={deviceApprovalLabel(rule)} placeholder={deviceApprovalLabel(rule)}
        value={code} keyboardType={rule?.input === 'numeric' ? 'numeric' : 'default'} maxLength={256}
        autoCorrect={false} autoCapitalize="none" returnKeyType="go" submitBehavior="blurAndSubmit"
        onChangeText={value => { setCode(value); setResult(undefined); }} onSubmitEditing={() => void submit()} />
      <Action label={t('library:approveDeviceSignIn')} press={() => void submit()} />
      {result && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(result)}</Text>}
    </>}
  </View>;
}
