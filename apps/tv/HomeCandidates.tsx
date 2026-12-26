import { useHomeCandidates, type HomeCandidateProps } from '@mediamanager/app-state/home-editor';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Action, actionListContent, RetryNotice } from './Action';
import { Modal, type FocusButton } from './LocalizedModal';
import { Text } from './LocalizedText';

export function HomeCandidates(props: HomeCandidateProps & { busy: boolean }) {
  const t = useMessages(), state = useHomeCandidates(props);
  const trigger = useRef<FocusButton>(null), target = useRef<FocusButton>(null), done = useRef<FocusButton>(null);
  const more = useRef<FocusButton>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [focusIndex, focus] = useState<number>();
  const names = state.names.map((name, i) => name || t('home:savedChoice') + ' ' + (i + 1));
  const summary = names.join(', ');
  const fallback = t(props.multiple ? 'catalog:any' : 'common:choose');
  const visible = state.open && !props.busy;
  useEffect(() => {
    if (!visible || state.failed) { focus(undefined); return; }
    if (focusIndex === undefined || state.pending) return;
    const frame = requestAnimationFrame(() => {
      // Only a completed page with no new choices should land on a footer.
      const button = focusIndex < state.entries.length ? target.current : more.current ?? done.current;
      button?.requestTVFocus?.();
      focus(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [visible, state.pending, state.failed, focusIndex, state.entries]);
  return <>
    <Action ref={trigger} label={props.label} description={summary || fallback}
      accessibilityLabel={props.label + ' · ' + (summary || fallback)} disabled={props.busy} press={state.toggle} />
    <Modal transparent visible={visible} returnFocus={trigger} onRequestClose={state.toggle}>
      {visible && <View className="flex-1 justify-center items-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={{ maxHeight: '80%', width: '56%', backgroundColor: '#141416', padding: 24, borderRadius: 16, gap: 12 }}>
          <Text accessibilityRole="header" className="text-ink text-2xl">{props.label}</Text>
          <View className="flex-row items-center gap-2">
            <TextInput ref={input} accessibilityLabel={t('library:search') + ' · ' + props.label} placeholder={t('catalog:searchPrompt')}
              focusable autoCorrect={false} autoCapitalize="none" returnKeyType="search" submitBehavior="blurAndSubmit"
              value={state.search} onChangeText={value => { focus(undefined); state.filter(value); }}
              onSubmitEditing={() => focus(0)}
              className="flex-1 bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl" />
            {!!state.search && <Action iconOnly icon="close" label={t('catalog:clearSearch')}
              press={() => { state.filter(''); input.current?.focus(); }} />}
          </View>
          <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={actionListContent} keyboardShouldPersistTaps="handled">
            {props.multiple && props.selected.map((value, i) => !state.entries.some(row => row.value === value) &&
              <Action key={value} option label={names[i]!} checked multiple press={() => state.remove(value)} />)}
            {state.entries.map((row, i) => <Action key={row.value} ref={i === focusIndex ? target : undefined}
              option preferred={i === focusIndex && !state.pending && !state.failed}
              label={row.label} checked={props.selected.includes(row.value)} multiple={props.multiple}
              press={() => state.pick(row)} />)}
            {state.failed ? <RetryNotice preferred error={t('library:requestError')} loading={state.pending}
              retry={() => { focus(state.entries.length); state.retry(); }} /> :
              state.pending ? <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text> :
                state.more ? <Action ref={more} label={t('home:more')} press={() => { focus(state.entries.length); state.next(); }} /> :
                  !state.entries.length && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('home:noResults')}</Text>}
          </ScrollView>
          <Action ref={done} label={t(props.multiple ? 'common:done' : 'common:cancel')} press={state.toggle} />
        </TVFocusGuideView>
      </View>}
    </Modal>
  </>;
}
