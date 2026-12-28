import type { ReceiverMessage, ReceiverPreview } from '@mediamanager/app-state/playback-receiver';
import { receiverPreviewLayout } from '@mediamanager/app-state/video';
import { useMessages } from '@mediamanager/i18n/react';
import type { ComponentType } from 'react';
import { TVFocusGuideView, TVTextScrollView, useWindowDimensions, View, type ScrollViewProps } from 'react-native';
import { TVCardArtwork } from './TVCard';
import { Action } from './Action';
import { Modal } from './LocalizedModal';
import { Text } from './LocalizedText';

const Body = TVTextScrollView as unknown as ComponentType<Pick<ScrollViewProps, 'children' | 'style' | 'accessibilityLabel'>>;

export function TVReceiverPreview({ preview }: { preview: ReceiverPreview }) {
  const t = useMessages();
  const { width, height } = useWindowDimensions();
  const card = preview.state === 'ready' ? preview.card : undefined;
  const layout = card && receiverPreviewLayout(card);
  return <View style={{ width: '88%', maxHeight: '65%', gap: 20, alignItems: 'center' }}>
    {card && layout ? <View style={{ flexDirection: 'row', flexShrink: 1, alignItems: 'center', gap: 32 }}>
      <TVCardArtwork card={card} shape={layout.shape} ratio={layout.ratio} width={Math.min(width * .32, height * .48 * layout.ratio)} />
      <Body key={card.id} style={{ flex: 1, maxHeight: height * .48 }} accessibilityLabel={layout.text}>
        <Text accessibilityRole="header" accessibilityLiveRegion="polite" lang={card.titleLanguage}
          className="text-ink text-3xl font-semibold">{layout.heading}</Text>
        {!!layout.subtitle && <Text className="text-ink text-xl" lang={card.titleLanguage}>{layout.subtitle}</Text>}
        {!!layout.facts && <Text className="text-secondary text-lg">{layout.facts}</Text>}
        {!!card.overview && <Text className="text-ink text-xl" style={{ marginTop: 16 }} lang={card.overviewLanguage}>{card.overview}</Text>}
      </Body>
    </View> : <Text className="text-ink text-xl" accessibilityLiveRegion="polite">
      {t(preview.state === 'loading' ? 'library:loading' : 'library:requestError')}
    </Text>}
    <View className="flex-row gap-4">
      {preview.state === 'failed' && <Action primary label={t('common:retry')} press={preview.retry} />}
      <Action preferred label={t('common:close')} press={preview.dismiss} />
    </View>
  </View>;
}

export function TVReceiverMessage({ message, server }: { message: ReceiverMessage; server: string }) {
  const t = useMessages();
  const heading = t('library:receiverMessage') + ' · ' + server;
  const content = <>
    {!!message.title && <Text className="text-ink text-2xl font-semibold">{message.title}</Text>}
    <Text className="text-ink text-xl">{message.text}</Text>
  </>;
  if (message.timed) return <View pointerEvents="none" accessibilityLiveRegion="polite"
    style={{ position: 'absolute', top: '7%', alignSelf: 'center', backgroundColor: '#141416ee',
      maxWidth: '70%', maxHeight: '40%', overflow: 'hidden', padding: 22, gap: 8, borderRadius: 16 }}>
    <Text className="text-secondary text-lg">{heading}</Text>
    {content}
  </View>;
  return <Modal transparent onRequestClose={message.dismiss}>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusLeft trapFocusRight trapFocusDown trapFocusUp
        style={{ backgroundColor: '#141416', width: '58%', maxHeight: '80%', padding: 28, gap: 16, borderRadius: 24 }}>
        <Text accessibilityRole="header" className="text-secondary text-xl">{heading}</Text>
        <Body accessibilityLabel={message.text} style={{ maxHeight: '60%' }}>{content}</Body>
        <Action preferred label={t('common:close')} press={message.dismiss} />
      </TVFocusGuideView>
    </View>
  </Modal>;
}
