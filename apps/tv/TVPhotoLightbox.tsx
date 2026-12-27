import { inlineStep } from '@mediamanager/i18n';
import { usePhotoViewer, type PhotoFeed } from '@mediamanager/app-state/photos';
import { useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef } from 'react';
import { Text } from './LocalizedText';
import { AppState, Image, Pressable, ScrollView, StyleSheet, TVFocusGuideView, useTVEventHandler, useWindowDimensions, View } from 'react-native';
import { LayeredModal } from './LocalizedModal';
import { Action, NavigationAction } from './Action';

export function TVPhotoLightbox({ feed, first, close }: {
  feed: PhotoFeed; first: string; close(key: string, index: number): void;
}) {
  const layout = useInterfaceDirection();
  const t = useMessages(), viewer = usePhotoViewer(feed, first);
  const { slide, photo, index, broken, facts, details, chrome, playing } = viewer;
  const { width, height } = useWindowDimensions();
  const focused = useRef(false);
  const insets = { paddingHorizontal: width * 68 / 1920, paddingVertical: height * 48 / 1080 };
  function exit() { close(slide?.key ?? first, Math.max(0, index)); }
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') viewer.pause(); });
    return () => subscription.remove();
  }, []);
  useEffect(() => { if (!slide && !feed.loading) exit(); }, [slide?.key, feed.loading]);
  useTVEventHandler(event => {
    if (event.eventKeyAction != null && Number(event.eventKeyAction) === 0) return;
    if (event.eventType === 'playPause') {
      if (playing || viewer.next) viewer.togglePlayback();
      return;
    }
    if (!['left', 'right', 'up', 'down'].includes(event.eventType)) return;
    viewer.pause();
    if (!focused.current) return;
    if (event.eventType === 'left' || event.eventType === 'right') viewer.step(inlineStep(event.eventType === 'right', layout));
    else if (!chrome) viewer.toggleChrome();
  });
  return <LayeredModal onRequestClose={() => details ? viewer.toggleDetails() : exit()}>
    <View className="flex-1 bg-black">
      {photo && !broken && <Image key={slide?.key} source={{ uri: photo.imageUrl }} resizeMode="contain" fadeDuration={0}
        accessibilityLabel={photo.title} style={StyleSheet.absoluteFill}
        onLoad={({ nativeEvent }) => viewer.mark(false, nativeEvent.source?.width, nativeEvent.source?.height)}
        onError={() => viewer.mark(true)} />}
      <View className="flex-1 gap-3" style={insets}>
        {chrome && <TVFocusGuideView style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
          <NavigationAction label={t('player:backToPhotos')} preferred={!!feed.wrap} press={exit} />
          {viewer.reload && <Action label={t('player:photoReload')} press={viewer.reload} />}
          {viewer.previous && <Action label={t('player:previousPhoto')} press={() => viewer.step(-1)} />}
          {viewer.next && <Action label={t('player:nextPhoto')} press={() => viewer.step(1)} />}
          {(viewer.next || playing) && <Action label={t(playing ? 'player:photoStop' : 'player:photoSlideshow')} press={viewer.togglePlayback} />}
          {!!facts.length && <Action label={t('player:photoDetails')} press={viewer.toggleDetails} checked={details} />}
        </TVFocusGuideView>}
        <View className="flex-1 flex-row gap-3">
          <TVFocusGuideView trapFocusLeft trapFocusRight style={{ flex: 1 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t('player:photoControls')}
              hasTVPreferredFocus={!chrome || !feed.wrap} onFocus={() => { focused.current = true; }}
              onBlur={() => { focused.current = false; }} onPress={viewer.toggleChrome}
              style={({ focused }) => [{ flex: 1, alignItems: 'center', justifyContent: 'center' },
                chrome && focused && { outlineColor: '#ffffffa0', outlineOffset: -2, outlineWidth: 2, borderRadius: 12 }]}>
              {(broken || viewer.pending || viewer.waiting) && <Text accessibilityLiveRegion="polite" className="bg-black/80 text-osd px-3 py-1 text-xl">
                {t(broken ? 'player:photoUnavailable' : 'library:loading')}
              </Text>}
            </Pressable>
          </TVFocusGuideView>
          {details && !!facts.length && <ScrollView style={{ width: width * .32, flexGrow: 0, backgroundColor: '#141416ee', borderRadius: 16 }}
            contentContainerStyle={{ padding: 18, gap: 12 }}>
            <Text accessibilityRole="header" className="text-ink text-2xl">{t('player:photoDetails')}</Text>
            {facts.map(([label, value]) => <View key={label}>
              <Text className="text-secondary text-lg">{t(label)}</Text>
              <Text className="text-ink text-xl">{value}</Text>
            </View>)}
          </ScrollView>}
        </View>
        {viewer.failed && <View className="flex-row gap-3 items-center self-center bg-black/80">
          <Text accessibilityRole="alert" className="text-osd text-lg">{t('player:photoMoreFailed')}</Text>
          <Action label={t(feed.loading ? 'library:loading' : 'common:retry')} pending={feed.loading} press={viewer.retry} />
        </View>}
        {chrome && <View className="flex-row self-start items-center gap-3 bg-black/80 rounded-lg px-3 py-1">
          {viewer.sequence && <Text className="text-osd text-xl">{index + 1} / {feed.slides.length}{feed.loading || feed.more || feed.retry ? '+' : ''}</Text>}
          <Text accessibilityLiveRegion="polite" numberOfLines={1} className="shrink text-osd text-xl">{slide?.title}</Text>
        </View>}
      </View>
    </View>
  </LayeredModal>;
}
