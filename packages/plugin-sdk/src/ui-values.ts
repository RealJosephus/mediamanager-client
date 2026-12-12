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
    case 'key-value-table': case 'path-rules': case 'directory-picker': case 'rule-io': return true;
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

export function validRuleText(text: string, format: UiSchemaField['ruleFormat']) {
  try {
    if (format === 'regex') {
      for (const line of text.split(/\r?\n/)) if (line.trim()) new RegExp(line);
    } else JSON.parse(text);
    return true;
  } catch { return false; }
}

export function fieldValueError(field: UiSchemaField, value: unknown): string | undefined {
  if (!isInputField(field)) return;
  if (value === undefined) return field.required ? 'A value is required.' : undefined;
  if (value === '' && ['text', 'secret', 'number', 'directory-picker', 'rule-io'].includes(field.kind))
    return field.required ? 'A value is required.' : undefined;
  const allowed = (item: string) => field.options?.some(option => option.value === item && !option.disabled);
  switch (field.kind) {
    case 'text': case 'secret':
      if (typeof value !== 'string') return 'Enter text.';
      if (field.format === 'url') {
        try { new URL(value); } catch { return 'Enter a valid URL.'; }
      }
      break;
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a finite number.';
      if (field.min !== undefined && value < field.min) return 'Minimum value is ' + field.min + '.';
      if (field.max !== undefined && value > field.max) return 'Maximum value is ' + field.max + '.';
      if (field.step) {
        const steps = (value - (field.min ?? 0)) / field.step;
        if (Math.abs(steps - Math.round(steps)) > 1e-8) return 'Use increments of ' + field.step + '.';
      }
      break;
    }
    case 'switch': if (typeof value !== 'boolean') return 'Choose on or off.'; break;
    case 'select': if (typeof value !== 'string' || !allowed(value)) return 'Choose a listed option.'; break;
    case 'multiselect':
      if (!Array.isArray(value) || !value.every(allowed) || new Set(value).size !== value.length) return 'Choose listed options.';
      if (field.required && !value.length) return 'Choose at least one option.';
      break;
    case 'directory-picker':
      if (typeof value !== 'string' || (field.options?.length && !allowed(value))) return 'Choose a listed directory.';
      break;
    case 'key-value-table':
      if (!isStringMap(value) || Object.keys(value).some(key => !key.trim())) return 'Enter a key for every entry.';
      if (field.required && !Object.keys(value).length) return 'Add at least one entry.';
      break;
    case 'path-rules': {
      if (!isPathRuleList(value)) return 'Invalid path rules.';
      if (field.required && !value.length) return 'Add at least one rule.';
      const prefixes = new Set<string>();
      for (const row of value) {
        const parts = row.path.split('/').filter(Boolean);
        const prefix = parts.join('/');
        if (!row.path.startsWith('/') || row.path.includes('\\') || parts.some(p => p === '.' || p === '..') || prefixes.has(prefix))
          return 'Enter a unique absolute path prefix for every rule.';
        if (!row.value || (field.options?.length && !allowed(row.value))) return 'Choose a value for every rule.';
        prefixes.add(prefix);
      }
      break;
    }
    case 'rule-io':
      if (typeof value !== 'string' || !validRuleText(value, field.ruleFormat))
        return field.ruleFormat === 'regex' ? 'Enter one valid regular expression per line.' : 'Enter a valid JSON document.';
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
        case 'multiselect': case 'path-rules': value = []; break;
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
    let value = record[field.id];
    // Older option forms persisted multi-choice IDs as CSV and table drafts as text.
    if (typeof value === 'string') {
      if (field.kind === 'multiselect') value = field.options?.some(option => option.value === value) ? [value] : value.split(',').filter(Boolean);
      else if (field.kind === 'key-value-table' || field.kind === 'path-rules') {
        try { value = JSON.parse(value); } catch { continue; }
      }
    }
    if (value !== undefined && !fieldValueError({ ...field, required: false }, value)) values[field.id] = value as UiFieldValue;
  }
  return values;
}

export function schemaInputError(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues) {
  for (const field of visibleInputs(schema, values)) {
    const error = fieldValueError(field, Object.prototype.hasOwnProperty.call(values, field.id) ? values[field.id] : undefined);
    if (error) return field.label + ' — ' + error;
  }
}

/** Project the visible inputs only. In particular a hidden credential never follows a changed sign-in method. */
export function pluginInputValues(schema: UiSchemaDocument | undefined, values: SourcePluginFieldValues, check = true): SourcePluginFieldValues {
  const error = check && schemaInputError(schema, values);
  if (error) throw new Error(error);
  return Object.fromEntries(visibleInputs(schema, values).filter(field => Object.prototype.hasOwnProperty.call(values, field.id) && values[field.id] !== undefined)
    .map(field => [field.id, values[field.id]]));
}
