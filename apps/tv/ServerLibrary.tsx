import { useDeviceSignIn } from '@mediamanager/app-state/device-sign-in';
import { FlashList } from '@shopify/flash-list';
import { formatPlaybackTime, i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, LibraryStream, MergedCatalogEntry, RegisteredSourcePluginInfo } from '@mediamanager/app-state/library';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { isUiFieldVisible, resolveSchemaText, type SourceCatalogEntry, type SourcePluginFieldValues, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentRef, type Ref } from 'react';
import { AppState, BackHandler, findNodeHandle, Image, Platform, Pressable, ScrollView, Text, TextInput, TVEventControl, TVFocusGuideView, View } from 'react-native';
import { nativeDirectVideoProfiles } from '../tauri/playback/library-profiles';
import { Action } from './Action';
import { createLibraryDeviceId, openLibrary } from './library';
import { VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';
import { LiveTv } from './LiveTv';
import { PhotoLibrary } from './PhotoLibrary';
import { MusicLibrary } from './MusicLibrary';
import { SyncPlay } from './SyncPlay';
import { LibraryAdmin } from './LibraryAdmin';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type TextInputHandle = ComponentRef<typeof TextInput>;
type Inset = { paddingHorizontal: number; paddingVertical: number };
type Shelf = 'movie' | 'series' | 'resume' | 'next';
type Card = { key: string; id: string; title: string; kind: 'movie' | 'series' | 'episode'; slotId?: string; poster?: string; merged?: MergedCatalogEntry };
type Catalog = { entries: Card[]; next: number | null };
type Series = { detail: LibrarySeries; episodes: readonly LibraryEpisode[]; seasonId?: string; alternatives?: MergedCatalogEntry };
type Run = { movie: LibraryMovie; stream: LibraryStream; network: NetworkPlayback; seen?: PlaybackState;
  readTracks?: Parameters<NetworkPlayback['observe']>[1]; reportedAt: number; running: Promise<unknown>; stopped: boolean; started: boolean };

function card(entry: SourceCatalogEntry, kind: Card['kind'], slotId?: string): Card {
  return { key: `${slotId ?? ''}:${entry.id}`, id: entry.id, title: entry.title, kind, slotId, poster: entry.posterUrl };
}

function ConnectionField({ field, plugin, value, change, inputRef, submit, last }: {
  field: UiSchemaField; plugin: RegisteredSourcePluginInfo; value: string | number | boolean | undefined;
  change: (value: string | number | boolean) => void;
  inputRef: Ref<TextInputHandle>; submit(): void; last: boolean;
}) {
  const label = resolveSchemaText(plugin.uiSchema, field.labelKey, field.label, i18n.resolvedLanguage ?? 'en-US');
  if (field.kind === 'switch') {
    const enabled = value === true;
    return <Action label={label} checked={enabled} press={() => change(!enabled)} />;
  }
  if (field.options?.length) return <View className="gap-2">
    <Text className="text-ink text-lg">{label}</Text>
    <View className="flex-row flex-wrap gap-2">{field.options.map(option => <Action key={`${option.value}`} label={option.label}
      checked={option.value === value} press={() => change(option.value)} />)}</View>
  </View>;
  return <View className="gap-1">
    <Text className="text-ink text-lg">{label}</Text>
    <TextInput ref={inputRef} className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
      accessibilityLabel={label} value={value === undefined ? '' : String(value)} autoCapitalize="none" autoCorrect={false}
      secureTextEntry={field.kind === 'secret'} keyboardType={field.format === 'url' ? 'url' : field.kind === 'number' ? 'numeric' : 'default'}
      returnKeyType={last ? 'go' : 'next'} submitBehavior={last ? 'blurAndSubmit' : 'submit'} onSubmitEditing={submit}
      onChangeText={value => change(field.kind === 'number' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value)} />
  </View>;
}

export function ServerLibrary({ insets, close }: { insets: Inset; close(): void }) {
  const t = useMessages();
  const [hub, setHub] = useState<Hub>();
  const [plugins, setPlugins] = useState<RegisteredSourcePluginInfo[]>([]);
  const [slots, setSlots] = useState<ConnectionSlot[]>([]);
  const [scope, setScope] = useState('');
  const [shelf, setShelf] = useState<Shelf>('movie');
  const [catalog, setCatalog] = useState<Catalog>();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState(false);
  const [groupSlotId, setGroupSlotId] = useState<string>();
  const [adminSlotId, setAdminSlotId] = useState<string>();
  const [destinations, setDestinations] = useState<Awaited<ReturnType<Hub['watchSyncDestinations']>>>([]);
  const [login, setLogin] = useState<RegisteredSourcePluginInfo>();
  const [values, setValues] = useState<SourcePluginFieldValues>({});
  const [series, setSeries] = useState<Series>();
  const [movie, setMovie] = useState<LibraryMovie>();
  const [alternatives, setAlternatives] = useState<MergedCatalogEntry>();
  const [player, setPlayer] = useState<Run>();
  const [photosOpen, setPhotosOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const deviceSignIn = useDeviceSignIn();
  const mounted = useRef(false), operation = useRef(false), focus = useRef<string | null>(null);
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
  const inputFields = loginFields.filter(field => field.kind !== 'switch' && !field.options?.length);
  const originSlots = slots.filter(slot => slot.playable && !slot.isApiKeyAdmin);
  const groupSlots = originSlots.filter(slot => slot.enabled && slot.capabilities.includes('syncPlay'));
  const groupSlot = groupSlots.find(slot => slot.slotId === groupSlotId);
  const sourceSlot = originSlots.find(slot => slot.slotId === scope) ?? originSlots[0];
  const photoSlots = originSlots.filter(slot => slot.capabilities.includes('photos'));
  const liveSlots = originSlots.filter(slot => slot.capabilities.includes('liveTvDvr'));
  const musicSlots = originSlots.filter(slot => slot.capabilities.includes('music'));
  const adminSlot = slots.find(slot => slot.slotId === adminSlotId && slot.capabilities.includes('declarativeAdmin'));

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
    operation.current = true;
    setError(''); setBusy(true);
    try { const result = await work(); if (mounted.current) apply(result); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      if (mounted.current) setError(t(code === 'unauthorized' ? 'library:loginError'
        : code === 'device-sign-in-expired' ? 'library:deviceSignInExpired'
        : code === 'device-sign-in-unavailable' ? 'library:deviceSignInUnavailable' : 'library:requestError'));
    } finally { operation.current = false; if (mounted.current) setBusy(false); }
  }

  useEffect(() => {
    mounted.current = true;
    void run(async () => {
      const target = await openLibrary();
      const [registered, saved, watch] = await Promise.all([target.listPlugins(), target.listSlots(), target.watchSyncDestinations()]);
      return { target, registered, saved, watch };
    }, ({ target, registered, saved, watch }) => {
      setHub(target); setPlugins(registered); setSlots(saved.slots); setScope(saved.activeSlotId ?? ''); setDestinations(watch);
      setSources(saved.slots.every(slot => slot.isApiKeyAdmin));
      if (saved.slots.length === 1 && saved.slots[0]?.isApiKeyAdmin) setAdminSlotId(saved.slots[0].slotId);
    });
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void openLibrary().then(target => target.flushWatchQueue()).catch(() => undefined);
    });
    return () => { mounted.current = false; subscription.remove(); };
  }, []);

  useEffect(() => {
    if (!hub || !slots.length || movie || series || sources || photosOpen || liveOpen || musicOpen) return;
    let active = true;
    const slot = shelf === 'next' || shelf === 'resume' ? sourceSlot?.slotId : scope;
    load(hub, shelf, slot ?? '', query, 0).then(page => { if (active) setCatalog(page); }, () => {
      if (active) setError(t('library:requestError'));
    });
    return () => { active = false; };
  }, [hub, slots, shelf, scope, query, sources, movie, series, photosOpen, sourceSlot?.slotId, t]);

  function refreshSlots(target: Hub) {
    return Promise.all([target.listSlots(), target.listPlugins(), target.watchSyncDestinations()]);
  }

  function applySlots([saved, registered, watch]: Awaited<ReturnType<typeof refreshSlots>>) {
    setSlots(saved.slots); setPlugins(registered); setDestinations(watch);
    if (scope && !saved.slots.some(slot => slot.slotId === scope && slot.playable)) setScope(saved.activeSlotId ?? '');
  }

  function open(entry: Card) {
    if (!hub) return;
    focus.current = entry.key;
    void run(async () => {
      let target = entry;
      if (entry.merged?.metadataOnlyFallback) {
        const [matched] = await hub.resolvePlayableSources(entry.merged);
        if (!matched) throw new Error('unsupported');
        target = { ...entry, id: matched.itemId, slotId: matched.slotId };
      }
      if (target.kind !== 'series') return { movie: await hub.details(target.id, undefined, target.slotId) };
      const detail = await hub.seriesSeasons(target.id, target.slotId), seasonId = detail.seasons[0]?.id;
      return { series: { detail, seasonId, episodes: await hub.seasonEpisodes(detail.id, seasonId, target.slotId), alternatives: entry.merged } };
    }, result => {
      if (result.movie) { setMovie(result.movie); setAlternatives(entry.merged); }
      if (result.series) setSeries(result.series);
    });
  }

  function report(target: Hub, session: Run, event: 'start' | 'progress' | 'stop', state: PlaybackState) {
    const previous = session.running;
    session.running = previous.catch(() => undefined).then(async () => {
      const tracks = await session.readTracks?.().catch(() => undefined);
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

  function play(target: LibraryMovie, position: number) {
    if (!hub) return;
    void run(async () => {
      const stream = await hub.prepare(target.id, position, ['application/vnd.apple.mpegurl'], true, {
        mediaSourceId: target.versionId, slotId: target.slotId, directVideoProfiles: nativeDirectVideoProfiles, watchItem: target,
      });
      const session: Run = { movie: target, stream, reportedAt: 0, running: Promise.resolve(), started: false, stopped: false,
        network: { stream, position,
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
    else if (sources) { if (slots.length) setSources(false); else close(); }
    else if (movie) { setMovie(undefined); setAlternatives(undefined); }
    else if (series) setSeries(undefined);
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
    if (next === shelf && query === '') return;
    focus.current = null; setCatalog(undefined); setSearch(''); setQuery(''); setShelf(next);
  };
  const signIn = (withCode = false) => {
    if (!hub || !login) return;
    if (!withCode && loginFields.some(field => field.required && (values[field.id] === undefined || values[field.id] === ''))) {
      setError('Fill in the required fields.'); return;
    }
    device.current ??= createLibraryDeviceId();
    const request = { pluginId: login.id, deviceId: device.current, values };
    void run(async () => {
      const connected = withCode ? await deviceSignIn.connect(hub, request) : await hub.connectSlot(request);
      if (!connected) return;
      if (connected.playable) await hub.selectSlot(connected.slotId);
      return { connected, saved: await refreshSlots(hub) };
    }, result => {
      if (!result) return;
      const { connected, saved } = result;
      applySlots(saved); setScope(connected.playable ? connected.slotId : ''); setLogin(undefined); setValues({}); setSources(false); device.current = null;
      if (connected.isApiKeyAdmin) { setAdminSlotId(connected.slotId); setSources(true); }
    });
  };
  const startLogin = (plugin: RegisteredSourcePluginInfo) => {
    const fields = plugin.uiSchema?.sections.flatMap(section => section.fields) ?? [];
    setValues(Object.fromEntries(fields.flatMap(field => ['string', 'number', 'boolean'].includes(typeof field.defaultValue)
      ? [[field.id, field.defaultValue as string | number | boolean]] : [])));
    device.current = null; setLogin(plugin);
  };

  if (groupSlot && hub) return <SyncPlay key={groupSlot.slotId} slot={groupSlot} hub={hub} insets={insets}
    seed={movie?.slotId === groupSlot.slotId ? movie : undefined} close={() => setGroupSlotId(undefined)} />;
  if (adminSlot && hub) return <LibraryAdmin key={adminSlot.slotId} slot={adminSlot} hub={hub} insets={insets}
    close={() => setAdminSlotId(undefined)} />;
  if (player) return <VideoPlayer key={player.stream.id} item={{ uri: player.stream.url, name: player.movie.title }}
    insets={insets} close={stopPlayback} network={player.network} />;
  if (musicOpen && hub && musicSlots.length) return <MusicLibrary hub={hub} slots={musicSlots} insets={insets}
    currentSlot={sourceSlot?.slotId} close={() => setMusicOpen(false)} />;
  if (liveOpen && hub && liveSlots.length) return <LiveTv hub={hub} slots={liveSlots} insets={insets}
    currentSlot={sourceSlot?.slotId} close={() => setLiveOpen(false)} />;
  if (photosOpen && hub && photoSlots.length) return <PhotoLibrary hub={hub} slots={photoSlots} insets={insets}
    currentSlot={sourceSlot?.slotId} close={() => setPhotosOpen(false)} />;

  const heading = login?.name ?? (sources ? t('library:sources') : movie?.title ?? series?.detail.title ?? t('library:library'));
  const visibleError = error && <Text accessibilityRole="alert" className="text-lg text-red-200">{error}</Text>;
  const challenge = deviceSignIn.challenge;
  return <View className="flex-1 gap-4 bg-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', gap: 12, justifyContent: 'space-between', alignItems: 'center' }}>
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>{heading}</Text>
      {hub && !sources && !movie && !series && <Action label={t('library:sources')} press={() => setSources(true)} />}
      <Action label={t('common:close')} preferred={!!login && !challenge}
        nextFocusDown={login && !challenge ? formEntry : undefined} press={backAction} />
    </TVFocusGuideView>
    {visibleError}
    {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {challenge ? <View className="items-start gap-3">
      <Text accessibilityLiveRegion="polite" className="text-ink" style={{ fontSize: 48, fontWeight: '600',
        letterSpacing: 7.68, fontVariant: ['tabular-nums'], writingDirection: 'ltr' }}>{challenge.code}</Text>
      <Text className="text-ink text-xl">{challenge.verificationUrl ? t('library:deviceSignInOnline', { address: challenge.verificationUrl })
        : t('library:deviceSignInLocal')}</Text>
      <Text className="text-secondary text-lg">{t('library:deviceSignInPending')}</Text>
      <Action label={t('common:cancel')} preferred press={deviceSignIn.cancel} />
    </View> : hub && login ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, padding: 3 }}>
      {loginFields.map(field => {
        const next = inputFields[inputFields.indexOf(field) + 1];
        return <ConnectionField key={field.id} field={field} plugin={login} value={values[field.id]}
          change={value => setValues(prev => ({ ...prev, [field.id]: value }))} last={!next}
          inputRef={input => { if (input) credentials.current.set(field.id, input); else credentials.current.delete(field.id); }}
          submit={() => { if (next) credentials.current.get(next.id)?.focus(); else signIn(); }} />;
      })}
      <View className="flex-row gap-2">
        <Action label={t('library:signIn')} press={() => signIn()} />
        {login.capabilities.includes('deviceSignIn') && <Action label={t('library:deviceSignIn')} press={() => signIn(true)} />}
      </View>
    </ScrollView> : hub && sources ? <ScrollView contentContainerStyle={{ gap: 14, padding: 3 }}>
      {Platform.OS === 'ios' && <Text className="text-secondary text-lg">Apple TV may clear the library database when storage runs low.</Text>}
      {slots.map((slot, index) => <View key={slot.slotId} className="gap-2 rounded-lg bg-stage p-3">
        <Text className="text-ink text-xl">{slot.serverName}{slot.username ? ` · ${slot.username}` : ''}</Text>
        <View className="flex-row flex-wrap gap-2">
          {slot.playable && <Action label={t('library:activeSource')} checked={scope === slot.slotId}
            press={() => void run(() => hub.selectSlot(slot.slotId), () => { setScope(slot.slotId); setCatalog(undefined); setSources(false); })} />}
          {index > 0 && <Action label={t('library:moveUp')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, -1); return refreshSlots(hub); }, applySlots)} />}
          {index < slots.length - 1 && <Action label={t('library:moveDown')} press={() => void run(async () => { await hub.moveSlot(slot.slotId, 1); return refreshSlots(hub); }, applySlots)} />}
          {slot.capabilities.includes('declarativeAdmin') && <Action label="Manage server" press={() => setAdminSlotId(slot.slotId)} />}
          <Action label={t('library:removeSource')} press={() => void run(async () => { await hub.removeSlot(slot.slotId); return refreshSlots(hub); }, applySlots)} />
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
      {slots.filter(slot => !slot.isApiKeyAdmin).length > 1
        && <Action label={t('library:allSources')} press={() => { setScope(''); setCatalog(undefined); setSources(false); }} />}
      <Text className="text-ink text-xl">{t('library:addSource')}</Text>
      {plugins.map(plugin => <View key={plugin.id} className="flex-row gap-3">
        <Action label={plugin.name} checked={plugin.enabled} press={() => void run(async () => { await hub.setPluginEnabled(plugin.id, !plugin.enabled); return refreshSlots(hub); }, applySlots)} />
        {plugin.enabled && <Action label={`Sign in to ${plugin.name}`} press={() => startLogin(plugin)} />}
      </View>)}
    </ScrollView> : hub && movie ? <ScrollView contentContainerStyle={{ gap: 12, padding: 3 }}>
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
        {musicSlots.length > 0 && <Action label={t('library:music')} press={() => setMusicOpen(true)} />}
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
          hasTVPreferredFocus={target === 'Cell' && (focus.current ? focus.current === item.key : index === 0)} onPress={() => open(item)}
          className="m-1 rounded-xl p-2 border-2 border-transparent focus:border-white">
          <View className="bg-stage rounded-lg aspect-[16/9] overflow-hidden">{item.poster && target === 'Cell'
            && <Image source={{ uri: item.poster }} resizeMode="cover" style={{ width: '100%', height: '100%' }} />}</View>
          <Text className="text-ink text-lg pt-1" numberOfLines={1}>{item.title}</Text>
        </Pressable>} />
    </>}
  </View>;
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
