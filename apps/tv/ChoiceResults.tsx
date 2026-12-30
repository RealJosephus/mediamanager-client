import { searchChoices } from '@mediamanager/app-state/choice-search';
import { useMessages } from '@mediamanager/i18n/react';
import { useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { TextInput, View } from 'react-native';
import { Action } from './Action';
import type { FocusButton } from './LocalizedModal';
import { Text } from './LocalizedText';

export function ChoiceResults<T extends { label: string; subtitle?: string }>({
  label, choices, searchKeywords, panelHint, light, overlay, searchFocusable = true, children,
}: {
  label: string;
  choices: readonly T[];
  searchKeywords?(option: T): string;
  searchFocusable?: boolean;
  panelHint?: string;
  light?: boolean;
  overlay?: boolean;
  children(results: readonly T[], first: { current: FocusButton | null }, searching: boolean): ReactNode;
}) {
  const t = useMessages(), [query, change] = useState('');
  const input = useRef<ComponentRef<typeof TextInput>>(null), first = useRef<FocusButton>(null);
  const clear = useRef<FocusButton>(null);
  const { results, searching } = searchChoices(choices, query, searchKeywords);
  const ink = light ? 'text-admin-ink text-lg' : overlay ? 'text-osd text-lg' : 'text-ink text-lg';
  return <>
    {!!panelHint && <Text className={ink}>{panelHint}</Text>}
    {searchKeywords && <View className="flex-row items-center gap-2">
      <TextInput ref={input} accessibilityLabel={t('library:search') + ' · ' + label} placeholder={t('library:search')}
        focusable={searchFocusable} autoCorrect={false} autoCapitalize="none" returnKeyType="search" value={query} onChangeText={change}
        submitBehavior="blurAndSubmit"
        onSubmitEditing={() => requestAnimationFrame(() => (first.current ?? clear.current)?.requestTVFocus?.())}
        className={light
          ? 'flex-1 bg-admin-card text-admin-ink border-2 border-secondary focus:border-admin-ink rounded-lg px-4 py-2 text-xl'
          : 'flex-1 bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl'} />
      {!!query && <Action ref={clear} light={light} overlay={overlay} iconOnly icon="close" label={t('catalog:clearSearch')}
        press={() => { change(''); input.current?.focus(); }} />}
    </View>}
    {searching && results.length === 0 && <Text accessibilityLiveRegion="polite" className={ink}>{t('home:noResults')}</Text>}
    {children(results, first, searching)}
  </>;
}
