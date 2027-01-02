import { useMessages } from '@mediamanager/i18n/react';
import type { localizeConnectionGuide } from '@mediamanager/plugin-sdk';
import type { RefObject } from 'react';
import { View } from 'react-native';
import type { FocusButton } from './LocalizedModal';
import { leaveConnectionStep, type ConnectionForm } from '@mediamanager/app-state/connection-form';
import { createLibraryDeviceId, type openLibrary } from './library';
import { Text } from './LocalizedText';
import { Action } from './Action';
import { FormScroll } from './FormScroll';
import { PluginFields, TVStatusGroup } from './PluginFields';

export type GuidePosition = { topic?: string; step: number; previous?: string };

export function guideBack(reading: GuidePosition) {
  return reading.topic ? { step: 0, previous: reading.topic } : undefined;
}

export function connectionReturnLabel(flow: ConnectionForm, t: ReturnType<typeof useMessages>) {
  if (flow.form?.busy) return t('common:cancel');
  if (flow.back) return flow.back.label;
  const page = flow.form?.page;
  return t(page?.pollIntervalMs ? 'common:close' : page?.submitLabel ? 'common:cancel' : 'common:done');
}

export function ConnectionDescription({ flow, light }: { flow: ConnectionForm; light?: boolean }) {
  const { identity, blocks, form } = flow;
  const secondary = light ? 'text-admin-secondary text-lg' : 'text-secondary text-xl';
  const warning = light ? 'text-admin-ink text-lg' : 'text-ink text-xl';
  return <>
    {identity && <Text className={secondary}>{[identity.label, identity.text].filter(Boolean).join(' · ')}</Text>}
    {blocks ? blocks.map((block, index) =>
      <Text key={index} className={block.kind === 'warning' ? warning : secondary}
        accessibilityLiveRegion={block.kind === 'warning' ? 'assertive' : undefined}>
        {block.label ? block.label + '\n' + block.text : block.text}
      </Text>) : !!form?.page?.description && <Text className={secondary}>{form.page.description}</Text>}
  </>;
}

export function ConnectionGuide({ flow, light, guide, reading, readGuide, hub, pluginId, locale, slot, revision, returnTopic }: {
  flow?: ConnectionForm;
  returnTopic?: RefObject<FocusButton | null>;
  slot?: { address?: string; deviceId: string; slotId: string }; revision?: string;
  hub?: Awaited<ReturnType<typeof openLibrary>> | null; pluginId?: string; locale: string;
  light?: boolean; guide: ReturnType<typeof localizeConnectionGuide>; reading: GuidePosition;
  readGuide(next?: GuidePosition): void;
}) {
  const t = useMessages();
  const topic = guide.topics.find(row => row.id === reading.topic);
  const instruction = topic?.steps[reading.step];
  if (flow?.form) {
    const { page, busy, error, values, issue } = flow.form;
    return <FormScroll key={page?.revision ?? 'pending'}>
      {(busy || error) && <Text accessibilityLiveRegion={error ? 'assertive' : 'polite'}
        className={light ? 'text-admin-ink text-xl' : 'text-ink text-xl'}>{t(error ?? 'library:loading')}</Text>}
      {page && <TVStatusGroup light={light}>
        <ConnectionDescription flow={flow} light={light} />
      </TVStatusGroup>}
      {flow.choices ? flow.choices.map((choice, index) => <Action key={index} light={light} label={choice.label}
        icon={choice.hint?.icon} description={choice.hint?.description} primary={choice.hint?.primary}
        disabled={busy} press={() => flow.submit(choice.values)} />) : page && flow.inputs && <PluginFields light={light} scope={'guide-' + page.revision} schema={flow.inputs} locale={locale}
        busy={busy} values={values} change={flow.change} validation={{ issue }} />}
      {page?.details && <TVStatusGroup light={light}>
        <Text selectable className={light ? 'text-admin-secondary text-lg' : 'text-secondary text-lg'}>
          {page.details.label + '\n' + page.details.text}
        </Text>
      </TVStatusGroup>}
      {!!issue && <Text accessibilityLiveRegion="assertive" className={light ? 'text-admin-ink text-lg' : 'text-ink text-lg'}>{issue.message}</Text>}
      {!flow.choices && page?.submitLabel && <Action primary light={light} label={page.submitLabel} disabled={busy} press={() => flow.submit()} />}
      <Action light={light} label={connectionReturnLabel(flow, t)} press={() => leaveConnectionStep(flow)} />
    </FormScroll>;
  }
  return <FormScroll key={JSON.stringify(reading)}>
    {topic && instruction ? <>
      {topic.action && flow && pluginId && hub && slot?.address && revision && !reading.step && <Action preferred primary light={light} label={topic.action.label}
        press={() => flow.begin(hub, { pluginId, guideTopic: topic.id, address: slot.address!,
          id: createLibraryDeviceId(), deviceId: slot.deviceId, admin: { slotId: slot.slotId, revision } })} />}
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
        {reading.step + 1 < topic.steps.length && <Action light={light}
          preferred={!!reading.step || !(topic.action && flow && pluginId && hub && slot?.address && revision)} primary
          label={topic.details?.at === reading.step + 1 ? topic.details.label : t('home:next')}
          press={() => readGuide({ ...reading, step: reading.step + 1 })} />}
        <Action light={light} label={t('admin:back', { name: guide.title })} press={() => readGuide(guideBack(reading))} />
      </View>
    </> : guide.topics.map((row, index) => <Action light={light} key={row.id} label={row.title}
      ref={row.id === reading.previous ? returnTopic : undefined}
      preferred={reading.previous ? row.id === reading.previous : index === 0} press={() => readGuide({ topic: row.id, step: 0 })} />)}
    <Action light={light} label={t('common:done')} preferred={!!topic && reading.step === topic.steps.length - 1} press={() => readGuide()} />
  </FormScroll>;
}
