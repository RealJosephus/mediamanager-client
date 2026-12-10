import { SchemaFields, type FieldControls, type SchemaFieldsProps } from '@mediamanager/app-state/schema-fields';
import { ruleFileLimit, type UiSchemaField } from '@mediamanager/plugin-sdk';
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { createContext, useContext, useState, type ComponentRef } from 'react';
import { Modal, Platform, Text, TextInput, TVFocusGuideView, View } from 'react-native';
import { Action } from './Action';

type NativeForm = {
  light?: boolean;
  inputRef?(id: string, input: ComponentRef<typeof TextInput> | null): void;
  submit?(id: string): void;
  lastInput?: string;
};
const FormContext = createContext<NativeForm>({});
const ink = (light?: boolean) => light ? 'text-admin-ink text-xl' : 'text-ink text-xl';

async function savedRules(scope: string, field: UiSchemaField) {
  const key = await digestStringAsync(CryptoDigestAlgorithm.SHA256, JSON.stringify([scope, field.id]));
  return new File(Paths.cache, key + (field.ruleFormat === 'regex' ? '.txt' : '.json'));
}

const controls: FieldControls = {
  Group: function Group({ label, children }) {
    const { light } = useContext(FormContext);
    return <View className="gap-2">{label && <Text accessibilityRole="header" className={ink(light)}>{label}</Text>}{children}</View>;
  },
  Notice: function Notice({ label, text, error }) {
    const { light } = useContext(FormContext);
    return <View className="gap-1">{label && <Text className={ink(light)}>{label}</Text>}
      <Text accessibilityRole={error ? 'alert' : undefined} accessibilityLiveRegion="polite" selectable
        className={light ? 'text-admin-secondary text-lg' : 'text-secondary text-lg'}>{text}</Text></View>;
  },
  Button: function Button(props) { return <Action light={useContext(FormContext).light} {...props} />; },
  Switch: function Switch(props) { return <Action light={useContext(FormContext).light} toggle {...props} />; },
  Choices: function Choices({ label, choices, selected, multiple, disabled, choose }) {
    const { light } = useContext(FormContext);
    return <View className="gap-2">
      <Text className={ink(light)}>{label}</Text>
      <TVFocusGuideView autoFocus style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {choices.map(option => <Action key={option.value} label={option.label} light={light} multiple={multiple}
          checked={selected.includes(option.value)} disabled={disabled} press={() => choose(option.value)} />)}
      </TVFocusGuideView>
    </View>;
  },
  Input: function Input({ field, label, value, disabled, change, multiline }) {
    const { light, inputRef, submit, lastInput } = useContext(FormContext);
    const [numericDraft, draft] = useState<string>();
    const id = field?.id, number = field?.kind === 'number';
    const advance = !!submit && !!id && !multiline;
    function step(direction: number) {
      if (!field) return;
      const increment = field.step ?? 1, start = field.min ?? 0;
      const n = Number(value);
      const position = ((Number.isFinite(n) ? n : start) - start) / increment;
      const index = direction > 0 ? Math.floor(position + 1e-9) + 1 : Math.ceil(position - 1e-9) - 1;
      draft(undefined); change(String(Number((start + index * increment).toPrecision(15))));
    }
    return <View className="gap-1">
      <Text className={ink(light)}>{label}</Text>
      <TextInput ref={node => { if (id) inputRef?.(id, node); }} accessibilityLabel={label}
        className={light ? 'bg-admin-card text-admin-ink border-2 border-secondary focus:border-admin-ink rounded-lg px-4 py-2 text-xl'
          : 'bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl'}
        value={number ? numericDraft ?? value : value} editable={!disabled} focusable={!disabled} multiline={multiline}
        autoCapitalize="none" autoCorrect={false} autoComplete={field?.autocomplete} secureTextEntry={field?.kind === 'secret'}
        keyboardType={number ? 'numeric' : field?.format === 'url' ? 'url' : 'default'}
        returnKeyType={advance ? id === lastInput ? 'go' : 'next' : undefined}
        submitBehavior={advance ? id === lastInput ? 'blurAndSubmit' : 'submit' : undefined}
        onSubmitEditing={advance ? () => submit(id!) : undefined}
        onChangeText={text => { if (number) draft(text); change(text); }} onBlur={() => draft(undefined)} />
      {number && <View className="flex-row gap-2">
        <Action light={light} label={'Decrease ' + label} disabled={disabled || (field.min !== undefined && Number(value) <= field.min)}
          press={() => step(-1)} />
        <Action light={light} label={'Increase ' + label} disabled={disabled || (field.max !== undefined && Number(value) >= field.max)}
          press={() => step(1)} />
      </View>}
    </View>;
  },
  Confirm: function Confirm({ label, message, cancel, accept }) {
    const { light } = useContext(FormContext);
    return <Modal transparent onRequestClose={cancel}>
      <View className="flex-1 justify-center items-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={{ backgroundColor: light ? '#fff' : '#1a1a1c', padding: 32, gap: 16, borderRadius: 16 }}>
          <Text accessibilityRole="header" className={light ? 'text-black text-xl' : 'text-white text-xl'}>{message}</Text>
          <Action light={light} preferred label="Cancel" press={cancel} />
          <Action light={light} label={label} press={accept} />
        </TVFocusGuideView>
      </View>
    </Modal>;
  },
  async importRules(scope, field) {
    let file: File;
    if (Platform.OS === 'ios') file = await savedRules(scope, field);
    else {
      const pick = await File.pickFileAsync({ mimeTypes: ['text/plain', 'application/json'] });
      if (pick.canceled) return;
      file = pick.result;
    }
    if (!file.exists || file.size > ruleFileLimit) throw new Error('file');
    return file.text();
  },
  async exportRules(scope, field, text) {
    if (new TextEncoder().encode(text).length > ruleFileLimit) throw new Error('size');
    if (Platform.OS === 'ios') {
      const file = await savedRules(scope, field);
      const temp = new File(Paths.cache, randomUUID());
      try {
        await temp.write(text);
        await temp.move(file, { overwrite: true });
      } finally { if (temp.uri !== file.uri && temp.exists) temp.delete(); }
      return 'Rules saved in the TV cache. Import rules restores this field’s last export.';
    }
    const dir = await Directory.pickDirectoryAsync();
    const regex = field.ruleFormat === 'regex';
    const file = dir.createFile('rules-' + Date.now() + (regex ? '.txt' : '.json'), regex ? 'text/plain' : 'application/json');
    await file.write(text);
    return 'Rules exported.';
  },
};

export function PluginFields({ light, inputRef, lastInput, submit, ...props }: SchemaFieldsProps & NativeForm) {
  return <FormContext.Provider value={{ light, inputRef, lastInput, submit }}>
    <SchemaFields controls={controls} {...props} />
  </FormContext.Provider>;
}
