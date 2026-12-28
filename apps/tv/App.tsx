import { useDeviceFormats, useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import { formatMeasurement, formatNumber } from '@mediamanager/i18n';
import { tvDesignTokens as tv } from '@mediamanager/design-tokens';
import "./global.css";
import { FlashList, type ListRenderItemInfo } from "@shopify/flash-list";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from './LocalizedText';
import {
  AppState, BackHandler, Image, Platform, Pressable, ScrollView, StyleSheet, TextInput, TVEventControl, TVFocusGuideView, useWindowDimensions, View, type ViewProps,
} from "react-native";
import { TVPhotoLightbox } from "./TVPhotoLightbox";
import { initializeTVNetwork } from './tv-network';
import { TVProxySettings } from './TVProxySettings';
import { Action, LibraryHeading } from "./Action";
import { VideoPlayer, supportsVideo } from "./VideoPlayer";
import { ServerLibrary } from "./ServerLibrary";
import { CachedFileExists, cacheMedia, cacheVersion, listMedia, removeCachedMedia, type CacheProgress } from "./media-cache";
import { adjacentMedia, MediaAddressError, televisionStream, type CachedMedia, type CachedVersion, type MediaKind } from "./media-files";

type Screen = { kind: "library" } | { kind: "server-library" } | { kind: "add" } | { kind: "detail"; item: CachedMedia }
  | { kind: "manage" } | { kind: "confirm"; version: CachedVersion; from: 'manage' | 'library' }
  | { kind: "stream"; item: CachedMedia } | { kind: "notices"; text: string };
const keyForItem = (item: CachedMedia) => item.uri;
const AndroidGrid = Platform.OS === "android" ? requireNativeView<ViewProps & { count: number; columns: number }>("TVGridFocus") : null;
const AndroidThumbnail = Platform.OS === "android" ? requireNativeView<ViewProps & { source?: string }>("TVThumbnail") : null;
const nativeNotices = requireOptionalNativeModule<{ thirdPartyNotices?(): string }>("TVPlayback");
const styles = StyleSheet.create({
  libraryHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingBottom: 16 },
  tile: { margin: 12, padding: 6 },
  focusedTile: { outlineColor: tv.focusRingColor, outlineWidth: tv.focusRingWidth, outlineOffset: 4, borderRadius: 12, transform: [{ scale: 1.035 }] },
  posterSize: { width: "100%", aspectRatio: 16 / 9 },
  posterSurface: { backgroundColor: "#121212", borderRadius: 12 },
  errorText: { color: "#ffd2cf", backgroundColor: "#3a1212", borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
});

function Thumbnail({ uri }: { uri?: string }) {
  if (AndroidThumbnail) return <AndroidThumbnail source={uri} style={styles.posterSize} />;
  return <Image source={uri ? { uri } : undefined} resizeMode="cover" fadeDuration={0} style={[styles.posterSize, styles.posterSurface]} />;
}

function MediaGrid({ items, kind, returnTo, open, manage }: {
  items: CachedMedia[]; kind: MediaKind; returnTo: string | null; open: (item: CachedMedia) => void;
  manage: (item: CachedMedia) => void;
}) {
  const index = Math.max(0, items.findIndex(item => item.uri === returnTo));
  // Android requests focus whenever a recycled cell becomes preferred.
  // Consume the initial request once so scrolling back keeps the D-pad column.
  const [focusPending, setFocusPending] = useState(true);
  const preferred = focusPending ? items[index]?.uri : undefined;
  const tile = useCallback(({ item, target, index: cellIndex }: ListRenderItemInfo<CachedMedia>) => {
    const cell = target === "Cell";
    return <Pressable accessibilityRole="imagebutton" accessibilityLabel={item.name} focusable={cell}
      nativeID={AndroidGrid && cell ? "tv-grid-item-" + cellIndex : undefined}
      scrollSnapAlign={Platform.OS === "android" && cell ? "center" : undefined}
      hasTVPreferredFocus={cell && item.uri === preferred} onPress={() => open(item)}
      onFocus={Platform.OS === "android" && cell && item.uri === preferred ? () => setFocusPending(false) : undefined}
      onLongPress={() => manage(item)}
      style={({ focused }) => [styles.tile, focused && styles.focusedTile]}>
      {kind === "photo" ? <Thumbnail uri={cell ? item.uri : undefined} />
        : <View style={[styles.posterSize, styles.posterSurface]} className="justify-end p-3">
          <Text className="text-secondary text-lg">{item.name.split(".").at(-1)?.toUpperCase()}</Text>
        </View>}
      <Text numberOfLines={1} className="pt-2 text-ink text-lg font-medium">{item.name}</Text>
    </Pressable>;
  }, [kind, open, preferred, manage]);
  const list = <FlashList data={items} renderItem={tile} keyExtractor={keyForItem}
    snapToAlignment={Platform.OS === "android" ? "item" : undefined}
    scrollAnimationDuration={Platform.OS === "android" ? 180 : undefined}
    scrollAnimationEasing={Platform.OS === "android" ? "ease-out" : undefined}
    numColumns={4} initialScrollIndex={index} drawDistance={480} />;
  return AndroidGrid ? <AndroidGrid count={items.length} columns={4} style={{ flex: 1 }}>{list}</AndroidGrid> : list;
}

export function App() {
  const direction = useInterfaceDirection();
  const [network, ready] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => { void initializeTVNetwork().then(() => ready('ready'), () => ready('failed')); }, []);
  return <View style={{ flex: 1, direction }}>
    {network === 'ready' ? <Television /> : network === 'failed' &&
      <ScrollView contentContainerStyle={{ padding: 48 }}><TVProxySettings recover={() => ready('ready')} /></ScrollView>}
  </View>;
}

function Television() {
  const t = useMessages();
  const { collator, formatLocale } = useDeviceFormats();
  const { width, height } = useWindowDimensions();
  const insets = { paddingHorizontal: width * 68 / 1920, paddingVertical: height * 48 / 1080 };
  const [screen, setScreen] = useState<Screen>({ kind: "server-library" });
  const noticesFrom = useRef<'library' | 'server-library'>('library');
  function notices(from: 'library' | 'server-library') {
    noticesFrom.current = from;
    let text = "";
    try { text = nativeNotices?.thirdPartyNotices?.() ?? ""; } catch { text = ""; }
    setScreen({ kind: "notices", text });
  }
  const [kind, setKind] = useState<MediaKind>("photo");
  const [items, setItems] = useState<CachedMedia[]>([]);
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [duplicate, showDuplicate] = useState<CachedMedia>();
  const [progress, setProgress] = useState<CacheProgress>();
  const saving = !!progress;
  const percent = progress && progress.total > 0 ? Math.min(99, Math.floor(100 * progress.bytes / progress.total)) : undefined;
  const received = progress ? t('player:cacheSize', { size: formatNumber(progress.bytes, formatLocale) }) : "";
  const returning = useRef<Record<MediaKind, string | null>>({ photo: null, video: null });
  const download = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    try {
      setItems(listMedia(kind, collator));
      setError("");
    } catch {
      setItems([]);
      setError(t('player:cacheUnavailable'));
    }
  }, [kind, t, collator]);
  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener("change", state => { if (state === "active") refresh(); });
    return () => subscription.remove();
  }, [refresh]);
  useEffect(() => () => {
    download.current?.abort();
    download.current = null;
  }, []);

  const back = useCallback(() => {
    download.current?.abort();
    download.current = null;
    setAddress("");
    setProgress(undefined);
    showDuplicate(undefined);
    setError("");
    setScreen({ kind: screen.kind === 'notices' ? noticesFrom.current : screen.kind === 'confirm' ? screen.from : 'library' });
  }, [screen]);
  useEffect(() => {
    if (screen.kind === "server-library") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (screen.kind === 'library') setScreen({ kind: 'server-library' });
      else if (screen.kind === 'stream') setScreen({ kind: 'add' });
      else back();
      return true;
    });
    if (Platform.OS === "ios" && Platform.isTV) TVEventControl.enableTVMenuKey();
    return () => {
      subscription.remove();
      if (Platform.OS === "ios" && Platform.isTV) TVEventControl.disableTVMenuKey();
    };
  }, [back, screen.kind]);
  const open = useCallback((item: CachedMedia) => {
    returning.current[kind] = item.uri;
    setError("");
    setScreen({ kind: "detail", item });
  }, [kind]);
  const manage = useCallback((item: CachedMedia) => {
    returning.current[kind] = item.uri;
    try {
      const version = cacheVersion(kind, item.uri);
      if (!version) { refresh(); setError(t('player:cacheChanged')); return; }
      setError("");
      setScreen({ kind: 'confirm', version, from: screen.kind === 'manage' ? 'manage' : 'library' });
    } catch { setError(t('player:cacheUnavailable')); }
  }, [kind, refresh, screen.kind, t]);
  function remove(version: CachedVersion) {
    try {
      if (!removeCachedMedia(version)) {
        back(); refresh();
        setError(t('player:cacheChanged'));
        return;
      }
      returning.current[kind] = adjacentMedia(items, version.uri) ?? null;
      back();
      refresh();
      if (!returning.current[kind]) setScreen({ kind: 'library' });
    } catch { setError(t('player:cacheDeleteFailed')); }
  }
  const save = async () => {
    if (download.current) return;
    const transfer = new AbortController();
    download.current = transfer;
    setProgress({ bytes: 0, total: -1 });
    showDuplicate(undefined);
    setError("");
    try {
      const uri = await cacheMedia(address, kind, transfer.signal, value => {
        if (download.current === transfer) setProgress(value);
      });
      if (download.current !== transfer || !uri) return;
      returning.current[kind] = uri;
      setAddress("");
      refresh();
      back();
    } catch (reason) {
      if (download.current !== transfer) return;
      if (reason instanceof CachedFileExists) {
        refresh();
        try { showDuplicate(listMedia(kind).find(item => item.uri === reason.uri)); } catch { setError(t('player:cacheUnavailable')); return; }
      }
      setError(reason instanceof CachedFileExists || reason instanceof MediaAddressError ? reason.message : t('player:downloadFailed'));
    } finally {
      if (download.current === transfer) { download.current = null; setProgress(undefined); }
    }
  };

  const playStream = () => {
    const trimmed = address.trim();
    if (!trimmed) { setError(t('player:invalidAddress')); return; }
    const item = televisionStream(trimmed);
    if (!item) { setError(t('player:requireHttps')); return; }
    setError("");
    setAddress("");
    setScreen({ kind: "stream", item });
  };

  if (screen.kind === "server-library") return <ServerLibrary insets={insets} close={back} notices={() => notices('server-library')} />;
  if (screen.kind === "confirm") return <View style={insets} className="flex-1 bg-canvas justify-center gap-5">
    <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t('player:cacheConfirm')}</Text>
    <Text numberOfLines={3} className="text-ink text-2xl">{screen.version.name}</Text>
    <Text className="text-secondary text-lg">{t('player:cacheSize', { size: formatNumber(screen.version.size, formatLocale) })}</Text>
    {error ? <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text> : null}
    <View className="flex-row gap-4">
      <Action label={t('common:cancel')} preferred press={back} />
      <Action label={t('common:delete')} press={() => remove(screen.version)} />
    </View>
  </View>;
  if (screen.kind === "stream") return <VideoPlayer key={screen.item.uri} item={screen.item} close={() => setScreen({ kind: "add" })} insets={insets} />;
  if (screen.kind === "detail" && kind === "video") return <VideoPlayer key={screen.item.uri} item={screen.item} close={back} insets={insets} />;
  if (screen.kind === "detail") {
    const slides = items.map(({ uri, name }) => ({ key: uri, id: uri, title: name,
      photo: { kind: "photo" as const, id: uri, title: name, imageUrl: uri } }));
    return <TVPhotoLightbox feed={{ slides, wrap: true }} first={screen.item.uri} close={key => {
      returning.current.photo = key; back();
    }} />;
  }
  if (screen.kind === "notices") return <View className="flex-1 bg-canvas gap-4" style={insets}>
    <LibraryHeading title={t('player:thirdPartyNotices')} back={back} preferred />
    <ScrollView className="flex-1">
      <Text className="text-secondary text-base">{screen.text || t('player:licensesUnavailable')}</Text>
    </ScrollView>
  </View>;
  if (screen.kind === "add") return <View className="flex-1 bg-canvas justify-center gap-5" style={insets}>
    <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t(kind === 'photo' ? 'player:addPhoto' : 'player:addVideo')}</Text>
    <Text className="text-secondary text-lg">{kind === "photo" ? t('player:photoAddressHint') : t('player:videoAddressHint')}</Text>
    <TextInput value={address} onChangeText={value => { setAddress(value); setError(""); showDuplicate(undefined); }} accessibilityLabel={kind === "photo" ? t('player:photoAddress') : t('player:videoAddress')} placeholder="https://"
      autoCapitalize="none" autoCorrect={false} keyboardType="url" editable={!saving} onSubmitEditing={save}
      className="text-ink text-xl rounded-lg px-4 py-3 bg-stage" placeholderTextColor="#a1a1a6" />
    {error ? <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text> : null}
    <View className="flex-row flex-wrap gap-4">
      {duplicate && <Action label={t('player:openExisting')} preferred press={() => { open(duplicate); showDuplicate(undefined); }} />}
      {saving ? <Text accessibilityRole="progressbar" accessibilityLabel={t('player:downloading')}
        accessibilityValue={percent === undefined ? { text: received } : { min: 0, max: 100, now: percent }}
        className="text-secondary text-lg">{t('player:downloading')} {percent === undefined ? '' : formatMeasurement(percent / 100, formatLocale, 0, 'percent') + ' · '}{received}</Text> : <>
        <Action label={t(kind === 'photo' ? 'player:savePhoto' : 'player:saveVideo')} press={save} />
        {kind === "video" && supportsVideo && <Action label={t('home:playStream')} icon="play" press={playStream} />}
      </>}
      <Action label={t('common:cancel')} preferred={saving} press={back} />
    </View>
  </View>;
  const managing = screen.kind === 'manage';
  return <View className="flex-1 bg-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={styles.libraryHeader}>
      <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{kind === "photo" ? t('player:photos') : t('player:videos')}</Text>
      {managing ? <Action label={t('common:done')} press={back} preferred={!items.length} /> :
      <View className="flex-row flex-wrap justify-end gap-3" style={{ flexShrink: 1 }}>
        {supportsVideo ? <Action label={kind === "photo" ? t('player:videos') : t('player:photos')} press={() => {
          setItems([]); setAddress(""); setError(""); setKind(kind === "photo" ? "video" : "photo");
        }} /> : null}
        <Action label={t(kind === 'photo' ? 'player:addPhoto' : 'player:addVideo')} preferred={!items.length} press={() => { setError(""); showDuplicate(undefined); setScreen({ kind: "add" }); }} />
        <Action label={t('player:thirdPartyNotices')} press={() => notices('library')} />
        <Action label={t('library:library')} press={() => setScreen({ kind: "server-library" })} />
        {!!items.length && <Action label={t('player:manageCache')} press={() => { setError(""); setScreen({ kind: "manage" }); }} />}
      </View>}
    </TVFocusGuideView>
    {error ? <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text> : null}
    <Text className="text-secondary text-lg">{t(managing ? 'player:cacheSelect' : 'player:cacheEviction')}</Text>
    {!!items.length && <MediaGrid key={kind + screen.kind} items={items} kind={kind} returnTo={returning.current[kind]}
      open={managing ? manage : open} manage={manage} />}
  </View>;
}
