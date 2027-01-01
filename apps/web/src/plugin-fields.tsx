import { NetworkImage } from './network-image';
import { message as localText } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useId, useLayoutEffect, type RefObject } from 'react';
import { SchemaFields, stepNumber, type FieldControls, type SchemaFieldsProps } from '@mediamanager/app-state/schema-fields';
import { filePayload, maxFileBytes, maxImageBytes, ruleFileLimit, type UiFieldValue } from '@mediamanager/plugin-sdk';
import { CredentialField } from './credential-field';
import { InlineError } from './empty-state';
import { Modal, revealFormControl } from './modal';
import { ChoiceMenu, MultiChoiceMenu, NumberStepper, SettingSwitch } from './selection-controls';

export { defaultValuesForSchema } from '@mediamanager/plugin-sdk';
export type PluginFieldValues = Record<string, UiFieldValue>;

const controls: FieldControls = {
  Picture: ({ label, source, loaded, failed }) => <NetworkImage className="schema-picture" crossOrigin="anonymous"
    referrerPolicy="no-referrer" alt={label} src={source} onLoad={loaded} onError={failed} />,
  async importAttachment(field, signal) {
    if (signal.aborted) return;
    const image = field.attachment === 'image';
    const file = await new Promise<File | undefined>(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = image ? 'image/jpeg,image/png,.jpg,.jpeg,.png' : field.extensions!.map(ext => '.' + ext).join(',');
      const cancel = () => finish(undefined);
      function finish(file?: File) {
        signal.removeEventListener('abort', cancel);
        input.onchange = null; input.oncancel = null;
        resolve(file);
      }
      signal.addEventListener('abort', cancel, { once: true });
      input.onchange = () => finish(input.files?.[0]);
      input.oncancel = cancel;
      input.click();
    });
    if (!file || signal.aborted) return;
    if (file.size > (image ? maxImageBytes : field.maxBytes ?? maxFileBytes)) throw new Error('size');
    const prefix = image ? '' : filePayload(file.name, '');
    return new Promise<string | undefined>((resolve, reject) => {
      const reader = new FileReader();
      const abort = () => reader.abort();
      signal.addEventListener('abort', abort, { once: true });
      reader.onloadend = () => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) resolve(undefined);
        else if (reader.error || typeof reader.result !== 'string') reject(new Error('file'));
        else resolve(prefix + reader.result.slice(reader.result.indexOf(',') + 1));
      };
      reader.readAsDataURL(file);
    });
  },
  Group: ({ label, children }) => label
    ? <fieldset className="schema-section"><legend>{label}</legend>{children}</fieldset>
    : <div className="schema-section">{children}</div>,
  Button: ({ label, press, disabled, preferred }) => <button type="button" className="secondary" autoFocus={preferred} disabled={disabled} onClick={press}>{label}</button>,
  Switch: ({ label, checked, press, disabled, description }) => <SettingSwitch label={label} description={description} checked={checked} disabled={disabled} onChange={press} />,
  Choices: ({ label, choices, selected, multiple, disabled, choose }) => {
    const searchable = choices.length >= 10 || choices.some(option => option.keywords);
    const keywords = new Map(choices.map(row => [row.value, row.keywords]));
    const searchKeywords = searchable ? (row: { value: string }) => keywords.get(row.value) ?? '' : undefined;
    return multiple
      ? <MultiChoiceMenu<string> label={label} choices={choices} value={selected} disabled={disabled} searchKeywords={searchKeywords} onChange={choose} />
      : <ChoiceMenu<string> label={label} choices={choices} value={selected[0]} disabled={disabled} searchKeywords={searchKeywords} onChange={choose} />;
  },
  Notice: ({ label, text, error }) => label
    ? <div className="schema-status-card" role="status"><strong>{label}</strong><span className="admin-note">{text}</span></div>
    : <span role={error ? 'alert' : 'status'}>{text}</span>,
  Input: function FieldInput({ label, value, disabled, change, multiline, field, issue }) {
    const t = useMessages(), id = useId();
    const invalid = issue ? { 'aria-invalid': true, 'aria-describedby': id + '-error' } : undefined;
    const error = issue && <InlineError id={id + '-error'}>{issue}</InlineError>;
    if (field?.kind === 'number') {
      const step = (direction: -1 | 1) => {
        const next = stepNumber(field, value, direction);
        return { label: t(direction > 0 ? 'admin:increase' : 'admin:decrease', { name: label }),
          press: disabled || next === undefined ? undefined : () => change(String(next)) };
      };
      return <div className="schema-number">
        <label htmlFor={id}>{label}</label>
        <NumberStepper decrease={step(-1)} increase={step(1)}>
          <input {...invalid} id={id} dir="ltr" type="number" min={field.min} max={field.max} step={field.step ?? 'any'}
            required={field.required} disabled={disabled} value={value} onChange={event => change(event.currentTarget.value)} />
        </NumberStepper>
        {error}
      </div>;
    }
    if (field?.kind === 'secret' && !multiline) return <CredentialField label={label} kind="secret" issue={issue}
      required={field.required} disabled={disabled} autoComplete={field.autocomplete ?? 'off'} value={value}
      onChange={event => change(event.currentTarget.value)} />;
    return <>
      <label>{label}{multiline
        ? <textarea {...invalid} className="schema-textarea" aria-label={label} rows={4} value={value} required={field?.required} disabled={disabled}
          dir={field?.format === 'http-origins' ? 'ltr' : undefined} spellCheck={field?.format === 'http-origins' ? false : undefined}
          onChange={event => change(event.currentTarget.value)} />
        : <input {...invalid} type={field?.format === 'url' ? 'url' : 'text'} dir={field?.format === 'url' ? 'ltr' : undefined}
          required={field?.required} disabled={disabled} autoComplete={field?.autocomplete} autoCapitalize="none" spellCheck={false}
          value={value} onChange={event => change(event.currentTarget.value)} />}</label>
      {error}
    </>;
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

const loginControls: FieldControls = {
  ...controls,
  Input(props) {
    const { field } = props;
    if (!field?.autocomplete || (field.autocomplete === 'username' ? field.kind !== 'text' : field.kind !== 'secret'))
      return <controls.Input {...props} />;
    const username = field.autocomplete === 'username';
    const newPassword = field.autocomplete === 'new-password' && !field.confirmSecret;
    return <CredentialField label={props.label} kind={username ? 'username' : 'password'}
      issue={props.issue} required={field.required}
      enterKeyHint={username || newPassword ? 'next' : 'go'}
      autoComplete={field.autocomplete ?? 'off'} disabled={props.disabled}
      value={props.value} onChange={event => props.change(event.currentTarget.value)}
      onKeyDown={event => {
        const input = event.currentTarget;
        if (!(username || newPassword) || !input.value.trim() || event.key !== 'Enter' || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !input.form) return;
        // Use the rendered controls, including passwords revealed as text.
        // Never wrap to the username or advance into a different login.
        const fields = [...input.form.querySelectorAll<HTMLInputElement>('.login-field input:enabled')];
        const index = fields.indexOf(input);
        const next = index < 0 ? undefined : fields[index + 1];
        if (!next || !['current-password', 'new-password'].includes(next.getAttribute('autocomplete') ?? '')) return;
        event.preventDefault();
        next.focus({ preventScroll: true });
        revealFormControl(next);
      }} />;
  },
};

export function PluginFields({ ranges, login, ...props }: SchemaFieldsProps & {
  ranges?: boolean; login?: boolean;
}) {
  return <SchemaFields controls={login ? loginControls : ranges ? rangeControls : controls} {...props} />;
}

export function useConnectionFeedback(form: RefObject<HTMLFormElement | null>, busy: boolean,
  issue: { id: string; message: string } | undefined, failure?: string) {
  useLayoutEffect(() => {
    const node = form.current;
    if (!node || busy) return;
    if (issue) {
      const field = node.querySelector<HTMLElement>('[aria-invalid=true]');
      const section = field?.closest('details');
      if (section) section.open = true;
      if (field) {
        field.focus({ preventScroll: true });
        if (field instanceof HTMLInputElement && field.type === 'password') field.select();
        revealFormControl(field);
      } else node.querySelector('[role=alert]')?.scrollIntoView({ block: 'nearest' });
    } else if (failure) node.querySelector('.login-error')?.scrollIntoView({ block: 'nearest' });
  }, [form, busy, issue, failure]);
}
