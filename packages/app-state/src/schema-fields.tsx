import { fieldValueError, isInputField, isPathRuleList, isStringMap, isUiFieldEnabled, isUiFieldVisible, resolveSchemaText, validRuleText,
  type UiFieldValue, type UiSchemaDocument, type UiSchemaField, type UiSchemaOption } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

export function stepNumber(field: UiSchemaField, value: string, direction: -1 | 1) {
  const increment = field.step ?? 1, start = field.min ?? 0;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n)) return Math.min(field.max ?? Infinity, start);
  const position = (n - start) / increment;
  const index = direction > 0 ? Math.floor(position + 1e-9) + 1 : Math.ceil(position - 1e-9) - 1;
  const next = Number((start + index * increment).toPrecision(15));
  return Number.isFinite(next) && next >= (field.min ?? -Infinity) && next <= (field.max ?? Infinity) ? next : undefined;
}

type ButtonProps = { label: string; press(): void; disabled?: boolean; preferred?: boolean };
/** Host-provided feedback safe to display in the rules editor. */
export class RuleFileError extends Error {}

export interface FieldControls {
  Group: ComponentType<{ label?: string; children: ReactNode }>;
  Notice: ComponentType<{ label?: string; text: string; error?: boolean }>;
  Button: ComponentType<ButtonProps>;
  Switch: ComponentType<ButtonProps & { checked: boolean; description?: string }>;
  Input: ComponentType<{ label: string; value: string; change(text: string): void; disabled: boolean;
    field?: UiSchemaField; multiline?: boolean }>;
  Choices: ComponentType<{ label: string; choices: readonly UiSchemaOption[]; selected: readonly string[];
    disabled: boolean } & ({ multiple?: false; choose(value: string): void } | { multiple: true; choose(values: string[]): void })>;
  Dialog: ComponentType<{ label: string; alert?: boolean; cancel(): void; children: ReactNode }>;
  importLabel?: string;
  exportLabel?: string;
  importRules(scope: string, field: UiSchemaField, signal?: AbortSignal): Promise<string | undefined>;
  exportRules(scope: string, field: UiSchemaField, text: string, signal?: AbortSignal): Promise<string | undefined>;
}

interface FieldActions {
  canEdit?(id: string): boolean;
  act?(id: string): void;
  browse?(id: string, parent?: string): Promise<readonly UiSchemaOption[]>;
  directoryChosen?(id: string, trail: readonly string[]): void;
  document?(pageId: unknown): (() => void) | undefined;
}

export interface SchemaFieldsProps extends FieldActions {
  schema: UiSchemaDocument; sectionId?: string; locale: string; scope: string; busy: boolean;
  values: Readonly<Record<string, unknown>>; change(id: string, value: UiFieldValue): void;
}

interface FieldProps extends FieldActions {
  controls: FieldControls; field: UiSchemaField; scope: string; value: unknown; disabled: boolean;
  label: string; description: string; confirmation: string; choices: readonly UiSchemaOption[]; set(value: UiFieldValue): void;
}

function MapField({ controls: { Group, Input, Button, Notice, Dialog }, value, label, set, disabled }: FieldProps) {
  const [entry, edit] = useState<{ original?: string; key: string; text: string }>();
  const [error, setError] = useState('');
  const map = value ?? {};
  if (!isStringMap(map)) return <Notice label={label} text="Invalid key-value table." error />;
  function finish() { edit(undefined); setError(''); }
  return <Group label={label}>
    {Object.entries(map).map(([key, text]) => <Group key={key}>
      <Notice label={key} text={text} />
      <Button label={'Edit ' + key} disabled={disabled} press={() => edit({ original: key, key, text })} />
      <Button label={'Remove ' + key} disabled={disabled} press={() =>
        set(Object.fromEntries(Object.entries(map).filter(([id]) => id !== key)))} />
    </Group>)}
    <Button label="Add entry" disabled={disabled} press={() => edit({ key: '', text: '' })} />
    {entry && <Dialog label={label} cancel={finish}>
      <Input label="Key" value={entry.key} disabled={disabled} change={key => edit({ ...entry, key })} />
      <Input label="Value" value={entry.text} disabled={disabled} change={text => edit({ ...entry, text })} />
      {error && <Notice text={error} error />}
      <Button label="Keep entry" disabled={disabled} press={() => {
        if (!entry.key.trim() || (entry.original !== entry.key && Object.hasOwn(map, entry.key))) {
          setError('Enter a unique, non-empty key.'); return;
        }
        const next = new Map(Object.entries(map));
        if (entry.original !== undefined && entry.original !== entry.key) next.delete(entry.original);
        next.set(entry.key, entry.text);
        set(Object.fromEntries(next)); finish();
      }} />
      <Button label="Cancel edit" press={finish} />
    </Dialog>}
  </Group>;
}

function PathRules({ controls: { Group, Input, Button, Choices, Notice }, value, label, choices, set, disabled }: FieldProps) {
  const rows = value ?? [];
  if (!isPathRuleList(rows)) return <Notice label={label} text="Invalid path rules." error />;
  return <Group label={label}>
    {rows.map((rule, index) => <Group key={index}>
      <Input label="Path prefix" value={rule.path} disabled={disabled}
        change={path => set(rows.map((row, i) => i === index ? { ...row, path } : row))} />
      {choices.length ? <Choices label="Rule value" choices={choices} selected={[rule.value]} disabled={disabled}
        choose={value => set(rows.map((row, i) => i === index ? { ...row, value } : row))} />
        : <Input label="Rule value" value={rule.value} disabled={disabled}
          change={value => set(rows.map((row, i) => i === index ? { ...row, value } : row))} />}
      <Button label="Remove rule" disabled={disabled} press={() => set(rows.filter((_, i) => i !== index))} />
    </Group>)}
    <Button label="Add rule" disabled={disabled} press={() => set([...rows, { path: '', value: choices[0]?.value ?? '' }])} />
  </Group>;
}

function DirectoryField({ controls: { Group, Choices, Button, Notice, Dialog }, field, choices, label, value, set, browse, directoryChosen, disabled }: FieldProps) {
  const [entries, list] = useState<readonly UiSchemaOption[]>(), [trail, move] = useState<readonly UiSchemaOption[]>([]);
  const [loading, wait] = useState(false), [error, fail] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  function close() { generation.current++; list(undefined); move([]); wait(false); fail(false); }
  async function visit(path: readonly UiSchemaOption[]) {
    if (!browse) return;
    const request = ++generation.current;
    wait(true); fail(false);
    try {
      const directories = await browse(field.id, path.at(-1)?.value);
      if (request === generation.current) { list(directories); move(path); }
    } catch { if (request === generation.current) fail(true); }
    finally { if (request === generation.current) wait(false); }
  }
  const current = trail.at(-1);
  return <Group label={label}>
    {choices.length ? <Choices label="Directory" choices={choices} selected={typeof value === 'string' ? [value] : []}
      choose={set} disabled={disabled} /> : <>
      <Notice text={typeof value === 'string' && value ? value : 'No directory selected.'} />
      <Button label="Browse directories" disabled={disabled || !browse} press={() => void visit([])} />
      {!browse && <Notice text="Directory browsing is unavailable for this provider." />}
      {(entries || loading || error) && <Dialog label={label} cancel={close}>
        <Notice label="Location" text={current?.value ?? 'Available directories'} />
        {!!entries?.length && <Choices label="Open directory" choices={entries} selected={[]} disabled={disabled || loading}
          choose={id => { const entry = entries.find(item => item.value === id); if (entry) void visit([...trail, entry]); }} />}
        {entries && !entries.length && <Notice text="No subdirectories." />}
        {current && <>
          <Button label="Use this directory" disabled={disabled || loading} press={() => {
            directoryChosen?.(field.id, trail.map(entry => entry.value)); set(current.value); close();
          }} />
          <Button label="Parent directory" disabled={disabled || loading} press={() => void visit(trail.slice(0, -1))} />
        </>}
        {loading && <Notice text="Loading directories…" />}
        {error && <Notice text="Could not list directories." error />}
        <Button label="Cancel browsing" press={close} />
      </Dialog>}
    </>}
    {!field.required && !!value && <Button label="Clear directory" disabled={disabled} press={() => { set(''); close(); }} />}
  </Group>;
}

function RuleEditor({ controls, scope, field, label, value, set, disabled }: FieldProps) {
  const { Group, Input, Button, Notice } = controls;
  const [busy, wait] = useState(false), [message, report] = useState<{ text: string; error?: boolean }>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  useEffect(() => { if (disabled) pending.current?.abort(); }, [disabled]);
  const text = typeof value === 'string' ? value : '';
  async function transfer(read: boolean) {
    if (pending.current || disabled) return;
    const operation = new AbortController();
    pending.current = operation;
    const { signal } = operation;
    wait(true); report(undefined);
    try {
      if (read) {
        const imported = await controls.importRules(scope, field, signal);
        if (imported === undefined || signal.aborted) return;
        if (!validRuleText(imported, field.ruleFormat)) {
          report({ text: field.ruleFormat === 'regex' ? 'The file contains an invalid regular expression.' : 'The file contains invalid JSON.', error: true });
          return;
        }
        set(imported); report({ text: 'Rules imported.' });
      } else {
        const result = await controls.exportRules(scope, field, text, signal);
        if (!signal.aborted && result) report({ text: result });
      }
    } catch (error) {
      if (!signal.aborted) report({ text: error instanceof RuleFileError ? error.message : 'Could not transfer the rules file.', error: true });
    } finally { if (pending.current === operation) { pending.current = null; wait(false); } }
  }
  return <Group>
    <Input field={field} label={label} value={text} multiline disabled={busy || disabled} change={next => { report(undefined); set(next); }} />
    {field.ruleFormat === 'regex' && <Notice text="Use one regular expression per line." />}
    <Button label={controls.importLabel ?? 'Import rules'} disabled={busy || disabled} press={() => void transfer(true)} />
    <Button label={controls.exportLabel ?? 'Export rules'} disabled={busy || disabled || !validRuleText(text, field.ruleFormat)} press={() => void transfer(false)} />
    {message && <Notice {...message} />}
  </Group>;
}

function SchemaField(props: FieldProps) {
  const { field, label, choices, confirmation, description, value, set, disabled, controls, act } = props;
  const { Input, Choices, Switch, Notice, Dialog, Button } = controls;
  const [confirm, ask] = useState(false);
  switch (field.kind) {
    case 'text': case 'secret': case 'number':
      return <Input label={label} field={field} multiline={field.kind === 'text' && field.multiline} value={typeof value === 'number' || typeof value === 'string' ? String(value) : ''}
        disabled={disabled} change={text => set(field.kind === 'number' && text.trim() && Number.isFinite(Number(text)) ? Number(text) : text)} />;
    case 'switch': return <Switch label={label} description={description} checked={value === true} disabled={disabled} press={() => set(value !== true)} />;
    case 'select': return <Choices label={label} choices={choices} disabled={disabled} selected={typeof value === 'string' ? [value] : []} choose={set} />;
    case 'multiselect': {
      const selected: string[] = Array.isArray(value) ? value.filter(id => choices.some(option => option.value === id)) : [];
      return <Choices label={label} choices={choices} disabled={disabled} selected={selected} multiple choose={set} />;
    }
    case 'key-value-table': return <MapField {...props} />;
    case 'path-rules': return <PathRules {...props} />;
    case 'directory-picker': return <DirectoryField {...props} />;
    case 'rule-io': return <RuleEditor {...props} />;
    case 'status-card': return <Notice label={label} text={value == null ? description
      : typeof value === 'string' ? value : JSON.stringify(value, null, 2)} />;
    case 'danger-action': return <>
      <Button label={label} disabled={disabled || !act} press={() => ask(true)} />
      {!act && <Notice text="This provider has no action available here." />}
      {confirm && !disabled && act && <Dialog alert label={label} cancel={() => ask(false)}>
        <Notice text={confirmation} />
        <Button label="Cancel" preferred press={() => ask(false)} />
        <Button label={label} press={() => { ask(false); act(field.id); }} />
      </Dialog>}
    </>;
    case 'sandbox-html-link': {
      const open = props.document?.(value);
      return <>
        <Button label={label} disabled={disabled || !open} press={() => open?.()} />
        {!props.document && <Notice text="This entry requires an authorized configuration page." />}
      </>;
    }
    default: {
      const unsupported: never = field.kind;
      return <Notice label={label} text={'Unsupported field kind: ' + unsupported} error />;
    }
  }
}

export function SchemaFields({ controls, schema, sectionId, locale, scope, busy, values, change, ...actions }: SchemaFieldsProps & { controls: FieldControls }) {
  const { Group, Notice } = controls;
  const text = (key: string | undefined, fallback: string) => resolveSchemaText(schema, key, fallback, locale);
  return <>{schema.sections.filter(group => sectionId === undefined || group.id === sectionId).map(group =>
    <Group key={JSON.stringify([scope, group.id])} label={!sectionId && schema.sections.length > 1 ? text(group.titleKey, group.title) : undefined}>
      {group.fields.filter(field => isUiFieldVisible(field, values)).map(field => {
        const label = text(field.labelKey, field.label);
        const value = Object.hasOwn(values, field.id) ? values[field.id] : field.defaultValue;
        const disabled = busy || !isUiFieldEnabled(field, values) || (isInputField(field) && actions.canEdit?.(field.id) === false);
        const description = text(field.descriptionKey, field.description ?? '');
        const issue = value !== undefined && value !== '' && fieldValueError(field, value);
        return <Group key={field.id}>
          <SchemaField {...actions} controls={controls} field={field} value={value} scope={scope} label={label} description={description}
            confirmation={text(field.confirmMessageKey, field.confirmMessage ?? label)} disabled={disabled}
            choices={(field.options ?? []).map(option => ({ ...option, label: text(option.labelKey, option.label) }))}
            set={next => { if (!disabled) change(field.id, next); }} />
          {!!description && field.kind !== 'status-card' && field.kind !== 'switch' && <Notice text={description} />}
          {!!issue && <Notice text={issue} error />}
        </Group>;
      })}
    </Group>)}</>;
}
