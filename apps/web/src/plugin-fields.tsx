import { SchemaFields, type FieldControls, type SchemaFieldsProps } from '@mediamanager/app-state/schema-fields';
import { ruleFileLimit, type UiFieldValue } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef } from 'react';
import { ChoiceMenu, SettingSwitch } from './selection-controls';

export { defaultValuesForSchema } from '@mediamanager/plugin-sdk';
export type PluginFieldValues = Record<string, UiFieldValue>;

const controls: FieldControls = {
  Group: ({ label, children }) => label
    ? <fieldset className="schema-section"><legend>{label}</legend>{children}</fieldset>
    : <div className="schema-section">{children}</div>,
  Button: ({ label, press, disabled }) => <button type="button" className="secondary" disabled={disabled} onClick={press}>{label}</button>,
  Switch: ({ label, checked, press, disabled }) => <SettingSwitch label={label} checked={checked} disabled={disabled} onChange={press} />,
  Choices: ({ label, choices, selected, multiple, disabled, choose }) => <ChoiceMenu label={label} choices={choices} value={selected[0]}
    selectedValues={multiple ? selected : undefined} disabled={disabled} onChange={choose} />,
  Notice: ({ label, text, error }) => label
    ? <div className="schema-status-card" role="status"><strong>{label}</strong><span className="admin-note">{text}</span></div>
    : <span role={error ? 'alert' : 'status'}>{text}</span>,
  Input: ({ label, value, disabled, change, multiline, field }) => <label>{label}{multiline
    ? <textarea className="schema-textarea" aria-label={label} rows={4} value={value} required={field?.required} disabled={disabled}
      onChange={event => change(event.currentTarget.value)} />
    : <input type={field?.kind === 'number' ? 'number' : field?.kind === 'secret' ? 'password' : field?.format ?? 'text'}
      min={field?.min} max={field?.max} step={field?.kind === 'number' ? field.step ?? 'any' : undefined}
      required={field?.required} disabled={disabled} autoComplete={field?.autocomplete} autoCapitalize="none" spellCheck={false}
      value={value} onChange={event => change(event.currentTarget.value)} />}</label>,
  Confirm: function Confirmation({ label, message, cancel, accept }) {
    const ref = useRef<HTMLDialogElement>(null);
    useLayoutEffect(() => {
      const dialog = ref.current!;
      dialog.showModal();
      return () => dialog.close();
    }, []);
    return <dialog ref={ref} role="alertdialog" aria-label={label} className="schema-confirm"
      onCancel={event => { event.preventDefault(); cancel(); }}>
      <p>{message}</p><div className="library-detail-actions">
        <button type="button" className="secondary" autoFocus onClick={cancel}>Cancel</button>
        <button type="button" className="primary" onClick={accept}>{label}</button>
      </div>
    </dialog>;
  },
  async importRules(_scope, field) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = field.ruleFormat === 'regex' ? '.txt,text/plain' : '.json,application/json';
    const file = await new Promise<File | undefined>(resolve => {
      input.onchange = () => resolve(input.files?.[0]);
      input.oncancel = () => resolve(undefined);
      input.click();
    });
    if (!file) return;
    if (file.size > ruleFileLimit) throw new Error('size');
    return file.text();
  },
  async exportRules(_scope, field, text) {
    const regex = field.ruleFormat === 'regex';
    const blob = new Blob([text], { type: regex ? 'text/plain' : 'application/json' });
    if (blob.size > ruleFileLimit) throw new Error('size');
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url; link.download = 'rules.' + (regex ? 'txt' : 'json'); link.click();
      return 'Rules download requested.';
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  },
};

export function PluginFields(props: SchemaFieldsProps) {
  return <SchemaFields controls={controls} {...props} />;
}
