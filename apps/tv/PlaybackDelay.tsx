import { useMessages } from '@mediamanager/i18n/react';
import { TextInput, View } from 'react-native';
import { Action } from './Action';
import { Text } from './LocalizedText';

type Step = { label: string; accessibilityLabel?: string; press?: () => void };

/** Leave the remote steps adjacent. Live editors can share their row, while
 * manual track changes have a separate Apply action alongside the field. */
export function PlaybackDelay({ label, value, change, decrease, increase, reset, apply, disabled, blur, error, nextFocusUp }: {
  label: string; value: string; change(text: string): void; decrease: Step; increase: Step; reset(): void;
  apply?: { submit(): void; disabled: boolean }; disabled?: boolean; blur?(): void; error?: string; nextFocusUp?: number;
}) {
  const t = useMessages();
  const field = <TextInput accessibilityLabel={label} value={value} onChangeText={change} onBlur={blur}
    onSubmitEditing={apply?.submit} autoCorrect={false} selectTextOnFocus returnKeyType="done"
    keyboardType={apply ? 'default' : 'numeric'} editable={!disabled} focusable={!disabled}
    style={{ minWidth: 140, fontVariant: ['tabular-nums'] }}
    className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl" />;
  function step(action: Step) {
    return <Action overlay tabularNums label={action.label} nextFocusUp={nextFocusUp}
      accessibilityLabel={action.accessibilityLabel ?? label + ' · ' + action.label}
      disabled={disabled || !action.press} press={() => action.press?.()} />;
  }
  return <View className="gap-2 py-2">
    <Text accessibilityRole="header" className="text-osd text-lg">{label}</Text>
    {apply && <View className="flex-row items-center gap-3">
      {field}
      <Action overlay label={t('common:apply')} disabled={apply.disabled} press={apply.submit} />
    </View>}
    <View className="flex-row flex-wrap items-center gap-3">
      {step(decrease)}
      {step(increase)}
      <Action overlay label={t('player:resetDelay')} accessibilityLabel={label + ' · ' + t('player:resetDelay')}
        disabled={disabled} nextFocusUp={nextFocusUp} press={reset} />
      {!apply && field}
    </View>
    {error && <Text accessibilityRole="alert" style={{ color: '#ffd2cf' }} className="text-lg">{error}</Text>}
  </View>;
}
