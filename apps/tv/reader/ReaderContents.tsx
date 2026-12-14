import type { Chapter } from '@mediamanager/app-state/reading';
import { useMessages } from '@mediamanager/i18n/react';
import { FlashList } from '@shopify/flash-list';
import { useState } from 'react';
import { Text } from '../LocalizedText';
import { TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal } from '../LocalizedModal';
import { Action } from '../Action';
import type { Location, ReaderGo } from './session';

export function ReaderContents({ chapters, location, close, go }: {
  chapters: Chapter[]; location: Location; close(): void; go(target: ReaderGo): void;
}) {
  const t = useMessages(), fixed = 'page' in location;
  const [text, setText] = useState(String(fixed ? location.page + 1 : Math.round(location.fraction * 100)));
  const [invalid, setInvalid] = useState(false);
  const title = t(fixed ? 'reader:jump' : 'reader:percent');
  function jump(input: string) {
    const value = Number(input);
    if (!input.trim() || !Number.isFinite(value) || (fixed ? !Number.isInteger(value) || value < 1 || value > location.count
      : value < 0 || value > 100)) { setInvalid(true); return; }
    go(fixed ? { kind: 'page', value: value - 1 } : { kind: 'fraction', value: value / 100 });
  }
  return <Modal transparent onRequestClose={close}>
    <View className="flex-1 bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={{ width: '56%', flex: 1, backgroundColor: '#141416', padding: 32, gap: 18 }}>
        <View className="flex-row justify-between items-center">
          <Text accessibilityRole="header" className="text-ink text-2xl">{t('library:readerContents')}</Text>
          <Action label={t('common:close')} press={close} />
        </View>
        <View className="flex-row items-center gap-3">
          <TextInput value={text} onChangeText={setText} keyboardType="numeric" selectTextOnFocus
            accessibilityLabel={title} onSubmitEditing={e => jump(e.nativeEvent.text)} returnKeyType="go"
            className="flex-1 text-ink border-2 border-secondary rounded-lg px-4 py-2 text-xl focus:border-white" />
          <Action label={title} press={() => jump(text)} preferred={!chapters.length} />
        </View>
        {invalid && <Text accessibilityRole="alert" className="text-ink text-lg">{t('reader:invalidPage')}</Text>}
        {chapters.length ? <FlashList data={chapters} keyExtractor={(_, index) => String(index)}
          renderItem={({ item, target, index }) => <View style={{ padding: 8, paddingStart: 8 + Math.min(item.depth ?? 0, 7) * 18 }}>
            <Action label={item.label} focusable={target === 'Cell'} preferred={target === 'Cell' && !index}
              option press={() => go({ kind: 'chapter', value: index })} />
          </View>} /> : <Text className="text-secondary text-lg">{t('reader:noBookmarks')}</Text>}
      </TVFocusGuideView>
    </View>
  </Modal>;
}
