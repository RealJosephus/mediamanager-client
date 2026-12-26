import type { ReceiverMessage } from '@mediamanager/app-state/playback-receiver';
import { useMessages } from '@mediamanager/i18n/react';
import type { ComponentType } from 'react';
import { TVFocusGuideView, TVTextScrollView, View, type ScrollViewProps } from 'react-native';
import { Action } from './Action';
import { Modal } from './LocalizedModal';
import { Text } from './LocalizedText';

const Body = TVTextScrollView as unknown as ComponentType<Pick<ScrollViewProps, 'children' | 'style' | 'accessibilityLabel'>>;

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
