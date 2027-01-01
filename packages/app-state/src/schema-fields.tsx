import { formatNumber, message as t, resolvedUiLocale, serverSchemaText } from '@mediamanager/i18n';
import { fieldValueIssue, schemaInputIssue, type FieldValueIssue, type SourcePluginFieldValues, isInputField, isPathRuleList, isStringMap, isUiFieldEnabled, resolveSchemaText, validRuleText,
  fileAttachment, imageAttachment, isRecordList, maxFileBytes, type SourceAdminPathEntry, type UiFieldValue, type UiSchemaDocument, type UiSchemaField, type UiSchemaOption } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { moved } from './reorder.ts';
import { schemaRows } from './schema-rows.ts';

export function schemaText(schema: UiSchemaDocument | undefined, key: string | undefined, fallback: string,
  locale: string, args?: UiSchemaField['textParameters']) {
  const standard = typeof key === 'string' && key.startsWith('server:') ? serverSchemaText(key, fallback, args) : fallback;
  return resolveSchemaText(schema, key, standard, locale);
}

function issueMessage(field: UiSchemaField, issue: FieldValueIssue) {
  switch (issue) {
    case 'minimum': return t('fields:minimum', { value: field.min! });
    case 'maximum': return t('fields:maximum', { value: field.max! });
    case 'increment': return t('fields:increment', { value: field.step! });
    default: return t(`fields:${issue}`);
  }
}

export function schemaFieldError(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  if (!schema) return;
  const failure = schemaInputIssue(schema, values);
  if (!failure) return;
  const { field, issue } = failure;
  const label = schemaText(schema, field.labelKey, field.label, resolvedUiLocale(), field.textParameters);
  return { field, label, message: issueMessage(field, issue) };
}

export function schemaError(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  const failure = schemaFieldError(schema, values);
  return failure && failure.label + ' — ' + failure.message;
}

export function stepNumber(field: UiSchemaField, value: string, direction: -1 | 1) {
  const increment = field.step ?? 1, start = field.min ?? 0;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n)) return Math.min(field.max ?? Infinity, start);
  const position = (n - start) / increment;
  const index = direction > 0 ? Math.floor(position + 1e-9) + 1 : Math.ceil(position - 1e-9) - 1;
  const next = Number((start + index * increment).toPrecision(15));
  return Number.isFinite(next) && next >= (field.min ?? -Infinity) && next <= (field.max ?? Infinity) ? next : undefined;
}

type ButtonProps = { label: string; press(): void; disabled?: boolean; preferred?: boolean; refreshing?: boolean };
/** Host-provided feedback safe to display in the rules editor. */
export class RuleFileError extends Error {}

export interface FieldControls {
  Group: ComponentType<{ label?: string; children: ReactNode }>;
  StatusGroup?: ComponentType<{ children: ReactNode }>;
  Notice: ComponentType<{ label?: string; text: string; error?: boolean }>;
  Button: ComponentType<ButtonProps>;
  Switch: ComponentType<ButtonProps & { checked: boolean; description?: string }>;
  Input: ComponentType<{ label: string; value: string; change(text: string): void; disabled: boolean; issue?: string;
    field?: UiSchemaField; multiline?: boolean }>;
  Choices: ComponentType<{ label: string; choices: readonly UiSchemaOption[]; selected: readonly string[]; preferred?: boolean;
    disabled: boolean } & ({ multiple?: false; choose(value: string): void } | { multiple: true; choose(values: string[]): void })>;
  Dialog: ComponentType<{ label: string; alert?: boolean; focusKey?: string; cancel(): void; children: ReactNode }>;
  Picture: ComponentType<{ source: string; label: string; loaded(): void; failed(): void }>;
  importAttachment(field: UiSchemaField, signal: AbortSignal): Promise<string | undefined>;
  importLabel?: string;
  exportLabel?: string;
  importRules(scope: string, field: UiSchemaField, signal?: AbortSignal): Promise<string | undefined>;
  exportRules(scope: string, field: UiSchemaField, text: string, signal?: AbortSignal): Promise<string | undefined>;
}

interface FieldActions {
  reviewing?(active: boolean): void;
  canEdit?(id: string): boolean;
  act?(id: string, attachment?: string): void;
  readImage?(id: string): Promise<string>;
  browse?(id: string, parent?: string): Promise<readonly SourceAdminPathEntry[]>;
  directoryChosen?(id: string, trail: readonly string[]): void;
  document?(pageId: unknown): (() => void) | undefined;
}

export interface SchemaFieldsProps extends FieldActions {
  schema: UiSchemaDocument; sectionId?: string; locale: string; scope: string; busy: boolean;
  /** Keep a live action in the focus order during a read. Its press remains disabled. */
  refreshing?: boolean;
  values: Readonly<Record<string, unknown>>; change(id: string, value: UiFieldValue): void;
  /** Forms that validate on submit own the error state. Other editors show live notices. */
  validation?: { issue?: { id: string; message: string } };
}

interface FieldProps extends FieldActions {
  refreshing?: boolean;
  confirmationDetails?: ReactNode;
  schema: UiSchemaDocument; locale: string;
  controls: FieldControls; field: UiSchemaField; scope: string; value: unknown; disabled: boolean; issue?: string;
  label: string; description: string; confirmation: string; choices: readonly UiSchemaOption[]; set(value: UiFieldValue): void;
}

function MapField({ controls: { Group, Input, Button, Notice, Dialog }, value, label, set, disabled }: FieldProps) {
  const [entry, edit] = useState<{ original?: string; key: string; text: string }>();
  const [error, setError] = useState('');
  const map = value ?? {};
  if (!isStringMap(map)) return <Notice label={label} text={t('fields:invalidMap')} error />;
  function finish() { edit(undefined); setError(''); }
  return <Group label={label}>
    {Object.entries(map).map(([key, text]) => <Group key={key}>
      <Notice label={key} text={text} />
      <Button label={t('fields:editEntry', { key })} disabled={disabled} press={() => edit({ original: key, key, text })} />
      <Button label={t('fields:removeEntry', { key })} disabled={disabled} press={() =>
        set(Object.fromEntries(Object.entries(map).filter(([id]) => id !== key)))} />
    </Group>)}
    <Button label={t('fields:addEntry')} disabled={disabled} press={() => edit({ key: '', text: '' })} />
    {entry && <Dialog label={label} cancel={finish}>
      <Input label={t('fields:key')} value={entry.key} disabled={disabled} change={key => edit({ ...entry, key })} />
      <Input label={t('fields:value')} value={entry.text} disabled={disabled} change={text => edit({ ...entry, text })} />
      {error && <Notice text={error} error />}
      <Button label={t('fields:keepEntry')} disabled={disabled} press={() => {
        if (!entry.key.trim() || (entry.original !== entry.key && Object.hasOwn(map, entry.key))) {
          setError(t('fields:uniqueKey')); return;
        }
        const next = new Map(Object.entries(map));
        if (entry.original !== undefined && entry.original !== entry.key) next.delete(entry.original);
        next.set(entry.key, entry.text);
        set(Object.fromEntries(next)); finish();
      }} />
      <Button label={t('fields:cancelEdit')} press={finish} />
    </Dialog>}
  </Group>;
}

function recordCells(field: UiSchemaField, row: Readonly<Record<string, string>>, schema: UiSchemaDocument, locale: string) {
  return field.columns!.map(column => {
    const cell = row[column.id]!;
    const option = column.options?.find(choice => choice.value === cell);
    return option ? schemaText(schema, option.labelKey, option.label, locale) : cell;
  }).filter(Boolean).join(' · ');
}

export function recordListSummary(field: UiSchemaField, value: unknown, schema: UiSchemaDocument | undefined, locale: string) {
  if (!schema || !isRecordList(value, field.columns, field.recordKey)) return t('fields:invalidRecords');
  return value.map((row, index) => (index + 1) + '. ' + recordCells(field, row, schema, locale)).join('\n') || '—';
}

/** Pending choices use the same translated labels as the form. Never fall
 * back to provider identifiers, including when a choice has disappeared. */
export function selectionSummary(field: UiSchemaField, value: unknown, schema: UiSchemaDocument | undefined, locale: string) {
  if (field.kind === 'switch' && typeof value === 'boolean') return t(value ? 'common:on' : 'common:off');
  if (field.kind !== 'select' && field.kind !== 'multiselect') return;
  const selected = new Set(Array.isArray(value) ? value : value == null ? [] : [value]);
  if (field.ordered) {
    const choices = new Map(field.options?.map(option => [option.value, option] as const));
    const labels = [];
    for (const key of selected) {
      const option = choices.get(key);
      if (!option) return t('admin:private');
      labels.push(schemaText(schema, option.labelKey, option.label, locale));
    }
    return labels.join(', ') || '—';
  }
  const labels = field.options?.filter(option => selected.has(option.value))
    .map(option => schemaText(schema, option.labelKey, option.label, locale)) ?? [];
  return labels.length === selected.size ? labels.join(', ') || '—' : t('admin:private');
}

export function conflictSummary(field: UiSchemaField, value: unknown, schema: UiSchemaDocument | undefined, locale: string) {
  if (['secret', 'rule-io', 'key-value-table'].includes(field.kind)) return t('admin:private');
  if (field.kind === 'record-list') return recordListSummary(field, value, schema, locale);
  return selectionSummary(field, value, schema, locale) ?? (typeof value === 'string' ? value : JSON.stringify(value) ?? '—');
}

// Render one editable row at a time. A large cast should not mount hundreds
// of native controls, and a duplicate name must keep its own position.
function Records({ controls: { Group, Input, Button, Choices, Notice }, field, value, label, set, disabled, schema, locale }: FieldProps) {
  const [cursor, select] = useState(0);
  const rows = value ?? [], columns = field.columns;
  if (!columns || !isRecordList(rows, columns, field.recordKey)) return <Notice label={label} text={t('fields:invalidRecords')} error />;
  const index = Math.min(cursor, rows.length - 1), row = rows[index];
  const options = rows.map((item, i) => ({ value: String(i), label: (i + 1) + '. ' + recordCells(field, item, schema, locale) }));
  const change = (key: string, value: string) => set(rows.map((item, i) => i === index ? { ...item, [key]: value } : item));
  const move = (to: number) => {
    if (!row || to < 0 || to >= rows.length) return;
    const reordered = rows.slice();
    reordered.splice(index, 1);
    reordered.splice(to, 0, row);
    set(reordered);
    select(to);
  };
  return <Group label={label}>
    {!!row && <>
      <Choices label={label} choices={options} disabled={disabled} selected={[String(index)]} choose={next => select(Number(next))} />
      {columns.map(column => {
        const name = schemaText(schema, column.labelKey, column.label, locale);
        const cell = row[column.id]!;
        if (column.readOnly) {
          const option = column.options?.find(choice => choice.value === cell);
          const text = option ? schemaText(schema, option.labelKey, option.label, locale) : cell;
          return <Notice key={column.id} label={name} text={text} />;
        }
        return column.options ? <Choices key={column.id} label={name} disabled={disabled} selected={[cell]}
          choices={column.options.map(option => ({ ...option, label: schemaText(schema, option.labelKey, option.label, locale) }))}
          choose={next => change(column.id, next)} /> :
          <Input key={column.id} label={name} value={cell} disabled={disabled}
            issue={column.required && !cell.trim() ? t('fields:required') : undefined} change={next => change(column.id, next)} />;
      })}
      {rows.length > 1 && <>
        <Button label={t('library:moveUp')} disabled={disabled || index <= 0} press={() => move(index - 1)} />
        <Button label={t('library:moveDown')} disabled={disabled || index === rows.length - 1} press={() => move(index + 1)} />
      </>}
      {!field.fixedRows && <Button label={t('fields:removeEntry', { key: String(index + 1) })} disabled={disabled} press={() => {
        set(rows.filter((_, i) => i !== index));
        select(Math.max(0, Math.min(index, rows.length - 2)));
      }} />}
    </>}
    {!field.fixedRows && <Button label={t('fields:addEntry') + ' · ' + label} disabled={disabled} press={() => {
      const blank = Object.fromEntries(columns.map(column => [column.id, column.options?.find(option => !option.disabled)?.value ?? '']));
      if (field.recordKey) blank[field.recordKey] = '';
      set([...rows, blank]);
      select(rows.length);
    }} />}
  </Group>;
}

function PathRules({ controls: { Group, Input, Button, Choices, Notice }, value, label, choices, set, disabled }: FieldProps) {
  const rows = value ?? [];
  if (!isPathRuleList(rows)) return <Notice label={label} text={t('fields:invalidPaths')} error />;
  return <Group label={label}>
    {rows.map((rule, index) => <Group key={index}>
      <Input label={t('fields:prefix')} value={rule.path} disabled={disabled}
        change={path => set(rows.map((row, i) => i === index ? { ...row, path } : row))} />
      {choices.length ? <Choices label={t('fields:ruleValue')} choices={choices} selected={[rule.value]} disabled={disabled}
        choose={value => set(rows.map((row, i) => i === index ? { ...row, value } : row))} />
        : <Input label={t('fields:ruleValue')} value={rule.value} disabled={disabled}
          change={value => set(rows.map((row, i) => i === index ? { ...row, value } : row))} />}
      <Button label={t('fields:removeRule')} disabled={disabled} press={() => set(rows.filter((_, i) => i !== index))} />
    </Group>)}
    <Button label={t('fields:addRule')} disabled={disabled} press={() => set([...rows, { path: '', value: choices[0]?.value ?? '' }])} />
  </Group>;
}

function PathField({ controls: { Group, Choices, Button, Notice, Dialog }, field, choices, label, value, set, browse, directoryChosen, disabled }: FieldProps) {
  const [entries, list] = useState<readonly SourceAdminPathEntry[]>(), [trail, move] = useState<readonly UiSchemaOption[]>([]);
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
  const chooseFile = field.kind === 'file-picker';
  const folders = entries?.filter(item => item.kind !== 'file');
  const files = chooseFile && entries?.filter(item => item.kind === 'file');
  const canOpen = folders?.some(entry => !entry.disabled);
  const canChoose = files && files.some(entry => !entry.disabled);
  function choose(path: readonly UiSchemaOption[]) {
    if (disabled || loading || !path.length || path.at(-1)?.disabled) return;
    directoryChosen?.(field.id, path.map(entry => entry.value));
    set(path.at(-1)!.value);
    close();
  }
  return <Group label={label}>
    {choices.length ? <Choices label={chooseFile ? t('fields:chooseFile') : t('fields:directory')} choices={choices} selected={typeof value === 'string' ? [value] : []}
      choose={set} disabled={disabled} /> : <>
      <Notice text={typeof value === 'string' && value ? value : chooseFile ? t('fields:noFile') : t('fields:noDirectory')} />
      <Button label={chooseFile ? t('fields:browseFiles') : t('fields:browse')} disabled={disabled || !browse} press={() => void visit([])} />
      {!browse && <Notice text={t('fields:cannotBrowse')} />}
      {(entries || loading || error) && <Dialog label={label} cancel={close}
        focusKey={!loading && !disabled && !error && (canOpen || canChoose || current) ? current?.value ?? '' : undefined}>
        <Notice label={t('fields:location')} text={current?.value ?? t('fields:available')} />
        {!!folders?.length && <Choices label={t('fields:open')} choices={folders} selected={[]} disabled={disabled || loading} preferred={canOpen}
          choose={id => { const entry = folders.find(item => item.value === id && !item.disabled); if (entry) void visit([...trail, entry]); }} />}
        {files && !!files.length && <Choices label={t('fields:chooseFile')} choices={files} preferred={!canOpen && canChoose}
          selected={typeof value === 'string' ? [value] : []} disabled={disabled || loading}
          choose={id => { const entry = files.find(item => item.value === id); if (entry) choose([...trail, entry]); }} />}
        {entries && !entries.length && <Notice text={chooseFile ? t('fields:emptyDirectory') : t('fields:noChildren')} />}
        {current && <>
          {!chooseFile && <Button label={t('fields:use')} disabled={disabled || loading} press={() => choose(trail)} />}
          <Button label={t('fields:parent')} preferred={!canOpen && !canChoose} disabled={disabled || loading} press={() => void visit(trail.slice(0, -1))} />
        </>}
        {loading && <Notice text={t('fields:loading')} />}
        {error && <Notice text={t('fields:listError')} error />}
        <Button label={t('fields:cancelBrowse')} preferred={disabled || loading || !current && !canOpen && !canChoose} press={close} />
      </Dialog>}
    </>}
    {!field.required && !!value && <Button label={chooseFile ? t('fields:clearFile') : t('fields:clear')} disabled={disabled} press={() => { set(''); close(); }} />}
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
          report({ text: field.ruleFormat === 'regex' ? t('fields:invalidRegex') : t('fields:invalidJson'), error: true });
          return;
        }
        set(imported); report({ text: t('fields:imported') });
      } else {
        const result = await controls.exportRules(scope, field, text, signal);
        if (!signal.aborted && result) report({ text: result });
      }
    } catch (error) {
      if (!signal.aborted) report({ text: error instanceof RuleFileError ? error.message : t('fields:transfer'), error: true });
    } finally { if (pending.current === operation) { pending.current = null; wait(false); } }
  }
  return <Group>
    <Input field={field} label={label} value={text} multiline disabled={busy || disabled} change={next => { report(undefined); set(next); }} />
    {field.ruleFormat === 'regex' && <Notice text={t('fields:regexHint')} />}
    <Button label={controls.importLabel ?? t('fields:importRules')} disabled={busy || disabled} press={() => void transfer(true)} />
    <Button label={controls.exportLabel ?? t('fields:exportRules')} disabled={busy || disabled || !validRuleText(text, field.ruleFormat)} press={() => void transfer(false)} />
    {message && <Notice {...message} />}
  </Group>;
}

function ImagePreview({ controls, field, label, readImage, disabled }: FieldProps) {
  const { Group, Button, Notice, Picture } = controls;
  const [attempt, retry] = useState(0);
  const [source, show] = useState<string>();
  const [failed, fail] = useState(false);
  const reader = useRef(readImage);
  reader.current = readImage;
  useEffect(() => {
    let current = true;
    show(undefined); fail(false);
    if (!disabled) {
      if (!reader.current) fail(true);
      else void reader.current(field.id).then(result => { if (current) show(result); }, () => { if (current) fail(true); });
    }
    return () => { current = false; };
  }, [field.id, attempt, disabled]);
  if (disabled) return null;
  return <Group label={label}>
    {failed ? <>
      <Notice text={t('fields:imageFailed')} error />
      <Button label={t('common:retry')} press={() => retry(n => n + 1)} />
    </> : source ? <Picture key={attempt} source={source} label={label} loaded={() => {}} failed={() => fail(true)} />
      : <Notice text={t('admin:loading')} />}
  </Group>;
}

function AttachmentAction({ controls, field, label, confirmation, disabled, act }: FieldProps) {
  const { Button, Notice, Dialog, Picture } = controls;
  const image = field.attachment === 'image';
  const hint = image ? t('fields:imageInvalid') : t('fields:fileInvalid',
    { formats: field.extensions!.join(', '), size: formatNumber(field.maxBytes ?? maxFileBytes) });
  const [file, select] = useState<ReturnType<typeof imageAttachment | typeof fileAttachment>>();
  const [ready, loaded] = useState(false);
  const [busy, wait] = useState(false), [error, fail] = useState<string>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  useEffect(() => {
    if (disabled) { pending.current?.abort(); select(undefined); }
  }, [disabled]);
  async function pick() {
    if (pending.current || disabled || !act) return;
    const operation = new AbortController();
    pending.current = operation;
    wait(true); fail(undefined); loaded(false);
    try {
      const raw = await controls.importAttachment(field, operation.signal);
      if (operation.signal.aborted || raw === undefined) return;
      const attachment = image ? imageAttachment(raw) : fileAttachment(raw, field.extensions, field.maxBytes);
      if (!attachment) fail(hint);
      else { select(attachment); loaded(!image); }
    } catch (reason) {
      if (!operation.signal.aborted) fail(reason instanceof RuleFileError ? reason.message : image ? t('fields:imageImportFailed') : hint);
    } finally { if (pending.current === operation) { pending.current = null; wait(false); } }
  }
  return <>
    <Button label={label} disabled={disabled || !act || busy} press={() => void pick()} />
    {!image && !error && <Notice text={hint} />}
    {!act && <Notice text={t('fields:noAction')} />}
    {error && <Notice text={error} error />}
    {file && act && !disabled && <Dialog alert label={label} cancel={() => select(undefined)}>
      {'extension' in file ? <Notice text={file.extension.toUpperCase() + ' · ' + formatNumber(file.bytes) + ' B'} /> : <>
        <Picture source={file.source} label={label} loaded={() => loaded(true)}
          failed={() => { select(undefined); fail(t('fields:imageInvalid')); }} />
        <Notice text={file.width + ' × ' + file.height + ' · ' + (file.mime === 'image/png' ? 'PNG' : 'JPEG')} />
      </>}
      <Notice text={confirmation} />
      <Button label={t('common:cancel')} preferred press={() => select(undefined)} />
      <Button label={label} disabled={!ready} press={() => { if (ready) { select(undefined); act(field.id, file.source); } }} />
    </Dialog>}
  </>;
}

function SchemaField(props: FieldProps) {
  const { field, label, choices, confirmation, description, value, set, disabled, controls, act } = props;
  const { Input, Choices, Switch, Notice, Dialog, Button, StatusGroup } = controls;
  const [confirm, ask] = useState(false);
  const reviewing = props.reviewing;
  useEffect(() => {
    if (!confirm || !reviewing) return;
    reviewing(true);
    return () => reviewing(false);
  }, [confirm, reviewing]);
  switch (field.kind) {
    case 'text': case 'secret': case 'number':
      return <Input label={label} field={field} issue={props.issue} multiline={field.kind === 'text' && field.multiline} value={typeof value === 'number' || typeof value === 'string' ? String(value) : ''}
        disabled={disabled} change={text => set(field.kind === 'number' && text.trim() && Number.isFinite(Number(text)) ? Number(text) : text)} />;
    case 'switch': return <Switch label={label} description={description} checked={value === true} disabled={disabled} press={() => set(value !== true)} />;
    case 'select': return <Choices label={label} choices={choices} disabled={disabled} selected={typeof value === 'string' ? [value] : []} choose={set} />;
    case 'multiselect': {
      const selected: string[] = Array.isArray(value) ? value.filter(id => choices.some(option => option.value === id)) : [];
      const input = <Choices label={label} choices={choices} disabled={disabled} selected={selected} multiple choose={set} />;
      if (!field.ordered || selected.length < 2) return input;
      const { Group } = controls;
      const byId = new Map(choices.map(option => [option.value, option]));
      return <>{input}{selected.map((id, index) => {
        const movable = (to: number) => !disabled && !byId.get(id)?.disabled && to >= 0 && to < selected.length &&
          !byId.get(selected[to]!)?.disabled;
        const move = (to: number) => { if (movable(to)) set(moved(selected, index, to)); };
        return <Group key={id} label={(index + 1) + '. ' + byId.get(id)!.label}>
          <Button label={t('library:moveUp')} disabled={!movable(index - 1)} press={() => move(index - 1)} />
          <Button label={t('library:moveDown')} disabled={!movable(index + 1)} press={() => move(index + 1)} />
        </Group>;
      })}</>;
    }
    case 'key-value-table': return <MapField {...props} />;
    case 'record-list': return <Records {...props} />;
    case 'path-rules': return <PathRules {...props} />;
    case 'file-picker': case 'directory-picker': return <PathField {...props} />;
    case 'rule-io': return <RuleEditor {...props} />;
    case 'status-card': return <Notice label={label} text={value == null ? description
      : typeof value === 'string' ? value : JSON.stringify(value, null, 2)} />;
    case 'image-preview': return <ImagePreview {...props} />;
    case 'danger-action': return field.attachment ? <AttachmentAction {...props} /> : <>
      <Button label={label} disabled={disabled || !act} refreshing={props.refreshing && !!act}
        press={() => { if (!disabled && act) ask(true); }} />
      {!act && <Notice text={t('fields:noAction')} />}
      {confirm && !disabled && act && <Dialog alert label={label} focusKey={field.id} cancel={() => ask(false)}>
        <Notice text={confirmation} />
        {props.confirmationDetails && StatusGroup
          ? <StatusGroup>{props.confirmationDetails}</StatusGroup> : props.confirmationDetails}
        <Button label={t('common:cancel')} preferred press={() => ask(false)} />
        <Button label={label} press={() => { ask(false); act(field.id); }} />
      </Dialog>}
    </>;
    case 'sandbox-html-link': {
      const open = props.document?.(value);
      return <>
        <Button label={label} disabled={disabled || !open} press={() => open?.()} />
        {!props.document && <Notice text={t('fields:pageRequired')} />}
      </>;
    }
    default: {
      const unsupported: never = field.kind;
      return <Notice label={label} text={t('fields:unsupported', { kind: unsupported })} error />;
    }
  }
}

export function SchemaFields({ controls, schema, sectionId, locale, scope, busy, refreshing, values, change, validation, ...actions }: SchemaFieldsProps & { controls: FieldControls }) {
  const { Group, Notice, StatusGroup } = controls;
  const text = (key: string | undefined, fallback: string, args?: UiSchemaField['textParameters']) =>
    schemaText(schema, key, fallback, locale, args);
  function render(field: UiSchemaField, status?: readonly UiSchemaField[]): ReactNode {
    const label = text(field.labelKey, field.label, field.textParameters);
    const stored = Object.hasOwn(values, field.id) ? values[field.id] : field.defaultValue;
    const value = field.kind === 'status-card' && field.statusKey && typeof stored === 'string'
      ? text(field.statusKey, stored, field.textParameters) : stored;
    const enabled = isUiFieldEnabled(field, values) && (!isInputField(field) || actions.canEdit?.(field.id) !== false);
    const disabled = busy || !enabled;
    const description = text(field.descriptionKey, field.description ?? '');
    const issue = !validation && value !== undefined && value !== '' && fieldValueIssue(field, value);
    const submitted = validation?.issue?.id === field.id ? validation.issue.message : undefined;
    const input = field.kind === 'text' || field.kind === 'secret' || field.kind === 'number';
    return <Group key={field.id}>
      <SchemaField {...actions} controls={controls} schema={schema} locale={locale}
        refreshing={busy && refreshing && enabled}
        field={field} value={value} scope={scope} label={label} description={description} issue={submitted}
        confirmation={text(field.confirmMessageKey, field.confirmMessage ?? label, field.textParameters)} disabled={disabled}
        confirmationDetails={status?.length ? status.map(card => render(card)) : undefined}
        choices={(field.options ?? []).map(option => ({ ...option, label: text(option.labelKey, option.label) }))}
        set={next => { if (!disabled) change(field.id, next); }} />
      {!!description && field.kind !== 'status-card' && field.kind !== 'switch' && <Notice text={description} />}
      {!!issue && <Notice text={issueMessage(field, issue)} error />}
      {!input && submitted && <Notice text={submitted} error />}
    </Group>;
  }
  return <>{schema.sections.filter(group => sectionId === undefined || group.id === sectionId).map(group =>
    <Group key={JSON.stringify([scope, group.id])} label={!sectionId && schema.sections.length > 1 ? text(group.titleKey, group.title) : undefined}>
      {schemaRows(group.fields, values, !!StatusGroup).map(row => {
        if (!Array.isArray(row)) return render(row, row.confirmVisibleStatus
          ? schemaRows(group.fields, values, false).flat().filter(card => card.kind === 'status-card') : undefined);
        const cards = row.map(card => render(card));
        return StatusGroup ? <StatusGroup key={row[0]!.id}>{cards}</StatusGroup> : cards;
      })}
    </Group>)}</>;
}
