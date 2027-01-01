import { formatNumber, inlineStep, message as localText, ruleTransferLabels } from '@mediamanager/i18n';
import { tvDesignTokens as tv } from '@mediamanager/design-tokens';
import { RuleFileError, SchemaFields, stepNumber, type FieldControls, type SchemaFieldsProps } from '@mediamanager/app-state/schema-fields';
import { filePayload, maxFileBytes, maxImageBytes, ruleFileLimit, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { toBase64 } from '@exodus/bytes/base64.js';
import { requireOptionalNativeModule } from 'expo';
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ComponentRef, type ComponentType, type RefObject } from 'react';
import { Text } from './LocalizedText';
import { Image, Platform, Pressable, ScrollView, TextInput, TVFocusGuideView, TVTextScrollView, useTVEventHandler, useWindowDimensions, View,
  type PressableInstance, type ScrollViewProps } from 'react-native';
import { Modal } from './LocalizedModal';
import { useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import { Action, actionListContent } from './Action';
import { ChoiceResults } from './ChoiceResults';
import { useFormInputFocus, useFormReview } from './FormScroll';
import { reviewHeight } from './input-viewport';

type NativeForm = {
  light?: boolean;
  inputRef?(id: string, input: ComponentRef<typeof TextInput> | null): void;
  submit?(id: string, value: string): void;
  endEditing?(id: string, value: string): void;
  nativeCredentials?: boolean;
  lastInput?: string;
};
type FocusTarget = RefObject<(PressableInstance & { requestTVFocus?(): void }) | null>;
const FormContext = createContext<NativeForm & { lastButton?: RefObject<FocusTarget | null> }>({});
const DialogFocus = createContext<{ ready: boolean; enter?: () => void; dialog?: boolean }>({ ready: true });

function useDialogFocus(preferred = false) {
  const { ready, enter } = useContext(DialogFocus);
  return { preferred: ready && preferred, focusable: !enter || preferred, onFocus: preferred ? enter : undefined };
}
const ink = (light?: boolean) => light ? 'text-admin-ink text-xl' : 'text-ink text-xl';

async function savedRules(scope: string, field: UiSchemaField) {
  const key = await digestStringAsync(CryptoDigestAlgorithm.SHA256, JSON.stringify([scope, field.id]));
  return new File(Paths.cache, key + (field.ruleFormat === 'regex' ? '.txt' : '.json'));
}

const appleTV = Platform.OS === 'ios' && Platform.isTV;
type TransferResult = { status: 'uploaded'; text: string } | { status: 'failed'; message: string }
  | { status: 'downloaded' | 'restore' | 'cancelled' };

const transferModule = appleTV ? requireOptionalNativeModule<{
  transfer(id: string, format: 'image' | 'file' | 'regex' | 'json', text: string | null, recover: boolean, labels: Record<string, string>): Promise<TransferResult>;
  cancel(id: string): void;
}>('TVRuleFiles') : null;
export const canImportRules = !!transferModule || (Platform.OS === 'android' && typeof File.pickFileAsync === 'function');
export const canExportRules = !!transferModule || (Platform.OS === 'android' && typeof Directory.pickDirectoryAsync === 'function');

async function transferOnTV(field: UiSchemaField, text: string | null, recover: boolean, signal?: AbortSignal) {
  if (signal?.aborted) return;
  const native = transferModule;
  const image = field.attachment === 'image';
  const file = field.attachment === 'file';
  const failure = file ? localText('fields:fileInvalid', { formats: field.extensions!.join(', '), size: formatNumber(field.maxBytes ?? maxFileBytes) })
    : image ? localText('fields:imageImportFailed') : localText('player:rulesTransfer');
  if (!native) throw new RuleFileError(failure);
  const id = randomUUID();
  const cancel = () => native.cancel(id);
  signal?.addEventListener('abort', cancel);
  try {
    const format = field.attachment ?? (field.ruleFormat === 'regex' ? 'regex' : 'json');
    const labels = file ? { ...ruleTransferLabels(), importTitle: field.label, uploadRules: field.label,
      file: failure, size: failure, utf8: failure, extensions: field.extensions!.join(','), maxBytes: String(field.maxBytes ?? maxFileBytes) }
      : image ? { ...ruleTransferLabels(), importTitle: field.label, uploadRules: field.label,
      file: localText('fields:imageFile'), size: localText('fields:imageInvalid'), utf8: localText('fields:imageInvalid') }
      : ruleTransferLabels();
    const result = await native.transfer(id, format, text, recover, labels);
    if (signal?.aborted) return;
    if (result.status === 'failed') throw new RuleFileError(result.message);
    return result;
  } catch (error) {
    if (!signal?.aborted) throw error instanceof RuleFileError ? error : new RuleFileError(failure);
  } finally { signal?.removeEventListener('abort', cancel); }
}

type ChoiceProps = ComponentProps<FieldControls['Choices']> & {
  search?: { keywords: ReadonlyMap<string, string>; panelHint?: string };
};
const StatusScroll = TVTextScrollView as unknown as ComponentType<Pick<ScrollViewProps,
  'children' | 'style' | 'contentContainerStyle' | 'nestedScrollEnabled' | 'focusable'> & { onFocus(): void; onBlur(): void }>;
const controls = {
  Picture: ({ label, source, loaded, failed }) => <Image accessible accessibilityLabel={label} source={{ uri: source }}
    resizeMode="contain" resizeMethod="resize" style={{ width: '100%', height: 212, borderRadius: 10 }}
    onError={failed} onLoad={loaded} />,
  async importAttachment(field, signal) {
    if (appleTV) {
      const result = await transferOnTV(field, null, false, signal);
      if (result?.status === 'uploaded') return result.text;
      return;
    }
    const image = field.attachment === 'image', limit = image ? maxImageBytes : field.maxBytes ?? maxFileBytes;
    const pick = await File.pickFileAsync({ mimeTypes: image ? ['image/jpeg', 'image/png'] : ['*/*'] });
    if (pick.canceled || signal.aborted) return;
    const file = pick.result;
    if (!file.exists || file.size > limit) throw new Error('size');
    let bytes: Uint8Array;
    if (file.size > 0) bytes = await file.bytes();
    else {
      const handle = file.open(FileMode.ReadOnly);
      try { bytes = await handle.readBytes(limit + 1); }
      finally { handle.close(); }
    }
    if (bytes.length > limit) throw new Error('size');
    if (!signal.aborted) return image ? toBase64(bytes) : filePayload(file.name, toBase64(bytes));
  },
  Group: function Group({ label, children }) {
    const { light } = useContext(FormContext);
    return <View className="gap-2">{label && <Text accessibilityRole="header" className={ink(light)}>{label}</Text>}{children}</View>;
  },
  StatusGroup: function StatusGroup({ children }) {
    const { light } = useContext(FormContext);
    const { focusable } = useDialogFocus();
    const { height } = useWindowDimensions();
    const [focused, setFocused] = useState(false);
    const form = useFormReview(focused, !!useContext(DialogFocus).dialog);
    // TVTextScrollView unconditionally sets isTVSelectable on its native
    // scroll view. Keep the same layout without that wrapper until Cancel
    // owns focus, including when a confirmation is opened again.
    const Review = focusable ? StatusScroll : ScrollView;
    // Keep the focus ring outside the native scroller. Android's arrow
    // navigation measures the child's bottom, but scroll range uses its
    // height. An inset child can keep consuming Down at the last line.
    return <View ref={form.row} collapsable={false}
      style={{ maxHeight: reviewHeight(height, form.height), borderRadius: 10, borderWidth: tv.focusRingWidth,
        borderColor: focused ? light ? '#1d1d1f' : tv.focusRingColor : 'transparent' }}>
      <Review nestedScrollEnabled focusable={focusable} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={{ flexGrow: 0, borderRadius: 8 }} contentContainerStyle={{ padding: 8, gap: 12 }}>{children}</Review>
    </View>;
  },
  Notice: function Notice({ label, text, error }) {
    const { light } = useContext(FormContext);
    return <View className="gap-1">{label && <Text className={ink(light)}>{label}</Text>}
      <Text accessibilityRole={error ? 'alert' : undefined} accessibilityLiveRegion="polite" selectable
        className={light ? 'text-admin-secondary text-lg' : 'text-secondary text-lg'}>{text}</Text></View>;
  },
  Button: function Button({ press, refreshing, disabled, ...props }) {
    const { light, lastButton } = useContext(FormContext);
    const ref = useRef<PressableInstance>(null);
    const focus = useDialogFocus(props.preferred);
    // Replace the previously focused Cancel view when a listing becomes available.
    // Cancelling a confirmation reconciles live state. Disabling the native
    // button during that read would move Android focus back to the header.
    return <Action key={appleTV && props.preferred ? 'preferred' : 'regular'} ref={ref} light={light}
      disabled={disabled && !refreshing} pending={refreshing} {...props} {...focus} press={() => {
      if (lastButton) lastButton.current = ref;
      press();
    }} />;
  },
  Switch: function Switch(props) { return <Action light={useContext(FormContext).light} toggle {...props} />; },
  Choices: function Choices(props: ChoiceProps) {
    const { label, selected, choices, disabled } = props;
    const focus = useDialogFocus(props.preferred);
    const searchable = choices.length >= 10 || choices.some(row => row.keywords);
    const { light } = useContext(FormContext), t = useMessages();
    const [draft, setDraft] = useState<readonly string[]>();
    const trigger = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
    const selectedButton = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
    const enabled = choices.filter(item => !item.disabled);
    const initial = enabled.find(item => selected.includes(item.value)) ?? enabled[0];
    const summary = choices.filter(item => selected.includes(item.value)).map(item => item.label).join(', ');
    const restoring = useRef(false);
    const [dismissed, setDismissed] = useState(true);
    // A tvOS modal has its own focus environment. Fabric's requestTVFocus
    // looks for the app root, which is not an ancestor of the modal window.
    // Offer exactly the saved choice until UIKit enters the list.
    const [entering, setEntering] = useState(false);
    const enteringChoice = entering && !!initial;
    function close() {
      restoring.current = true;
      setDraft(undefined);
    }
    useEffect(() => {
      // A choice can reopen a decoder or reflow an entire book. Its trigger may still be disabled at dismissal.
      if (draft || disabled || !dismissed || !restoring.current) return;
      const frame = requestAnimationFrame(() => {
        restoring.current = false;
        trigger.current?.requestTVFocus?.();
      });
      return () => cancelAnimationFrame(frame);
    }, [draft, disabled, dismissed]);
    useEffect(() => { if (disabled) setDraft(undefined); }, [disabled]);
    function toggle(value: string) {
      if (!props.multiple) { close(); props.choose(value); return; }
      setDraft(current => current?.includes(value) ? current.filter(item => item !== value) : [...current ?? [], value]);
    }
    return <View className="gap-2">
      <Action ref={trigger} label={label + ' · ' + (summary || t('common:choose'))} light={light} {...focus}
        disabled={disabled || !initial} press={() => {
          restoring.current = false;
          if (appleTV) { setDismissed(false); setEntering(true); }
          setDraft(selected);
        }} />
      <Modal transparent visible={!!draft && !disabled} onRequestClose={close} onDismiss={() => setDismissed(true)}
        onShow={() => {
          if (appleTV) selectedButton.current?.requestTVFocus?.();
        }}>
        {draft && <View className="flex-1 justify-center items-center bg-black/70">
          <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
            style={{ maxHeight: '80%', width: '50%', backgroundColor: light ? '#fff' : '#141416', padding: 24, borderRadius: 16, gap: 12 }}>
            <Text accessibilityRole="header" className={light ? 'text-black text-2xl' : 'text-white text-2xl'}>{label}</Text>
            <ChoiceResults choices={choices} label={label} light={light} panelHint={props.search?.panelHint} searchFocusable={!enteringChoice}
              searchKeywords={props.search ? row => props.search?.keywords.get(row.value) ?? ''
                : searchable ? row => row.keywords ?? '' : undefined}>
              {(results, first, searching) => {
                const target = results.find(option => !option.disabled);
                return <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={actionListContent}>
                  {results.map(option => <Action key={option.value} ref={option === target || option === initial ? node => {
                    if (option === target) first.current = node;
                    if (option === initial) selectedButton.current = node;
                  } : undefined}
                    option label={option.label} light={light} multiple={props.multiple}
                    focusable={!enteringChoice || searching || option === initial}
                    onFocus={enteringChoice && option === initial ? () => setEntering(false) : undefined}
                    preferred={!searching && option.value === initial?.value} checked={draft.includes(option.value)} disabled={option.disabled}
                    press={() => toggle(option.value)} />)}
                </ScrollView>;
              }}
            </ChoiceResults>
            <View className="flex-row gap-4">
              <Action label={t('common:cancel')} light={light} focusable={!enteringChoice} press={close} />
              {props.multiple && <Action label={t('common:apply')} light={light} focusable={!enteringChoice} primary press={() => {
                if (props.multiple) { close(); props.choose(draft.filter(value => choices.some(item => item.value === value))); }
              }} />}
            </View>
          </TVFocusGuideView>
        </View>}
      </Modal>
    </View>;
  },
  Input: function Input({ field, label, value, disabled, change, multiline }) {
    const { light, inputRef, submit, endEditing, lastInput, nativeCredentials } = useContext(FormContext);
    const editor = useFormInputFocus();
    const [numericDraft, draft] = useState<string>();
    const id = field?.id, number = field?.kind === 'number';
    const advance = !!submit && !!id && !multiline;
    // Let Android's editor own a burst of hardware key events. A controlled
    // text echo from a previous render can otherwise clear the first keys.
    // The form scope remounts these inputs when switching accounts.
    const nativeText = Platform.OS === 'android' && nativeCredentials && advance && !number;
    const [initialText] = useState(nativeText ? value : undefined);
    const t = useMessages();
    const adjust = (next: number | undefined) => { if (next !== undefined) { draft(undefined); change(String(next)); } };
    const lower = number ? stepNumber(field, value, -1) : undefined, higher = number ? stepNumber(field, value, 1) : undefined;
    return <View className="gap-1">
      <Text className={ink(light)}>{label}</Text>
      <TextInput ref={node => { editor.input.current = node; if (id) inputRef?.(id, node); }} accessibilityLabel={label}
        className={light ? 'bg-admin-card text-admin-ink border-2 border-secondary focus:border-admin-ink rounded-lg px-4 py-2 text-xl'
          : 'bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl'}
        defaultValue={initialText} value={nativeText ? undefined : number ? numericDraft ?? value : value}
        editable={!disabled} focusable={!disabled} multiline={multiline}
        autoCapitalize="none" autoCorrect={false} autoComplete={field?.autocomplete} secureTextEntry={field?.kind === 'secret'}
        keyboardType={number ? 'numeric' : field?.format === 'url' || field?.format === 'http-origins' ? 'url' : 'default'}
        style={field?.format === 'http-origins' ? { writingDirection: 'ltr', textAlign: 'left' } : undefined}
        returnKeyType={advance ? id === lastInput ? 'go' : 'next' : undefined}
        submitBehavior={advance ? id === lastInput ? 'blurAndSubmit' : 'submit' : undefined}
        onSubmitEditing={advance ? event => submit(id!, event.nativeEvent.text) : undefined}
        onEndEditing={id && endEditing ? event => endEditing(id, event.nativeEvent.text) : undefined}
        onChangeText={text => { if (number) draft(text); change(text); }}
        onFocus={editor.onFocus} onBlur={() => { draft(undefined); editor.onBlur(); }} />
      {number && <View className="flex-row gap-2">
        <Action light={light} label={t('admin:decrease', { name: label })} disabled={disabled || lower === undefined} press={() => adjust(lower)} />
        <Action light={light} label={t('admin:increase', { name: label })} disabled={disabled || higher === undefined} press={() => adjust(higher)} />
      </View>}
    </View>;
  },
  Dialog: function FieldDialog({ label, cancel, children, focusKey, alert }) {
    const { light, lastButton } = useContext(FormContext);
    const opener = useRef(lastButton?.current);
    // Android requests preferred focus only on a false-to-true transition.
    // A cached listing may arrive before the new modal owns the window.
    const [ready, setReady] = useState(false);
    // UIKit remembers Cancel while the directory loads. Offer only the preferred
    // action on entry, then allow normal navigation, including nested dismissals.
    const [entered, setEntered] = useState<string>();
    // Both remotes should enter confirmations on Cancel, even when the
    // preceding review is itself a focusable, scrollable set of cards.
    const enter = (appleTV || alert) && focusKey !== undefined && focusKey !== entered ? () => setEntered(focusKey) : undefined;
    useEffect(() => () => {
      requestAnimationFrame(() => opener.current?.current?.requestTVFocus?.());
    }, []);
    return <Modal transparent onRequestClose={cancel} onShow={() => setReady(true)}>
      <View className="flex-1 justify-center items-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={{ maxHeight: '85%', minWidth: '40%', maxWidth: '85%', backgroundColor: light ? '#fff' : '#1a1a1c', padding: 24, borderRadius: 16 }}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12, padding: 4 }}>
            <Text accessibilityRole="header" className={light ? 'text-black text-xl' : 'text-white text-xl'}>{label}</Text>
            <DialogFocus.Provider value={{ ready, enter, dialog: true }}>{children}</DialogFocus.Provider>
          </ScrollView>
        </TVFocusGuideView>
      </View>
    </Modal>;
  },
  async importRules(scope, field, signal) {
    let file: File;
    if (appleTV) {
      file = await savedRules(scope, field);
      const result = await transferOnTV(field, null, file.exists, signal);
      if (result?.status === 'uploaded') return result.text;
      if (result?.status !== 'restore') return;
    } else {
      const pick = await File.pickFileAsync({ mimeTypes: ['text/plain', 'application/json'] });
      if (pick.canceled || signal?.aborted) return;
      file = pick.result;
    }
    if (!file.exists || file.size > ruleFileLimit) throw new Error('file');
    let bytes: Uint8Array;
    if (file.size > 0) {
      // Some Android document providers offer a stream with a known size but no seekable handle.
      bytes = await file.bytes();
    } else {
      const handle = file.open(FileMode.ReadOnly);
      try { bytes = await handle.readBytes(ruleFileLimit + 1); }
      finally { handle.close(); }
    }
    if (bytes.length > ruleFileLimit) throw new Error('size');
    return new TextDecoder().decode(bytes);
  },
  async exportRules(_scope, field, text, signal) {
    if (text.length > ruleFileLimit || new TextEncoder().encode(text).length > ruleFileLimit) throw new Error('size');
    if (appleTV) {
      const result = await transferOnTV(field, text, false, signal);
      if (result?.status === 'downloaded') return localText('player:rulesExported');
      return;
    }
    let dir: Directory;
    try { dir = await Directory.pickDirectoryAsync(); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_PICKER_CANCELLED') return;
      throw error;
    }
    if (signal?.aborted) return;
    const regex = field.ruleFormat === 'regex';
    const file = dir.createFile('rules-' + Date.now() + (regex ? '.txt' : '.json'), regex ? 'text/plain' : 'application/json');
    await file.write(text);
    return localText('player:rulesExported');
  },
} satisfies FieldControls;

export const { importRules: importRuleFile, exportRules: exportRuleFile } = controls;

export const TVChoices = controls.Choices;

const rangeControls: FieldControls = {
  ...controls,
  Input: function Range(props) {
    const layout = useInterfaceDirection();
    const { field, label, value, change, disabled } = props;
    const focused = useRef(false);
    function adjust(direction: -1 | 1) {
      if (!field || disabled) return;
      const next = stepNumber(field, value, direction);
      if (next !== undefined) change(String(next));
    }
    useTVEventHandler(event => {
      if (!focused.current || disabled || Number(event.eventKeyAction) === 0) return;
      if (['left', 'right', 'swipeLeft', 'swipeRight'].includes(event.eventType)) {
        adjust(inlineStep(event.eventType.toLowerCase().endsWith('right'), layout));
      }
    });
    if (field?.kind !== 'number' || field.min === undefined || field.max === undefined || !field.step || field.max <= field.min) {
      return <controls.Input {...props} />;
    }
    const progress = ((Number(value) - field.min) * 100 / (field.max - field.min) + '%') as `${number}%`;
    return <TVFocusGuideView trapFocusLeft trapFocusRight>
      <Pressable focusable={!disabled} disabled={disabled} accessibilityRole="adjustable" accessibilityLabel={label + ' · ' + value}
        accessibilityValue={{ min: field.min, max: field.max, now: Number(value) }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => adjust(nativeEvent.actionName === 'increment' ? 1 : -1)}
        onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; }}
        style={({ focused }) => ({ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, borderWidth: 3,
          borderColor: focused ? '#fff' : 'transparent', opacity: disabled ? 0.5 : 1 })}>
        <View className="flex-row justify-between items-center gap-6">
          <Text className="text-osd text-xl">{label}</Text>
          <Text className="text-osd text-xl" style={{ fontVariant: ['tabular-nums'] }}>{value}</Text>
        </View>
        <View style={{ backgroundColor: '#ffffff47', height: 8, marginVertical: 12, borderRadius: 4, justifyContent: 'center' }}>
          <View style={{ width: progress, height: 8, borderRadius: 4, backgroundColor: '#fff' }} />
          <View style={{ position: 'absolute', start: progress, marginStart: -9, width: 18, height: 18, borderRadius: 9, backgroundColor: '#fff' }} />
        </View>
      </Pressable>
    </TVFocusGuideView>;
  },
};

export function TVStatusGroup({ light, children }: ComponentProps<typeof controls.StatusGroup> & { light?: boolean }) {
  return <FormContext.Provider value={{ light }}><controls.StatusGroup>{children}</controls.StatusGroup></FormContext.Provider>;
}

export function PluginFields({ light, inputRef, lastInput, submit, endEditing, nativeCredentials, ranges, ...props }: SchemaFieldsProps & NativeForm & { ranges?: boolean }) {
  const lastButton = useRef<FocusTarget | null>(null);
  return <FormContext.Provider value={{ light, inputRef, lastInput, submit, endEditing, lastButton, nativeCredentials }}>
    <SchemaFields controls={ranges ? rangeControls : controls} {...props} />
  </FormContext.Provider>;
}
