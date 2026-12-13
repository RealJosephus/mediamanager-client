import { useMessages } from '@mediamanager/i18n/react';
import "./global.css";
import { FlashList, type ListRenderItemInfo } from "@shopify/flash-list";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState, BackHandler, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, TVEventControl, TVFocusGuideView, useWindowDimensions, View, type ViewProps,
} from "react-native";
import { Action } from "./Action";
import { VideoPlayer, supportsVideo } from "./VideoPlayer";
import { ServerLibrary } from "./ServerLibrary";
import { cacheMedia, listMedia } from "./media-cache";
import type { CachedMedia, MediaKind } from "./media-files";

type Screen = { kind: "library" } | { kind: "server-library" } | { kind: "add" } | { kind: "detail"; item: CachedMedia } | { kind: "notices"; text: string };
const keyForItem = (item: CachedMedia) => item.uri;
const AndroidThumbnail = Platform.OS === "android" ? requireNativeView<ViewProps & { source?: string }>("TVThumbnail") : null;
const nativeNotices = requireOptionalNativeModule<{ thirdPartyNotices?(): string }>("TVPlayback");
const styles = StyleSheet.create({
  libraryHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingBottom: 16 },
  tile: { margin: 6, padding: 6 },
  focusedTile: { outlineColor: "#ffffff", outlineWidth: 2, outlineOffset: -2, borderRadius: 12, transform: [{ scale: 1.035 }] },
  posterSize: { width: "100%", aspectRatio: 16 / 9 },
  posterSurface: { backgroundColor: "#121212", borderRadius: 12 },
  lightbox: { position: "absolute", width: "100%", height: "100%" },
  errorText: { color: "#ffd2cf", backgroundColor: "#3a1212", borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
});

function Thumbnail({ uri }: { uri?: string }) {
  if (AndroidThumbnail) return <AndroidThumbnail source={uri} style={styles.posterSize} />;
  return <Image source={uri ? { uri } : undefined} resizeMode="cover" fadeDuration={0} style={[styles.posterSize, styles.posterSurface]} />;
}

function MediaGrid({ items, kind, returnTo, open }: {
  items: CachedMedia[]; kind: MediaKind; returnTo: string | null; open: (item: CachedMedia) => void;
}) {
  const index = Math.max(0, items.findIndex(item => item.uri === returnTo));
  const preferred = items[index]?.uri;
  const tile = useCallback(({ item, target }: ListRenderItemInfo<CachedMedia>) => {
    const cell = target === "Cell";
    return <Pressable accessibilityRole="imagebutton" accessibilityLabel={item.name} focusable={cell}
      scrollSnapAlign={Platform.OS === "android" && cell ? "center" : undefined}
      hasTVPreferredFocus={cell && item.uri === preferred} onPress={() => open(item)}
      style={({ focused }) => [styles.tile, focused && styles.focusedTile]}>
      {kind === "photo" ? <Thumbnail uri={cell ? item.uri : undefined} />
        : <View style={[styles.posterSize, styles.posterSurface]} className="justify-end p-3">
          <Text className="text-secondary text-lg">{item.name.split(".").at(-1)?.toUpperCase()}</Text>
        </View>}
      <Text numberOfLines={1} className="pt-2 text-ink text-lg font-medium">{item.name}</Text>
    </Pressable>;
  }, [kind, open, preferred]);
  return <FlashList data={items} renderItem={tile} keyExtractor={keyForItem}
    snapToAlignment={Platform.OS === "android" ? "item" : undefined}
    scrollAnimationDuration={Platform.OS === "android" ? 180 : undefined}
    scrollAnimationEasing={Platform.OS === "android" ? "ease-out" : undefined}
    numColumns={4} initialScrollIndex={index} drawDistance={480} />;
}

export function App() {
  const t = useMessages();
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
  const [saving, setSaving] = useState(false);
  const returning = useRef<Record<MediaKind, string | null>>({ photo: null, video: null });
  const download = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    try {
      setItems(listMedia(kind));
      setError("");
    } catch {
      setItems([]);
      setError(t('player:cacheUnavailable'));
    }
  }, [kind, t]);
  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener("change", state => { if (state === "active") refresh(); });
    return () => { subscription.remove(); download.current?.abort(); };
  }, [refresh]);

  const back = useCallback(() => {
    download.current?.abort();
    download.current = null;
    setSaving(false);
    setError("");
    setScreen({ kind: screen.kind === 'notices' ? noticesFrom.current : 'library' });
  }, [screen.kind]);
  useEffect(() => {
    if (screen.kind === "server-library") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (screen.kind === 'library') setScreen({ kind: 'server-library' });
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
  const save = async () => {
    if (download.current) return;
    const transfer = new AbortController();
    download.current = transfer;
    setSaving(true);
    setError("");
    try {
      const uri = await cacheMedia(address, kind, transfer.signal);
      if (download.current !== transfer || !uri) return;
      returning.current[kind] = uri;
      setAddress("");
      refresh();
      back();
    } catch (reason) {
      if (download.current === transfer) setError(reason instanceof Error ? reason.message : t('player:downloadFailed'));
    } finally {
      if (download.current === transfer) { download.current = null; setSaving(false); }
    }
  };

  if (screen.kind === "server-library") return <ServerLibrary insets={insets} close={back} notices={() => notices('server-library')} />;
  if (screen.kind === "detail" && kind === "video") return <VideoPlayer key={screen.item.uri} item={screen.item} close={back} insets={insets} />;
  if (screen.kind === "detail") {
    const photo = screen.item;
    const browse = items.length > 1 && items.some(item => item.uri === photo.uri);
    function step(direction: -1 | 1) {
      const current = items.findIndex(item => item.uri === returning.current.photo);
      if (current >= 0) open(items[(current + direction + items.length) % items.length]!);
    }
    return <View className="flex-1 bg-black">
      <Image key={photo.uri} source={{ uri: photo.uri }} accessibilityLabel={photo.name} resizeMode="contain"
        style={styles.lightbox} onError={() => {
          if (returning.current.photo === photo.uri) setError(t('player:photoUnavailable'));
        }} />
      <View pointerEvents="box-none" className="flex-1 items-start justify-between" style={insets}>
        <View className="flex-row gap-3">
          <Action label={t('player:backToPhotos')} press={back} preferred />
          {browse && <>
            <Action label={t('player:previousPhoto')} press={() => step(-1)} />
            <Action label={t('player:nextPhoto')} press={() => step(1)} />
          </>}
        </View>
        <Text className="text-ink text-xl bg-canvas px-3 py-1">{error || photo.name}</Text>
      </View>
    </View>;
  }
  if (screen.kind === "notices") return <View className="flex-1 bg-canvas gap-4" style={insets}>
    <View style={styles.libraryHeader}>
      <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t('player:thirdPartyNotices')}</Text>
      <Action label={t('common:close')} press={back} preferred />
    </View>
    <ScrollView className="flex-1">
      <Text className="text-secondary text-base">{screen.text || t('player:licensesUnavailable')}</Text>
    </ScrollView>
  </View>;
  if (screen.kind === "add") return <View className="flex-1 bg-canvas justify-center gap-5" style={insets}>
    <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{t(kind === 'photo' ? 'player:addPhoto' : 'player:addVideo')}</Text>
    <Text className="text-secondary text-lg">{kind === "photo" ? t('player:photoAddressHint') : t('player:videoAddressHint')}</Text>
    <TextInput value={address} onChangeText={setAddress} accessibilityLabel={kind === "photo" ? t('player:photoAddress') : t('player:videoAddress')} placeholder="https://"
      autoCapitalize="none" autoCorrect={false} keyboardType="url" editable={!saving} onSubmitEditing={save}
      className="text-ink text-xl rounded-lg px-4 py-3 bg-stage" placeholderTextColor="#a1a1a6" />
    {error ? <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text> : null}
    <View className="flex-row gap-4">
      {saving ? <Text className="text-secondary text-lg">{t('player:downloading')}</Text> : <Action label={t(kind === 'photo' ? 'player:savePhoto' : 'player:saveVideo')} press={save} />}
      <Action label={t('common:cancel')} preferred={saving} press={back} />
    </View>
  </View>;
  return <View className="flex-1 bg-canvas" style={insets}>
    <TVFocusGuideView autoFocus style={styles.libraryHeader}>
      <Text accessibilityRole="header" className="text-ink text-4xl font-semibold">{kind === "photo" ? t('player:photos') : t('player:videos')}</Text>
      <View className="flex-row gap-3">
        {supportsVideo ? <Action label={kind === "photo" ? t('player:videos') : t('player:photos')} press={() => {
          setItems([]); setAddress(""); setError(""); setKind(kind === "photo" ? "video" : "photo");
        }} /> : null}
        <Action label={t(kind === 'photo' ? 'player:addPhoto' : 'player:addVideo')} preferred={!items.length} press={() => { setError(""); setScreen({ kind: "add" }); }} />
        <Action label={t('player:thirdPartyNotices')} press={() => notices('library')} />
        <Action label={t('library:library')} press={() => setScreen({ kind: "server-library" })} />
      </View>
    </TVFocusGuideView>
    {error ? <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text> : null}
    {items.length
      ? <MediaGrid key={kind} items={items} kind={kind} returnTo={returning.current[kind]} open={open} />
      : <Text className="text-secondary text-lg">{t('player:cacheEviction')}</Text>}
  </View>;
}
