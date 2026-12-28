import { useMessages } from '@mediamanager/i18n/react';
import type { localizeConnectionGuide } from '@mediamanager/plugin-sdk';
import { View } from 'react-native';
import { Text } from './LocalizedText';
import { Action } from './Action';
import { FormScroll } from './FormScroll';
import { TVStatusGroup } from './PluginFields';

export type GuidePosition = { topic?: string; step: number; previous?: string };

export function guideBack(reading: GuidePosition) {
  return reading.topic ? { step: 0, previous: reading.topic } : undefined;
}

export function ConnectionGuide({ light, guide, reading, readGuide }: {
  light?: boolean; guide: ReturnType<typeof localizeConnectionGuide>; reading: GuidePosition;
  readGuide(next?: GuidePosition): void;
}) {
  const t = useMessages();
  const topic = guide.topics.find(row => row.id === reading.topic);
  const instruction = topic?.steps[reading.step];
  return <FormScroll key={JSON.stringify(reading)}>
    {topic && instruction ? <>
      <Text accessibilityLiveRegion="polite" className={light ? 'text-admin-secondary text-lg' : 'text-secondary text-lg'}>
        {reading.step + 1} / {topic.steps.length}
      </Text>
      <TVStatusGroup light={light}>
        <Text className={light ? 'text-admin-ink text-xl' : 'text-ink text-xl'}>{instruction.text}</Text>
        {!!instruction.example && <Text className={light ? 'text-admin-secondary text-xl' : 'text-secondary text-xl'}
          style={{ writingDirection: 'ltr', textAlign: 'left' }}>{instruction.example}</Text>}
      </TVStatusGroup>
      <View className="flex-row flex-wrap gap-2">
        {reading.step > 0 && <Action light={light} label={t('home:previous')} press={() => readGuide({ ...reading, step: reading.step - 1 })} />}
        {reading.step + 1 < topic.steps.length && <Action light={light} preferred primary label={t('home:next')}
          press={() => readGuide({ ...reading, step: reading.step + 1 })} />}
        <Action light={light} label={t('admin:back', { name: guide.title })} press={() => readGuide(guideBack(reading))} />
      </View>
    </> : guide.topics.map((row, index) => <Action light={light} key={row.id} label={row.title}
      preferred={reading.previous ? row.id === reading.previous : index === 0} press={() => readGuide({ topic: row.id, step: 0 })} />)}
    <Action light={light} label={t('common:done')} preferred={!!topic && reading.step === topic.steps.length - 1} press={() => readGuide()} />
  </FormScroll>;
}
