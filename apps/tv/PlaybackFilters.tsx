import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
import { useMemo, useRef, useState, useEffect } from 'react';
import { Text } from './LocalizedText';
import { ScrollView, View, type PressableInstance } from 'react-native';
import { Modal } from './LocalizedModal';
import { nativeFilterTarget, type FilterTarget } from '@mediamanager/host-core/playback-filters';
import { usePlaybackFilters } from '@mediamanager/app-state/playback-filters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';
import { openFilterCatalog } from './playback-filter-catalog';
import { Action } from './Action';

export function PlaybackFilters({ revision, kinds, dispatch, interact, onOpen }: {
  revision: number; kinds: PlaybackFilterKind[]; dispatch(revision: number, request: string): Promise<string>;
  interact(): void; onOpen(open: boolean): void;
}) {
  const target = useMemo(() => nativeFilterTarget(kinds, request => dispatch(revision, request)), [revision, kinds.join('/'), dispatch]);
  const [opened, setOpened] = useState(false), [visible, setVisible] = useState(false);
  const trigger = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  useEffect(() => () => { if (visible) onOpen(false); }, [onOpen, visible]);
  const close = () => { setVisible(false); onOpen(false); interact(); requestAnimationFrame(() => trigger.current?.requestTVFocus?.()); };
  return <>
    <Action ref={trigger} overlay label={localText('library:filterPlugin')} press={() => { interact(); setOpened(true); setVisible(true); onOpen(true); }} onFocus={interact} />
    {opened && <Settings target={target} visible={visible} close={close} />}
  </>;
}

function Settings({ target, visible, close }: { target: FilterTarget; visible: boolean; close(): void }) {
  const s = usePlaybackFilters(target, openFilterCatalog);
  return <Modal visible={visible} transparent onRequestClose={close}>
    <View className="flex-1 justify-center items-center bg-black/70">
      <ScrollView className="bg-black p-6" contentContainerStyle={{ gap: 8 }}>
        <Text accessibilityRole="header" className="text-osd text-xl">{localText('library:filterPlugin')}</Text>
        <Action preferred overlay label="Back" press={close} />
        <Action overlay label={localText('player:filtersOff')} checked={!s.provider} disabled={s.busy} press={() => s.changeProvider('')} />
        {s.providers.map(p => <Action key={p.id} overlay label={pluginLabel(p)} checked={s.provider === p.id}
          disabled={s.busy} press={() => s.changeProvider(p.id)} />)}
        {target.kinds.map(kind => {
          const plans = s.plans.filter(p => p.operation.kind === kind);
          const group = plans[0] && pluginLabel({ name: plans[0].group, localizedNames: plans[0].localizedGroups });
          return !!group && <View key={kind}>
            <Text className="text-osd">{group}</Text>
            <Action overlay label={group + ' · ' + localText('common:off')} checked={!s.selected[kind]} disabled={s.busy} press={() => s.choose(kind, '')} />
            {plans.map(p => <Action key={p.id} overlay label={pluginLabel(p)} checked={p.id === s.selected[kind]?.id}
              disabled={s.busy} press={() => s.choose(kind, p.id)} />)}
          </View>;
        })}
        {s.selected.resample && <Text className="text-osd">{s.mixing ? localText('player:mixing') : localText('player:waitingMix')}</Text>}
        {s.error && <Text accessibilityRole="alert" className="text-osd">{s.error}</Text>}
      </ScrollView>
    </View>
  </Modal>;
}
