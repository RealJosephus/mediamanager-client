import { message as localText } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { createContext, useContext, useEffect, useId, useState } from 'react';
import { SchemaFields, stepNumber, type FieldControls, type SchemaFieldsProps } from '@mediamanager/app-state/schema-fields';
import { ruleFileLimit, type UiFieldValue } from '@mediamanager/plugin-sdk';
import { Icon } from './icon';
import { Modal } from './modal';
import { ChoiceMenu, MultiChoiceMenu, SettingSwitch } from './selection-controls';

export { defaultValuesForSchema } from '@mediamanager/plugin-sdk';
export type PluginFieldValues = Record<string, UiFieldValue>;

const controls: FieldControls = {
  Group: ({ label, children }) => label
    ? <fieldset className="schema-section"><legend>{label}</legend>{children}</fieldset>
    : <div className="schema-section">{children}</div>,
  Button: ({ label, press, disabled, preferred }) => <button type="button" className="secondary" autoFocus={preferred} disabled={disabled} onClick={press}>{label}</button>,
  Switch: ({ label, checked, press, disabled, description }) => <SettingSwitch label={label} description={description} checked={checked} disabled={disabled} onChange={press} />,
  Choices: ({ label, choices, selected, multiple, disabled, choose }) => multiple
    ? <MultiChoiceMenu label={label} choices={choices} value={selected} disabled={disabled} onChange={choose} />
    : <ChoiceMenu label={label} choices={choices} value={selected[0]} disabled={disabled} onChange={choose} />,
  Notice: ({ label, text, error }) => label
    ? <div className="schema-status-card" role="status"><strong>{label}</strong><span className="admin-note">{text}</span></div>
    : <span role={error ? 'alert' : 'status'}>{text}</span>,
  Input: function FieldInput({ label, value, disabled, change, multiline, field }) {
    const t = useMessages();
    if (field?.kind === 'number') return <div className="schema-number">
      <label>{label}<input type="number" min={field.min} max={field.max} step={field.step ?? 'any'}
        required={field.required} disabled={disabled} value={value} onChange={event => change(event.currentTarget.value)} /></label>
      {([-1, 1] as const).map(direction => {
        const next = stepNumber(field, value, direction);
        const title = t(direction > 0 ? 'admin:increase' : 'admin:decrease', { name: label });
        return <button key={direction} className="secondary" type="button" disabled={disabled || next === undefined}
          aria-label={title} title={title} onClick={() => { if (next !== undefined) change(String(next)); }}>
          <Icon name={direction > 0 ? 'plus' : 'minus'} />
        </button>;
      })}
    </div>;
    return <label>{label}{multiline
    ? <textarea className="schema-textarea" aria-label={label} rows={4} value={value} required={field?.required} disabled={disabled}
      onChange={event => change(event.currentTarget.value)} />
    : <input type={field?.kind === 'secret' ? 'password' : field?.format ?? 'text'}
      required={field?.required} disabled={disabled} autoComplete={field?.autocomplete} autoCapitalize="none" spellCheck={false}
      value={value} onChange={event => change(event.currentTarget.value)} />}</label>;
  },
  Dialog: ({ label, alert, cancel, children }) => <Modal title={label} alert={alert} className="schema-dialog" onCancel={cancel}>
    <div className="schema-section" onKeyDown={event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    }}>{children}</div>
  </Modal>,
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
      return localText('player:rulesDownload');
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  },
};

const rangeControls: FieldControls = {
  ...controls,
  Input(props) {
    const { field, label, value, disabled, change } = props;
    if (field?.kind !== 'number' || field.min === undefined || field.max === undefined || !field.step) {
      return <controls.Input {...props} />;
    }
    return <label className="schema-range">
      <span>{label}<bdi aria-hidden="true">{value}</bdi></span>
      <input type="range" min={field.min} max={field.max} step={field.step}
        disabled={disabled} value={value} onChange={event => change(event.currentTarget.value)} />
    </label>;
  },
};

const LoginIssue = createContext<{ id: string; message: string } | undefined>(undefined);

const loginControls: FieldControls = {
  ...controls,
  Input(props) {
    const t = useMessages(), id = useId(), [visible, reveal] = useState(false), issue = useContext(LoginIssue);
    useEffect(() => { if (props.disabled) reveal(false); }, [props.disabled]);
    const { field } = props;
    if (!field || field.autocomplete !== 'username' && field.kind !== 'secret') return <controls.Input {...props} />;
    const username = field.autocomplete === 'username', password = field.autocomplete === 'current-password';
    const invalid = issue?.id === field.id;
    const action = t(visible ? 'library:hidePassword' : 'library:showPassword');
    return <div className="login-field">
      <label htmlFor={id}>{props.label}</label>
      <div className={password ? 'login-secret' : undefined}>
        <input id={id} type={username || password && visible && !props.disabled ? 'text' : 'password'} required={field.required}
          autoComplete={field.autocomplete ?? 'off'} autoCapitalize="none" spellCheck={false} disabled={props.disabled}
          enterKeyHint={username ? 'next' : 'go'} aria-invalid={invalid || undefined} aria-describedby={invalid ? id + '-error' : undefined}
          value={props.value} onChange={event => props.change(event.currentTarget.value)}
          onKeyDown={event => {
            if (!username || !props.value.trim() || event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            const next = event.currentTarget.form?.querySelector<HTMLInputElement>('input[autocomplete=current-password]:enabled');
            if (next) { event.preventDefault(); next.focus(); }
          }} />
        {password && <button type="button" disabled={props.disabled} title={action} aria-controls={id}
          onMouseDown={event => event.preventDefault()} onClick={() => reveal(!visible)}>
          <Icon name={visible ? 'eye-off' : 'eye'} size={18} /><span className="sr-only">{action}</span>
        </button>}
      </div>
      {invalid && <span className="server-address-error" role="alert" id={id + '-error'}><Icon name="warning" size={14} />{issue.message}</span>}
    </div>;
  },
};

export function PluginFields({ ranges, login, issue, ...props }: SchemaFieldsProps & {
  ranges?: boolean; login?: boolean; issue?: { id: string; message: string };
}) {
  if (login) return <LoginIssue.Provider value={issue}><SchemaFields controls={loginControls} {...props} /></LoginIssue.Provider>;
  return <SchemaFields controls={ranges ? rangeControls : controls} {...props} />;
}
