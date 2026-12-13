import { cardKey, useLibraryHome, type CatalogCard, type ConnectionOverview } from '@mediamanager/app-state/home';
import { TVHome, type HomeLocation } from './TVHome';
import { parseQualityDefaults, qualitySettings, type QualityDefaults } from '@mediamanager/app-state/quality-preferences';
import { useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { toBase64 } from '@exodus/bytes/base64.js';
import { ForegroundPlayback, usePlaybackPriority } from '@mediamanager/app-state/music-playback';
import { FlashList } from '@shopify/flash-list';
import { formatPlaybackTime, i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, LibraryStream, MergedCatalogEntry, RegisteredSourcePluginInfo } from '@mediamanager/app-state/library';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { defaultValuesForSchema, isUiFieldVisible, pluginInputValues, type QualityOption, type SourceCatalogEntry, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { AppState, BackHandler, findNodeHandle, Image, Platform, Pressable, ScrollView, Text, TextInput, TVEventControl, TVFocusGuideView, View, type PressableInstance } from 'react-native';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles';
import { Action } from './Action';
import { closeLibrary, createLibraryDeviceId, openLibrary } from './library';
import { VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';
import { libraryCommentMedia } from './danmaku-media';
import { PhotoLibrary } from './PhotoLibrary';
import { LiveTv } from './LiveTv';
import { MusicLibrary } from './MusicLibrary';
import { BookLibrary } from './reader/BookLibrary';
import { PluginFields } from './PluginFields';
import { LibraryAdmin } from './LibraryAdmin';
import { SyncPlay } from './SyncPlay';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type TextInputHandle = ComponentRef<typeof TextInput>;
type Inset = { paddingHorizontal: number; paddingVertical: number };
type Shelf = 'movie' | 'series' | 'resume' | 'next';
type Card = { key: string; id: string; title: string; kind: 'movie' | 'series' | 'episode'; slotId?: string; poster?: string; merged?: MergedCatalogEntry };
type Catalog = { entries: Card[]; next: number | null };
type Series = { detail: LibrarySeries; episodes: readonly LibraryEpisode[]; seasonId?: string; alternatives?: MergedCatalogEntry };
type Run = { movie: LibraryMovie; stream: LibraryStream; network: NetworkPlayback; seen?: PlaybackState;
  readTracks?: Parameters<NetworkPlayback['observe']>[1]; reportedAt: number; running: Promise<unknown>; stopped: boolean; started: boolean };
type ResumeOptions = { audioStreamIndex?: number; subtitleStreamIndex?: number; paused?: boolean; audioDelay?: number; quality?: QualityOption };

function card(entry: SourceCatalogEntry, kind: Card['kind'], slotId?: string): Card {
  return { key: `${slotId ?? ''}:${entry.id}`, id: entry.id, title: entry.title, kind, slotId, poster: entry.posterUrl };
}

function QualitySettings({ hub }: { hub: Hub }) {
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
  return <View className="gap-2">
    <Action label="Playback quality defaults" checked={!!values} press={() => {
      if (!pending) values ? setValues(undefined) : void update();
    }} />
    {values && qualitySettings.map(field => <View key={field.key} className="gap-2">
      <Text className="text-ink text-lg">{field.label}</Text>
      <View className="flex-row flex-wrap gap-2">{field.choices.map(({ label, value }) =>
        <Action key={value} label={label} checked={values[field.key] === value}
          press={() => void update(parseQualityDefaults({ ...values, [field.key]: value }))} />)}</View>
    </View>)}
    {error && <Text accessibilityRole="alert" className="text-ink">Could not access quality settings.</Text>}
  </View>;
}

export function ServerLibrary({ insets, close, notices }: { insets: Inset; close(): void; notices(): void }) {
  const t = useMessages();
  const [hub, setHub] = useState<Hub>();
  const [plugins, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [overview, setOverview] = useState<ConnectionOverview>();
  const [revision, setRevision] = useState(0);
  const [renewing, setRenewing] = useState<ConnectionSlot>();
  const [location, navigate] = useState<HomeLocation>({ path: [] });
  const [legacy, setLegacy] = useState(false);
  const [targetCard, setTargetCard] = useState<CatalogCard>();
  const [notice, setNotice] = useState('');
  const [scope, setScope] = useState('');
  const [shelf, setShelf] = useState<Shelf>('movie');
  const [catalog, setCatalog] = useState<Catalog>();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState(false);
  const [adminSlotId, setAdminSlotId] = useState<string>();
  const [groupSlotId, setGroupSlotId] = useState<string>();
  const [destinations, setDestinations] = useState<Awaited<ReturnType<Hub['watchSyncDestinations']>>>([]);
  const [login, setLogin] = useState<RegisteredSourcePluginInfo>();
  const [values, setValues] = useState<SourcePluginFieldValues>({});
  const [series, setSeries] = useState<Series>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [alternatives, setAlternatives] = useState<MergedCatalogEntry>();
  const [discovery, setDiscovery] = useState<MergedCatalogEntry>();
  const [player, setPlayer] = useState<Run>();
  const [photosOpen, setPhotosOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
  const musicPriority = usePlaybackPriority();
  const [booksOpen, setBooksOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const deviceSignIn = useDeviceSignIn();
  const mounted = useRef(false), operation = useRef<symbol | undefined>(undefined), focus = useRef<string | null>(null);
  const playerRef = useRef<Run | null>(null), device = useRef<string | null>(null);
  const credentials = useRef(new Map<string, TextInputHandle>());
  const loginFields = login?.uiSchema?.sections.flatMap(section => section.fields)
    .filter(field => isUiFieldVisible(field, values)) ?? [];
  const firstFieldId = loginFields[0]?.id;
  const [formEntry, setFormEntry] = useState<number>();
  useLayoutEffect(() => {
    const first = firstFieldId && credentials.current.get(firstFieldId);
    setFormEntry(first ? findNodeHandle(first) ?? undefined : undefined);
  }, [login, firstFieldId, deviceSignIn.challenge]);
  const inputFields = loginFields.filter(field => field.kind === 'text' || field.kind === 'secret' || field.kind === 'number');
  const originSlots = slots.filter(slot => slot.playable && !slot.isApiKeyAdmin);
  const groupSlots = originSlots.filter(slot => slot.enabled && slot.capabilities.includes('syncPlay'));
  const groupSlot = groupSlots.find(slot => slot.slotId === groupSlotId);
  const sourceSlot = originSlots.find(slot => slot.slotId === (scope || overview?.activeSlotId)) ?? originSlots[0];
  const home = useLibraryHome(hub, overview ?? { slots: [], unavailable: [], merged: false },
    { television: true, locale: i18n.resolvedLanguage ?? 'en-US' }, String(revision));
  const photoSlots = originSlots.filter(slot => slot.capabilities.includes('photos'));
  const liveSlots = originSlots.filter(slot => slot.capabilities.includes('liveTvDvr'));
  const musicSlots = originSlots.filter(slot => slot.enabled && slot.capabilities.includes('music'));
  const readerSlots = originSlots.filter(slot => slot.enabled && slot.capabilities.includes('reader'));
  const adminSlot = slots.find(slot => slot.slotId === adminSlotId && slot.capabilities.includes('declarativeAdmin'));
  const occupied = musicPriority.occupied || !!player;
  const expanded = musicOpen && musicSlots.length > 0 && !occupied;
  type FocusButton = PressableInstance & { requestTVFocus?(): void };
  const cards = useRef(new Map<string, FocusButton>());
  const musicButton = useRef<FocusButton>(null);
  const compactTitle = useRef<FocusButton>(null);
  const wasExpanded = useRef(false);
  useLayoutEffect(() => {
    const returning = wasExpanded.current && !expanded;
    wasExpanded.current = expanded;
    if (!returning || occupied) return;
    // Keep focus on the minimized player. If playback ended, restore the catalog instead.
    const frame = requestAnimationFrame(() => {
      const last = focus.current && cards.current.get(focus.current);
      const fallback = cards.current.get(catalog?.entries[0]?.key ?? '') ?? musicButton.current;
      (compactTitle.current || last || fallback)?.requestTVFocus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, occupied]);

  async function load(target: Hub, kind: Shelf, slotId: string, term: string, offset: number): Promise<Catalog> {
    if (kind === 'next') {
      const { entries, next } = await target.nextUp(offset, slotId || undefined);
      return { next, entries: entries.map(entry => ({ key: `${slotId}:${entry.id}`, id: entry.id, kind: 'episode',
        title: `${entry.seriesName} · ${entry.title}`, slotId: slotId || undefined })) };
    }
    if (!slotId && kind !== 'resume') {
      const result = await target.browseMerged(kind, term, { offset });
      return { next: result.nextOffset, entries: result.entries.map(entry => ({ key: entry.key, id: entry.targetItemId,
        kind: entry.domain, title: entry.title, slotId: entry.targetSlotId, poster: entry.posterUrl, merged: entry })) };
    }
    const result = kind === 'series' ? await target.browseSeries(term, offset, slotId)
      : await target.browse(term, offset, kind === 'resume', slotId || undefined);
    return { next: result.next, entries: result.entries.map(entry => card(entry, kind === 'series' ? 'series' : 'movie', slotId)) };
  }

  async function run<T>(work: () => Promise<T>, apply: (result: T) => void) {
    if (operation.current) return;
    const token = Symbol();
    operation.current = token;
    setError(''); setBusy(true);
    try { const result = await work(); if (operation.current === token) apply(result); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      if (operation.current === token) setError(t(code === 'identity-mismatch' ? 'library:differentIdentity' : code === 'unauthorized' ? login ? 'library:loginError' : 'library:expired'
        : code === 'playback-limit' ? 'library:playbackLimit'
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
    return () => { operation.current = undefined; mounted.current = false; subscription.remove(); closeLibrary(); };
  }, []);

  useEffect(() => {
    if (!legacy || !hub || !slots.length || movie || series || discovery || sources || photosOpen || liveOpen || booksOpen) return;
    let active = true;
    const slot = shelf === 'next' || shelf === 'resume' ? sourceSlot?.slotId : scope;
    load(hub, shelf, slot ?? '', query, 0).then(page => { if (active) setCatalog(page); }, () => {
      if (active) setError(t('library:requestError'));
    });
    return () => { active = false; };
  }, [legacy, hub, slots, shelf, scope, query, sources, movie, series, discovery, photosOpen, liveOpen, booksOpen, sourceSlot?.slotId, t]);

  function refreshSlots(target: Hub) {
    return Promise.all([target.connectionOverview(), target.listPlugins(), target.watchSyncDestinations()]);
  }

  function applySlots([saved, registered, watch]: Awaited<ReturnType<typeof refreshSlots>>) {
    setSlots(saved.slots); setPlugins(registered); setDestinations(watch);
    setOverview(saved);
    setScope(saved.merged || saved.landing !== 'home' ? '' : saved.activeSlotId ?? '');
    setLegacy(saved.landing === 'discovery');
    navigate({ path: [] });
    setCatalog(undefined);
  }
  function changeScope(slotId: string) {
    if (!hub) return;
    void run(async () => {
      if (slotId) await hub.selectSlot(slotId);
      await hub.writePreference('view_scope', slotId ? 'single' : 'all');
      return refreshSlots(hub);
    }, saved => { applySlots(saved); setSources(false); });
  }

  function open(entry: Card) {
    if (!hub) return;
    focus.current = entry.key;
    void run(async () => {
      let target = entry;
      if (entry.merged && (entry.merged.metadataOnlyFallback || !entry.merged.playable)) {
        const merged = await hub.resolveMergedEntry(entry.merged);
        if (!merged.playable) return { discovery: merged };
        target = { ...entry, id: merged.targetItemId, slotId: merged.targetSlotId, merged };
      }
      if (target.kind !== 'series') return { movie: await hub.details(target.id, undefined, target.slotId), alternatives: target.merged };
      const detail = await hub.seriesSeasons(target.id, target.slotId), seasonId = detail.seasons[0]?.id;
      return { series: { detail, seasonId, episodes: await hub.seasonEpisodes(detail.id, seasonId, target.slotId), alternatives: target.merged } };
    }, result => {
      if (result.discovery) setDiscovery(result.discovery);
      if (result.movie) { setMovie(result.movie); setAlternatives(result.alternatives); }
      if (result.series) setSeries(result.series);
    });
  }

  function report(target: Hub, session: Run, event: 'start' | 'progress' | 'stop', state: PlaybackState,
    readTracks = session.readTracks) {
    const previous = session.running;
    session.running = previous.catch(() => undefined).then(async () => {
      const tracks = await readTracks?.().catch(() => undefined);
      await target.update(session.stream.id, event, state.ended ? state.duration : state.time, state.paused, tracks, state.ended);
    });
    void session.running.catch(() => { if (mounted.current) setError(t('library:reportError')); });
    return session.running;
  }

  function stopPlayback() {
    if (!hub) return;
    const session = playerRef.current;
    if (!session || session.stopped) return;
    session.stopped = true;
    void run(async () => {
      const state = session.seen ?? { time: session.network.position, duration: session.movie.duration, paused: true, ended: false };
      try { await report(hub, session, 'stop', state); }
      finally { playerRef.current = null; if (mounted.current) setPlayer(undefined); }
      return hub.details(session.movie.id, session.movie.versionId, session.movie.slotId);
    }, setMovie);
  }

  async function play(target: LibraryMovie, position: number, resume: ResumeOptions = {}) {
    if (!hub) return;
    await run(async () => {
      const release = musicPriority.claim();
      const stream = await hub.prepare(target.id, position, ['application/vnd.apple.mpegurl'], true, {
        mediaSourceId: target.versionId, slotId: target.slotId, audioStreamIndex: resume.audioStreamIndex, quality: resume.quality,
        supportsExternalAudio: !target.protectedContent, directVideoProfiles: nativeDirectVideoProfiles, watchItem: target,
      }).finally(release);
      const session: Run = { movie: target, stream, reportedAt: 0, running: Promise.resolve(), started: false, stopped: false,
        network: { stream, position, refreshStream: hub.refreshStream, paused: resume.paused, audioDelay: resume.audioDelay, comments: libraryCommentMedia(hub, target),
          restoreAudio: resume.audioStreamIndex, restoreSubtitle: resume.subtitleStreamIndex,
          async switchStream(change, delay) {
            if (session.stopped || !session.seen || playerRef.current !== session) return;
            const quality = stream.qualities.find(entry => entry.id === (change.qualityId ?? stream.selectedQualityId));
            if (change.qualityId !== undefined && (!quality || quality.id === stream.selectedQualityId)) return;
            const state = session.seen;
            session.stopped = true;
            const selected = await session.readTracks?.().catch(() => undefined);
            try { await report(hub, session, 'stop', state, selected ? async () => selected : undefined); }
            catch { return; }
            finally { playerRef.current = null; if (mounted.current) setPlayer(undefined); }
            if (mounted.current) await play(target, state.time, {
              audioStreamIndex: change.audioIndex ?? selected?.audio ?? stream.audioIndex,
              subtitleStreamIndex: selected?.subtitle, paused: state.paused, audioDelay: delay, quality,
            });
          },
          segments: stream.mediaSourceId === target.versionId ? target.segments : undefined,
          timelinePreview: stream.mediaSourceId === target.versionId ? target.timelinePreview : undefined,
          observe(state, tracks) {
            if (session.stopped) return;
            const previous = session.seen;
            session.seen = state; session.readTracks = tracks;
            const now = Date.now();
            if (!session.started || (state.paused !== previous?.paused || now - session.reportedAt >= 10000)) {
              void report(hub, session, session.started ? 'progress' : 'start', state);
              session.started = true; session.reportedAt = now;
            }
            if (state.ended) stopPlayback();
          } } };
      if (!mounted.current) await hub.update(stream.id, 'stop', position, true);
      return session;
    }, session => { playerRef.current = session; setPlayer(session); });
  }

  const backAction = () => {
    if (playerRef.current) stopPlayback();
    else if (groupSlot) setGroupSlotId(undefined);
    else if (adminSlot) setAdminSlotId(undefined);
    else if (login) {
      deviceSignIn.cancel();
      if (!deviceSignIn.challenge) { setLogin(undefined); setValues({}); }
    }
    else if (sources) { if (overview?.landing === 'administration') close(); else setSources(false); }
    else if (discovery) setDiscovery(undefined);
    else if (movie) { setMovie(undefined); setAlternatives(undefined); }
    else if (series) setSeries(undefined);
    else if (legacy && overview?.landing === 'home') setLegacy(false);
    else if (location.path.length) navigate({ path: location.path.slice(0, -1) });
    else close();
  };
  const backRef = useRef(backAction);
  backRef.current = backAction;
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    if (Platform.OS === 'ios') TVEventControl.enableTVMenuKey();
    return () => { subscription.remove(); if (Platform.OS === 'ios') TVEventControl.disableTVMenuKey(); };
  }, []);

  const changeShelf = (next: Shelf) => {
    if (legacy && next === shelf && query === '') return;
    setLegacy(true);
    focus.current = null; setCatalog(undefined); setSearch(''); setQuery(''); setShelf(next);
  };
  const signIn = (withCode = false) => {
    if (!hub || !login) return;
    let inputs: SourcePluginFieldValues;
    try { inputs = pluginInputValues(login.uiSchema, values, !withCode); }
    catch (error) { setError(error instanceof Error ? error.message : 'Check the form values.'); return; }
    device.current ??= createLibraryDeviceId();
    const request = { pluginId: login.id, deviceId: device.current, values: inputs, reauthenticateSlotId: renewing?.slotId };
    void run(async () => {
      const connected = withCode ? await deviceSignIn.connect(hub, request) : await hub.connectSlot(request);
      if (!connected) return;
      if (connected.playable && !renewing) await hub.selectSlot(connected.slotId);
      return { connected, saved: await refreshSlots(hub) };
    }, result => {
      if (!result) return;
      const { connected, saved } = result;
      applySlots(saved); setRenewing(undefined); setRevision(value => value + 1); setLogin(undefined); setValues({}); setSources(false); device.current = null;
      if (connected.isApiKeyAdmin) { setAdminSlotId(connected.slotId); setSources(true); }
    });
  };
  const startLogin = (plugin: RegisteredSourcePluginInfo, target?: ConnectionSlot) => {
    setRenewing(target); setError('');
    setValues({ ...defaultValuesForSchema(plugin.uiSchema), ...target?.address && { address: target.address },
      ...target?.username && { username: target.username }, ...target?.isApiKeyAdmin && { loginMethod: 'api-key' } });
    device.current = target?.deviceId ?? createLibraryDeviceId(); setLogin(plugin);
  };
  function reauthenticate(slot: ConnectionSlot) {
    const plugin = plugins.find(item => item.id === slot.pluginId);
    if (plugin) startLogin(plugin, slot);
  }
  function openCard(entry: CatalogCard, action: 'open' | 'series' | 'play') {
    const { card: item, slot } = entry;
    if (!hub) return;
    focus.current = cardKey(entry);
    if (action === 'series' || item.kind === 'series' || item.kind === 'season') {
      open({ ...card(item, 'series', slot.slotId), id: item.seriesId ?? item.id });
    } else if (item.kind === 'book') {
      setTargetCard(entry); setBooksOpen(true);
    } else if (item.kind === 'photo') {
      setTargetCard(entry); setPhotosOpen(true);
    } else if (['album', 'artist', 'track', 'audiobook'].includes(item.kind)) {
      setTargetCard(entry); setMusicOpen(true);
    } else if (['program', 'channel', 'recording'].includes(item.kind)) {
      setTargetCard(entry); setLiveOpen(true);
    } else void run(() => hub.details(item.id, item.versionId, slot.slotId), detail => {
      setMovie(detail);
      if (action === 'play') queueMicrotask(() => { if (mounted.current) void play(detail, detail.position); });
    });
  }

  function withMusic(page: ReactNode) {
    return <View className="flex-1 bg-canvas">
      <ForegroundPlayback.Provider value={musicPriority.claim}>
        <View className="flex-1" style={expanded ? { display: 'none' } : undefined}
          importantForAccessibility={expanded ? 'no-hide-descendants' : 'auto'} accessibilityElementsHidden={expanded}>{page}</View>
      </ForegroundPlayback.Provider>
      {hub && musicSlots.length > 0 && <MusicLibrary target={musicOpen ? targetCard : undefined} consumed={() => setTargetCard(undefined)} hub={hub} slots={musicSlots} insets={insets} currentSlot={sourceSlot?.slotId}
        expanded={musicOpen} expand={setMusicOpen} occupied={occupied} compactTitle={compactTitle} />}
    </View>;
  }
  if (groupSlot && hub) return withMusic(<SyncPlay key={groupSlot.slotId} slot={groupSlot} hub={hub} insets={insets}
    seed={movie?.slotId === groupSlot.slotId ? movie : undefined} close={() => setGroupSlotId(undefined)} />);
  if (adminSlot && hub) return withMusic(<LibraryAdmin key={adminSlot.slotId} slot={adminSlot} hub={hub} insets={insets}
    close={() => setAdminSlotId(undefined)} />);
  if (player) return withMusic(<VideoPlayer key={player.stream.id} item={{ uri: player.stream.url, name: player.movie.title }}
    insets={insets} close={stopPlayback} network={player.network} />);
  if (liveOpen && hub && liveSlots.length) return withMusic(<LiveTv hub={hub} slots={liveSlots} insets={insets}
    target={targetCard?.card} currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setLiveOpen(false); setTargetCard(undefined); }} />);
  if (photosOpen && hub && photoSlots.length) return withMusic(<PhotoLibrary hub={hub} slots={photoSlots} insets={insets}
    currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setPhotosOpen(false); setTargetCard(undefined); }} />);
  if (booksOpen && hub && readerSlots.length) return withMusic(<BookLibrary hub={hub} slots={readerSlots} insets={insets}
    initialBook={targetCard?.card.id} currentSlot={targetCard?.slot.slotId ?? sourceSlot?.slotId} close={() => { setBooksOpen(false); setTargetCard(undefined); }} />);

  const heading = login?.name ?? (sources ? t('library:sources') : discovery?.title ?? movie?.title ?? series?.detail.title ?? t('library:library'));
  const visibleError = error && <Text accessibilityRole="alert" className="text-lg text-red-200">{error}</Text>;
  const challenge = deviceSignIn.challenge;
  if (!sources && !login && !movie && !series && !discovery && !legacy) {
    if (!hub || !slots.length) return <View style={insets} className="flex-1 bg-canvas justify-center gap-6">
      <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t('home:welcome')}</Text>
      {visibleError}
      {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>}
      <View className="flex-row gap-5">
        {hub && <View className="flex-1 rounded-xl p-6 bg-stage gap-4">
          <Text className="text-ink text-2xl">{t('library:connect')}</Text>
          <Text className="text-secondary text-lg">{t('home:loginHint')}</Text>
          <Action label={t('library:library')} icon="library" primary preferred press={() => setSources(true)} />
        </View>}
        <View className="flex-1 rounded-xl p-6 bg-stage gap-4">
          <Text className="text-ink text-2xl">{t(Platform.OS === 'ios' ? 'home:temporary' : 'home:cache')}</Text>
          <Text className="text-secondary text-lg">{t('home:cacheHint')}</Text>
          <Action label={t('home:files')} icon="folder" press={close} />
        </View>
      </View>
      {Platform.OS === 'ios' && <Text className="text-secondary text-lg">{t('home:deviceStorage')}</Text>}
      <View className="items-start"><Action label={t('player:thirdPartyNotices')} press={notices} /></View>
    </View>;
    return withMusic(<TVHome hub={hub} home={home} insets={insets} merged={!!overview?.merged} busy={busy} message={error || notice}
      location={location} navigate={navigate} open={openCard} files={close} sources={() => setSources(true)}
      retry={() => void run(async () => { await hub.restorePersistedState(); return refreshSlots(hub); }, result => {
        applySlots(result); setRevision(value => value + 1);
      })} reconnect={reauthenticate}
      live={liveSlots.length ? () => setLiveOpen(true) : undefined}
      music={musicSlots.length ? () => setMusicOpen(true) : undefined}
      photos={photoSlots.length ? () => setPhotosOpen(true) : undefined}
      books={readerSlots.length ? () => setBooksOpen(true) : undefined}
      shelf={changeShelf} groups={groupSlots} group={setGroupSlotId} />);
  }
  return withMusic(<View className="flex-1 gap-4 bg-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', gap: 12, justifyContent: 'space-between', alignItems: 'center' }}>
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>{heading}</Text>
      {hub && !sources && !movie && !series && !discovery && <Action label={t('library:sources')} press={() => setSources(true)} />}
      <Action label={t('common:close')} preferred={!!discovery || !!login && !challenge}
        nextFocusDown={login && !challenge ? formEntry : undefined} press={backAction} />
    </TVFocusGuideView>
    {visibleError}
    {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {challenge ? <View className="items-start gap-3">
      {!!deviceSignIn.image && challenge.qrUrl && <View className="flex-row gap-5 items-center">
        <Image accessibilityLabel="Sign-in QR code" source={{ uri: 'data:image/png;base64,' + toBase64(deviceSignIn.image) }}
          style={{ width: 256, height: 256 }} />
        <Text className="text-ink text-xl flex-1">Scan with your phone to sign in to {new URL(challenge.qrUrl).hostname}</Text>
      </View>}
      {!!challenge.code && <Text accessibilityLiveRegion="polite" className="text-ink" style={{ fontSize: 48, fontWeight: '600',
        letterSpacing: 7.68, fontVariant: ['tabular-nums'], writingDirection: 'ltr' }}>{challenge.code}</Text>}
      {(!challenge.qrUrl || challenge.verificationUrl) && <Text className="text-ink text-xl">{challenge.verificationUrl
        ? t('library:deviceSignInOnline', { address: challenge.verificationUrl }) : t('library:deviceSignInLocal')}</Text>}
      <Text className="text-secondary text-lg">{t('library:deviceSignInPending')}</Text>
      <Action label={t('common:cancel')} preferred press={deviceSignIn.cancel} />
    </View> : hub && login ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, padding: 3 }}>
      {login.uiSchema && <PluginFields key={login.id} scope={JSON.stringify([login.id, device.current])} schema={login.uiSchema} locale={i18n.resolvedLanguage ?? 'en-US'}
        values={values} busy={busy} change={(id, value) => setValues(prev => ({ ...prev, [id]: value }))}
        inputRef={(id, input) => { if (input) credentials.current.set(id, input); else credentials.current.delete(id); }}
        lastInput={inputFields.at(-1)?.id} submit={id => {
          const next = inputFields[inputFields.findIndex(field => field.id === id) + 1];
          if (next) credentials.current.get(next.id)?.focus(); else signIn();
        }} />}
      <View className="flex-row gap-2">
        {!renewing?.isApiKeyAdmin && login.capabilities.includes('deviceSignIn') && <Action primary label={t('library:deviceSignIn')} disabled={busy} press={() => signIn(true)} />}
        <Action label={t(renewing ? 'home:reconnect' : 'library:signIn')} disabled={busy} press={() => signIn()} />
      </View>
    </ScrollView> : hub && sources ? <ScrollView contentContainerStyle={{ gap: 14, padding: 3 }}>
      {Platform.OS === 'ios' && <Text className="text-secondary text-lg">Apple TV may clear the library database when storage runs low.</Text>}
      {slots.map((slot, index) => <View key={slot.slotId} className="gap-2 rounded-lg bg-stage p-3">
        <Text className="text-ink text-xl">{slot.serverName}{slot.username ? ` · ${slot.username}` : ''}</Text>
        <View className="flex-row flex-wrap gap-2">
          {slot.playable && <Action label={t('library:activeSource')} checked={scope === slot.slotId}
            press={() => changeScope(slot.slotId)} />}
          {slot.playable && <Action label={t('home:preferred')} checked={overview?.preferredSlotId === slot.slotId}
            disabled={overview?.unavailable.includes(slot.slotId)}
            press={() => void run(async () => { await hub.writePreference('preferred_slot', slot.slotId); return refreshSlots(hub); }, applySlots)} />}
          <Action label={t('home:reconnect')} press={() => reauthenticate(slot)} />
          {index > 0 && <Action label={t('library:moveUp')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, -1); return refreshSlots(hub); }, applySlots)} />}
          {index < slots.length - 1 && <Action label={t('library:moveDown')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, 1); return refreshSlots(hub); }, applySlots)} />}
          {!overview?.unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin') && <Action label={t('home:manage')} press={() => setAdminSlotId(slot.slotId)} />}
          <Action label={t('library:removeSource')} press={() => void run(async () => { await hub.removeSlot(slot.slotId); return refreshSlots(hub); }, result => {
            const [next] = result, selected = next.slots.find(item => item.slotId === next.preferredSlotId);
            if (overview?.preferredSlotId === slot.slotId && selected) setNotice(t('home:preferredChanged', { name: selected.serverName }));
            applySlots(result);
          })} />
        </View>
        {slot.playable && slot.capabilities.includes('approveDeviceSignIn')
          && <ApproveDeviceCode approve={code => hub.approveDeviceSignIn(slot.slotId, code)} />}
        {destinations.filter(item => item.originSlotId === slot.slotId).map(item => <View className="gap-2" key={item.originSlotId}>
          <Text className="text-ink text-lg">Sync watch history to</Text>
          <View className="flex-row flex-wrap gap-2">{[{ slotId: null, label: t('common:off') }, ...item.candidates].map(candidate =>
            <Action key={candidate.slotId ?? ''} label={candidate.label} checked={item.targetSlotId === candidate.slotId}
              press={() => void run(() => hub.setWatchSyncDestination(slot.slotId, candidate.slotId), setDestinations)} />)}</View>
        </View>)}
      </View>)}
      {originSlots.length > 1 && <Action label={t('library:allSources')} checked={!scope} press={() => changeScope('')} />}
      <Text className="text-ink text-xl">{t('library:addSource')}</Text>
      {plugins.map(plugin => <View key={plugin.id} className="flex-row gap-3">
        <Action label={plugin.name} checked={plugin.enabled} press={() => void run(async () => { await hub.setPluginEnabled(plugin.id, !plugin.enabled); return refreshSlots(hub); }, applySlots)} />
        {plugin.enabled && <Action label={t('home:connectTo', { name: plugin.name })} press={() => startLogin(plugin)} />}
      </View>)}
      <QualitySettings hub={hub} />
    </ScrollView> : discovery ? <View className="flex-1 flex-row gap-5">
      {discovery.posterUrl && <Image source={{ uri: discovery.posterUrl }} resizeMode="contain" accessible={false}
        style={{ width: '26%', height: '100%' }} />}
      <ScrollView className="flex-1" contentContainerStyle={{ gap: 16, padding: 4 }}>
        <Text className="text-ink text-xl">{[discovery.cardServerName, discovery.year, t('library:metadataOnlyBadge')].filter(Boolean).join(' · ')}</Text>
        <Text className="text-secondary text-lg">{t('library:metadataOnlyNotice')}</Text>
        {!!discovery.overview && <Text className="text-ink text-xl">{discovery.overview}</Text>}
      </ScrollView>
    </View> : hub && movie ? <ScrollView contentContainerStyle={{ gap: 12, padding: 3 }}>
      <View className="flex-row flex-wrap gap-3">
        <Action label={movie.position ? `Resume playback · ${formatPlaybackTime(movie.position)}` : t('common:play')} preferred press={() => play(movie, movie.position)} />
        {movie.position > 0 && <Action label="Play from beginning" press={() => play(movie, 0)} />}
        {groupSlots.some(slot => slot.slotId === movie.slotId) && <Action label={t('library:syncPlay')} press={() => setGroupSlotId(movie.slotId)} />}
        {movie.favorite !== undefined && <Action label="Favorite" checked={movie.favorite}
          press={() => void run(() => hub.setFavorite(movie, !movie.favorite), setMovie)} />}
      </View>
      {movie.overview && <Text className="text-secondary text-lg">{movie.overview}</Text>}
      {movie.versions.length > 1 && <><Text className="text-ink text-xl">{t('library:version')}</Text>
        <View className="flex-row flex-wrap gap-2">{movie.versions.map(version => <Action key={version.id}
          label={version.position > 0 ? `${version.name} · ${formatPlaybackTime(version.position)}` : version.name} checked={version.id === movie.versionId}
          press={() => void run(() => hub.details(movie.id, version.id, movie.slotId), setMovie)} />)}</View></>}
      {!!alternatives && alternatives.playableSources.length > 1 && <View className="flex-row flex-wrap gap-2">{alternatives.playableSources.map(source => <Action
        key={`${source.slotId}:${source.itemId}`} label={source.serverName} checked={source.slotId === movie.slotId}
        press={() => void run(() => hub.details(source.itemId, undefined, source.slotId), setMovie)} />)}</View>}
    </ScrollView> : hub && series ? <View className="flex-1 gap-3">
      {series.alternatives && series.alternatives.playableSources.length > 1 && <View className="flex-row flex-wrap gap-2">
        {series.alternatives.playableSources.map(source => <Action key={`${source.slotId}:${source.itemId}`} label={source.serverName}
          checked={source.slotId === series.detail.slotId} press={() => open({ key: series.alternatives!.key, id: source.itemId,
            slotId: source.slotId, kind: 'series', title: series.detail.title, merged: series.alternatives })} />)}
      </View>}
      <ScrollView horizontal contentContainerStyle={{ gap: 10, padding: 2 }} style={{ maxHeight: 55 }}>
        {series.detail.seasons.map(season => <Action key={season.id} label={season.name} checked={season.id === series.seasonId}
          press={() => void run(() => hub.seasonEpisodes(series.detail.id, season.id, series.detail.slotId), episodes => setSeries({ ...series, seasonId: season.id, episodes }))} />)}
      </ScrollView>
      <FlashList data={series.episodes} keyExtractor={entry => entry.id} renderItem={({ item }) => <View className="p-1"><Action
        label={`${item.episodeNumber ? `${item.episodeNumber}. ` : ''}${item.title}`} press={() => open({ key: item.id, id: item.id,
          kind: 'episode', title: item.title, slotId: series.detail.slotId })} /></View>} />
    </View> : hub && <>
      <View className="flex-row flex-wrap gap-3">
        <Action label={t('library:allMovies')} checked={shelf === 'movie'} press={() => changeShelf('movie')} />
        <Action label={t('library:shows')} checked={shelf === 'series'} press={() => changeShelf('series')} />
        {!!sourceSlot && <Action label={t('library:continueWatching')} checked={shelf === 'resume'} press={() => changeShelf('resume')} />}
        {!!sourceSlot && <Action label={t('library:nextUp')} checked={shelf === 'next'} press={() => changeShelf('next')} />}
        {photoSlots.length > 0 && <Action label={t('player:photos')} press={() => setPhotosOpen(true)} />}
        {groupSlots.map(slot => <Action key={slot.slotId} label={t('library:syncPlay') + (groupSlots.length > 1 ? ' · ' +
          [slot.serverName, slot.username].filter(Boolean).join(' · ') : '')} press={() => setGroupSlotId(slot.slotId)} />)}
        {liveSlots.length > 0 && <Action label={t('library:liveTv')} press={() => setLiveOpen(true)} />}
        {musicSlots.length > 0 && <Action ref={musicButton} label={t('library:music')} press={() => setMusicOpen(true)} />}
        {readerSlots.length > 0 && <Action label="Books" press={() => setBooksOpen(true)} />}
      </View>
      {(shelf === 'movie' || shelf === 'series') && <TextInput accessibilityLabel={t('library:search')} value={search} onChangeText={setSearch}
        className="bg-stage text-ink rounded-lg px-4 py-2 text-xl" onSubmitEditing={() => {
          if (query !== search.trim()) { focus.current = null; setCatalog(undefined); setQuery(search.trim()); }
        }} />}
      <FlashList data={catalog?.entries ?? []} numColumns={4} drawDistance={480} keyExtractor={entry => entry.key}
        ListEmptyComponent={catalog ? <Text className="text-secondary text-lg">{t('library:empty')}</Text> : undefined}
        ListFooterComponent={catalog?.next != null ? <Action label={t('library:loadMore')} press={() => {
          const slot = shelf === 'next' || shelf === 'resume' ? sourceSlot?.slotId : scope;
          void run(() => load(hub, shelf, slot ?? '', query, catalog.next!), page => setCatalog({ ...page,
            entries: [...new Map([...catalog.entries, ...page.entries].map(entry => [entry.key, entry])).values()] }));
        }} /> : undefined}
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
          <Text className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
        </Pressable>} />
    </>}
  </View>);
}

function ApproveDeviceCode({ approve }: { approve(code: string): Promise<void> }) {
  const t = useMessages();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [result, setResult] = useState<'library:deviceSignInApproved' | 'library:deviceSignInInvalid' | 'library:requestError'>();
  const pending = useRef(false);
  async function submit() {
    if (pending.current) return;
    if (!/^\d{6}$/.test(code)) { setResult('library:deviceSignInInvalid'); return; }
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
    <Action label={t(open ? 'common:close' : 'library:approveDeviceSignIn')} press={() => setOpen(!open)} />
    {open && <>
      <TextInput className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
        accessibilityLabel={t('library:deviceSignInCode')} placeholder={t('library:deviceSignInCode')}
        value={code} keyboardType="numeric" maxLength={6} returnKeyType="go" submitBehavior="blurAndSubmit"
        onChangeText={value => { setCode(value); setResult(undefined); }} onSubmitEditing={() => void submit()} />
      <Action label={t('library:approveDeviceSignIn')} press={() => void submit()} />
      {result && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(result)}</Text>}
    </>}
  </View>;
}
