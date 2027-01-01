import type { SourcePluginFieldValues, UiFieldCondition, UiFieldValue, UiPathRule, UiSchemaDocument, UiSchemaField } from './index.ts';

export const ruleFileLimit = 1024 * 1024;

export function matchesUiCondition(rule: UiFieldCondition, actual: unknown) {
  switch (rule.operator) {
    case 'equal': return actual === rule.value;
    case 'notEqual': return actual !== rule.value;
    case 'greater': return typeof actual === 'number' && typeof rule.value === 'number' && actual > rule.value;
    case 'greaterOrEqual': return typeof actual === 'number' && typeof rule.value === 'number' && actual >= rule.value;
    case 'less': return typeof actual === 'number' && typeof rule.value === 'number' && actual < rule.value;
    case 'lessOrEqual': return typeof actual === 'number' && typeof rule.value === 'number' && actual <= rule.value;
    case 'isNull': return actual == null;
    case 'hasValue': return actual != null && actual !== '';
  }
}

function conditionsHold(field: UiSchemaField, effect: UiFieldCondition['effect'], values: Readonly<Record<string, unknown>>) {
  return !field.conditions || field.conditions.every(rule => rule.effect !== effect ||
    matchesUiCondition(rule, Object.prototype.hasOwnProperty.call(values, rule.fieldId) ? values[rule.fieldId] : undefined));
}

export function isUiFieldVisible(field: UiSchemaField, values: Readonly<Record<string, unknown>>) {
  return (!field.visibleWhen || values[field.visibleWhen.fieldId] === field.visibleWhen.equals) && conditionsHold(field, 'visible', values);
}

export function isUiFieldEnabled(field: UiSchemaField, values: Readonly<Record<string, unknown>>) {
  return conditionsHold(field, 'enabled', values);
}

export function isInputField(field: UiSchemaField) {
  switch (field.kind) {
    case 'text': case 'secret': case 'number': case 'switch': case 'select': case 'multiselect':
    case 'key-value-table': case 'record-list': case 'path-rules': case 'directory-picker': case 'file-picker': case 'rule-io': return true;
    default: return false;
  }
}

export function isStringMap(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(item => typeof item === 'string');
}

export function isPathRuleList(value: unknown): value is UiPathRule[] {
  return Array.isArray(value) && value.every(row => row && typeof row.path === 'string' && typeof row.value === 'string');
}

export function isRecordList(value: unknown, columns: UiSchemaField['columns'], recordKey?: string): value is Record<string, string>[] {
  if (!columns?.length || !Array.isArray(value)) return false;
  const keys = new Set<string>();
  for (const row of value) {
    if (!isStringMap(row) || Object.keys(row).length !== columns.length + (recordKey ? 1 : 0)
      || !columns.every(column => Object.hasOwn(row, column.id) && typeof row[column.id] === 'string')) return false;
    if (!recordKey) continue;
    const key = row[recordKey];
    if (!Object.hasOwn(row, recordKey) || typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{0,128}$/.test(key) || keys.has(key)) return false;
    if (key) keys.add(key);
  }
  return true;
}

export function validRuleText(text: string, format: UiSchemaField['ruleFormat']) {
  try {
    if (format === 'regex') {
      for (const line of text.split(/\r?\n/)) if (line.trim()) new RegExp(line);
    } else JSON.parse(text);
    return true;
  } catch { return false; }
}

const validationMessages = {
  required: 'A value is required.',
  text: 'Enter text.',
  passwordMismatch: 'Passwords do not match.',
  url: 'Enter a valid URL.',
  number: 'Enter a finite number.',
  boolean: 'Choose on or off.',
  select: 'Choose a listed option.',
  multiselect: 'Choose listed options.',
  atLeastOne: 'Choose at least one option.',
  listedDirectory: 'Choose a listed directory.',
  listedFile: 'Choose a listed file.',
  missingKey: 'Enter a key for every entry.',
  emptyTable: 'Add at least one entry.',
  invalidRecords: 'Check the fields in each entry.',
  invalidPaths: 'Invalid path rules.',
  emptyRules: 'Add at least one rule.',
  uniquePath: 'Enter a unique absolute path prefix for every rule.',
  missingRule: 'Choose a value for every rule.',
  regex: 'Enter one valid regular expression per line.',
  json: 'Enter a valid JSON document.',
} as const;

export type FieldValueIssue = keyof typeof validationMessages | 'minimum' | 'maximum' | 'increment';

function validationMessage(field: UiSchemaField, issue: FieldValueIssue) {
  switch (issue) {
    case 'minimum': return 'Minimum value is ' + field.min + '.';
    case 'maximum': return 'Maximum value is ' + field.max + '.';
    case 'increment': return 'Use increments of ' + field.step + '.';
    default: return validationMessages[issue];
  }
}

export function fieldValueError(field: UiSchemaField, value: unknown) {
  const issue = fieldValueIssue(field, value);
  return issue && validationMessage(field, issue);
}

/** Parse only explicit origins. URL normalization must never erase a path, query or credentials. */
export function httpOrigins(value: string) {
  const origins = new Set<string>();
  for (const raw of value.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!/^https?:\/\/[^/\\@?#\s]+\/?$/i.test(line)) return;
    try {
      const url = new URL(line);
      if (!url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
      origins.add(url.origin);
    } catch { return; }
  }
  return [...origins];
}

export function fieldValueIssue(field: UiSchemaField, value: unknown): FieldValueIssue | undefined {
  if (!isInputField(field)) return;
  if (value === undefined) return field.required || field.fixedRows ? 'required' : undefined;
  if (value === '' && ['text', 'secret', 'number', 'directory-picker', 'file-picker', 'rule-io'].includes(field.kind))
    return field.required ? 'required' : undefined;
  const allowed = (item: string) => field.options?.some(option => option.value === item && !option.disabled);
  switch (field.kind) {
    case 'text': case 'secret':
      if (typeof value !== 'string') return 'text';
      if (field.autocomplete === 'new-password' && field.required && !value.trim()) return 'required';
      if (field.format === 'url') {
        try { new URL(value); } catch { return 'url'; }
      }
      if (field.format === 'http-origins' && !httpOrigins(value)) return 'url';
      break;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'number';
      if (field.min !== undefined && value < field.min) return 'minimum';
      if (field.max !== undefined && value > field.max) return 'maximum';
      if (field.step) {
        const steps = (value - (field.min ?? 0)) / field.step;
        if (Math.abs(steps - Math.round(steps)) > 1e-8) return 'increment';
      }
      break;
    }
    case 'switch': if (typeof value !== 'boolean') return 'boolean'; break;
    case 'select': if (typeof value !== 'string' || !allowed(value)) return 'select'; break;
    case 'multiselect':
      if (!Array.isArray(value) || !value.every(allowed) || new Set(value).size !== value.length) return 'multiselect';
      if (field.required && !value.length) return 'atLeastOne';
      break;
    case 'directory-picker':
      if (typeof value !== 'string' || (field.options?.length && !allowed(value))) return 'listedDirectory';
      break;
    case 'file-picker':
      if (typeof value !== 'string' || (field.options?.length && !allowed(value))) return 'listedFile';
      break;
    case 'key-value-table':
      if (!isStringMap(value) || Object.keys(value).some(key => !key.trim())) return 'missingKey';
      if (field.required && !Object.keys(value).length) return 'emptyTable';
      break;
    case 'record-list': {
      if (!isRecordList(value, field.columns, field.recordKey)) return 'invalidRecords';
      if (field.fixedRows) {
        const key = field.recordKey, original = field.defaultValue;
        if (!key || !isRecordList(original, field.columns, key) || value.length !== original.length) return 'invalidRecords';
        const identities = new Map(original.map(row => [row[key], row]));
        const fixed = field.columns!.filter(column => column.readOnly);
        for (const row of value) {
          const previous = identities.get(row[key]);
          if (!row[key] || !previous || fixed.some(column => previous[column.id] !== row[column.id])) return 'invalidRecords';
        }
      }
      if (field.required && !value.length) return 'emptyTable';
      for (const row of value) for (const column of field.columns!) {
        const cell = row[column.id]!;
        if (column.required && !cell.trim()) return 'required';
        if (column.options && !column.options.some(option => option.value === cell && !option.disabled)) return 'select';
      }
      break;
    }
    case 'path-rules': {
      if (!isPathRuleList(value)) return 'invalidPaths';
      if (field.required && !value.length) return 'emptyRules';
      const prefixes = new Set<string>();
      for (const row of value) {
        const parts = row.path.split('/').filter(Boolean);
        const prefix = parts.join('/');
        if (!row.path.startsWith('/') || row.path.includes('\\') || parts.some(p => p === '.' || p === '..') || prefixes.has(prefix))
          return 'uniquePath';
        if (!row.value || (field.options?.length && !allowed(row.value))) return 'missingRule';
        prefixes.add(prefix);
      }
      break;
    }
    case 'rule-io':
      if (typeof value !== 'string' || !validRuleText(value, field.ruleFormat))
        return field.ruleFormat === 'regex' ? 'regex' : 'json';
      break;
  }
}

export function defaultValuesForSchema(schema?: UiSchemaDocument): Record<string, UiFieldValue> {
  const entries: [string, UiFieldValue][] = [];
  for (const section of schema?.sections ?? []) for (const field of section.fields) {
    if (!isInputField(field)) continue;
    let value = field.defaultValue;
    if (value === undefined) {
      switch (field.kind) {
        case 'switch': value = false; break;
        case 'select': value = field.options?.[0]?.value ?? ''; break;
        case 'multiselect': case 'path-rules': case 'record-list': value = []; break;
        case 'key-value-table': value = {}; break;
        default: value = '';
      }
    }
    if (Array.isArray(value)) value = value.map(item => typeof item === 'object' ? { ...item } : item);
    else if (isStringMap(value)) value = { ...value };
    entries.push([field.id, value as UiFieldValue]);
  }
  return Object.fromEntries(entries);
}

function visibleInputs(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  return schema?.sections.flatMap(section => section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, values) && isUiFieldEnabled(field, values))) ?? [];
}

export function restoreSchemaValues(schema: UiSchemaDocument | undefined, saved: unknown) {
  const values = defaultValuesForSchema(schema);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return values;
  const record = saved as Readonly<Record<string, unknown>>;
  for (const section of schema?.sections ?? []) for (const field of section.fields) {
    if (!isInputField(field) || !Object.prototype.hasOwnProperty.call(record, field.id)) continue;
    const value = record[field.id];
    if (value !== undefined && !fieldValueError({ ...field, required: false }, value)) values[field.id] = value as UiFieldValue;
  }
  return values;
}

export function schemaInputIssue(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  const active = visibleInputs(schema, values);
  for (const field of active) {
    const issue = fieldValueIssue(field, Object.prototype.hasOwnProperty.call(values, field.id) ? values[field.id] : undefined);
    if (issue) return { field, issue };
    if (field.confirmSecret && (!active.some(other => other.id === field.confirmSecret)
        || values[field.id] !== values[field.confirmSecret])) return { field, issue: 'passwordMismatch' as const };
  }
}

export function schemaInputError(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues,
  describe?: (field: UiSchemaField, issue: FieldValueIssue) => string) {
  const failure = schemaInputIssue(schema, values);
  if (!failure) return;
  const { field, issue } = failure;
  return describe ? describe(field, issue) : field.label + ' — ' + validationMessage(field, issue);
}

/** Project the visible inputs only. In particular a hidden credential never follows a changed sign-in method. */
export function pluginInputValues(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues, check = true): SourcePluginFieldValues {
  const error = check && schemaInputError(schema, values);
  if (error) throw new Error(error);
  return Object.fromEntries(visibleInputs(schema, values).filter(field => Object.prototype.hasOwnProperty.call(values, field.id) && values[field.id] !== undefined)
    .map(field => [field.id, values[field.id]]));
}
