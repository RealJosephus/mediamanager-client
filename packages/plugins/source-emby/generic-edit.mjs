// @ts-check
/** @typedef {import('../../plugin-sdk/src/index.ts').UiFieldCondition} UiFieldCondition */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} UiSchemaField */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaOption} UiSchemaOption */
import { fieldValueError, isInputField, isUiFieldEnabled, isUiFieldVisible, matchesUiCondition } from '../../plugin-sdk/src/ui-values.ts';

/** @typedef {(key: string, values?: Record<string, string | number>) => string} Translate */
/** @typedef {Record<string, unknown>} WireObject */
/** @param {unknown} value @returns {value is WireObject} */
export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {WireObject[]} */
export function rows(value, limit = 2048) {
  if (!Array.isArray(value) || value.length > limit || !value.every(record)) throw new Error('response');
  return value;
}

const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const sensitive = /password|passwd|secret|token|credential|api.?key|private.?key|supporter.?key|access.?key|connection.?string|authorization/i;
const credentialUrl = /(?:[?&](?:api[_-]?key|access[_-]?token|x-emby-token|token|password)=|:\/\/[^/\s]+@|\bBearer\s+[\w.-]+)/i;
/** @param {unknown} value */
export function display(value, fallback = '') {
  if (typeof value !== 'string' || value.length > 8192 || credentialUrl.test(value)) return fallback;
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim() || fallback;
}

/** @param {unknown} path */
function segments(path) {
  if (typeof path !== 'string' || path.length > 512) throw new Error('response');
  const keys = path.split('.');
  if (keys.length > 24 || keys.some(k => !/^[a-zA-Z_][\w]*$/.test(k) || reserved.has(k))) throw new Error('response');
  return keys;
}
/** @param {unknown} object @param {string} key @returns {unknown} */
function member(object, key) {
  if (Array.isArray(object)) {
    if (key === 'length') return object.length;
    return /^colitem\d+$/.test(key) ? object[Number(key.slice(7))] : undefined;
  }
  return record(object) && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}
/** @param {WireObject} object @param {string} path */
function lookup(object, path) {
  return segments(path).reduce(member, object);
}

/** @param {WireObject} root */
function collect(root) {
  const editors = /** @type {{ item: WireObject; id: string; parents: string[] }[]} */ ([]);
  const conditions = /** @type {Map<string, WireObject[]>} */ (new Map());
  const postbacks = /** @type {Set<string>} */ (new Set());
  const ids = /** @type {Set<string>} */ (new Set());
  /** @param {WireObject} item @param {string[]} parents */
  function visit(item, parents) {
    segments(item.Id);
    const id = /** @type {string} */ (item.Id);
    if (ids.has(id) || parents.length > 24 || ids.size >= 1024) throw new Error('response');
    ids.add(id);
    editors.push({ item, id, parents });
    for (const rule of rows(item.PropertyConditions ?? [], 512)) {
      segments(rule.AffectedPropertyId);
      segments(rule.TargetPropertyId);
      const affected = /** @type {string} */ (rule.AffectedPropertyId);
      const list = conditions.get(affected) ?? [];
      list.push(rule);
      conditions.set(affected, list);
    }
    for (const action of rows(item.PostbackActions ?? [])) postbacks.add(String(action.TargetEditorId));
    if (item.EditorType === 'Group' || item.EditorType === 'ButtonGroup') {
      for (const child of rows(item.EditorItems)) visit(child, [...parents, id]);
    }
  }
  visit(root, []);
  return { editors, conditions, postbacks };
}

const comparisons = /** @type {const} */ ({ IsEqual: 'equal', IsNotEqual: 'notEqual', IsGreater: 'greater', IsGreaterOrEqual: 'greaterOrEqual',
  IsLess: 'less', IsLessOrEqual: 'lessOrEqual' });

/** @param {WireObject} rule @returns {UiFieldCondition | undefined} */
function condition(rule) {
  const fieldId = String(rule.TargetPropertyId);
  const effect = rule.ConditionType === 'Visible' ? 'visible' : rule.ConditionType === 'Enabled' ? 'enabled' : undefined;
  if (!effect) return;
  if (typeof rule.ValueCondition === 'string' && Object.prototype.hasOwnProperty.call(comparisons, rule.ValueCondition)) {
    const operator = comparisons[/** @type {keyof typeof comparisons} */ (rule.ValueCondition)];
    const value = rule.Value;
    if ((operator === 'equal' || operator === 'notEqual') && (typeof value === 'boolean' || typeof value === 'string' || value === null)
      || typeof value === 'number' && Number.isFinite(value)) return { fieldId, effect, operator, value };
    return;
  }
  if (rule.ValueCondition) return;
  switch (rule.SimpleCondition) {
    case 'IsTrue': case 'IsFalse': return { fieldId, effect, operator: 'equal', value: rule.SimpleCondition === 'IsTrue' };
    case 'IsNull': return { fieldId, effect, operator: 'isNull' };
    case 'IsNotNullOrEmpty': return { fieldId, effect, operator: 'hasValue' };
  }
}

/** @param {WireObject} item @param {WireObject} object @param {Translate} tr @returns {UiSchemaOption[]} */
function choices(item, object, tr) {
  const dynamic = typeof item.ItemsSourceId === 'string' ? lookup(object, item.ItemsSourceId) : undefined;
  const source = dynamic ?? item.SelectOptions ?? [];
  const filter = typeof item.StaticItemsSourceId === 'string' ? lookup(object, item.StaticItemsSourceId) : undefined;
  const result = /** @type {UiSchemaOption[]} */ ([]);
  for (const row of rows(source)) {
    if (typeof row.Value !== 'string' || row.Value.length > 2048 || credentialUrl.test(row.Value)) continue;
    if (row.Value && filter !== undefined && (!Array.isArray(filter) || !filter.includes(row.Value))) continue;
    if (!row.Value && (item.EditorType !== 'SelectSingle' || item.AllowEmpty !== true)) continue;
    const option = { value: row.Value, label: display(row.Name, row.Value || display(item.EmptyItemTitle, tr('Default'))),
      ...(row.IsEnabled === false ? { disabled: true } : {}) };
    const previous = result.find(o => o.value === option.value);
    if (!previous) result.push(option);
    // Older NVENC editors repeat identical deprecated rate-control choices.
    else if (previous.label !== option.label || previous.disabled !== option.disabled) return [];
  }
  return result;
}

/** @param {WireObject} item @param {UiSchemaField} field @param {WireObject} object @param {Translate} tr @returns {UiSchemaField | undefined} */
function input(item, field, object, tr) {
  const required = item.AllowEmpty === false;
  switch (item.EditorType) {
    case 'Boolean': return { ...field, kind: 'switch' };
    case 'Text': return { ...field, kind: 'text', multiline: item.MultiLine === true, required };
    case 'FolderPath': return { ...field, kind: 'directory-picker', required };
    case 'FilePath': return { ...field, kind: 'file-picker', required };
    case 'Numeric': {
      const { MinValue: min, MaxValue: max, DecimalPlaces: places } = item;
      if (min != null && typeof min !== 'number' || max != null && typeof max !== 'number' ||
        places != null && (typeof places !== 'number' || !Number.isInteger(places) || places < 0 || places > 15)) return;
      return { ...field, kind: 'number', required, min: min ?? undefined, max: max ?? undefined,
        step: typeof places === 'number' ? 10 ** -places : undefined };
    }
    case 'SelectSingle': case 'SelectMultiple': case 'RadioGroup': {
      const options = choices(item, object, tr);
      if (!options.length || item.EditorType === 'SelectMultiple' && options.some(o => o.value.includes(','))) return;
      return { ...field, kind: item.EditorType === 'SelectMultiple' ? 'multiselect' : 'select', required, options };
    }
  }
}

/** @param {UiSchemaField} field @param {unknown} value @returns {unknown} */
function formValue(field, value) {
  if (field.kind === 'multiselect') return typeof value === 'string' ? value.split(',').filter(Boolean) : value ?? [];
  return value ?? (field.kind === 'switch' ? false : '');
}

/** @typedef {{
 *   object: WireObject,
 *   fields: UiSchemaField[],
 *   values: WireObject,
 *   editable: Set<string>,
 *   commands: Map<string, { id: string; itemId: string | null }>
 * }} EditForm */

/** @param {WireObject} item @param {unknown} raw @param {Translate} tr @returns {string} */
function notice(item, raw, tr) {
  if (record(raw)) {
    switch (item.EditorType) {
      case 'CaptionItem': return display(raw.Caption);
      case 'LabelItem': return display(raw.Text);
      case 'StatusItem': return display(raw.StatusText, display(raw.Status));
      case 'ProgressItem': return display(raw.ProgressText);
      case 'ButtonItem': return tr('This server command is unavailable here.');
    }
  }
  if (item.EditorType === 'ItemList' && Array.isArray(raw)) return tr('Items: {count}', { count: raw.length });
  return tr('This server control is unavailable here.');
}

/** @param {WireObject} container @returns {boolean} */
export function needsPremiere(container) {
  /** @param {unknown} node @param {number} depth @returns {boolean} */
  function marked(node, depth) {
    if (!record(node)) return false;
    if (depth > 24) throw new Error('response');
    return node.FeatureRequiresPremiere === true || Array.isArray(node.EditorItems) && node.EditorItems.some(child => marked(child, depth + 1));
  }
  return marked(container.EditorRoot, 0) || record(container.Object) && container.Object.FeatureRequiresPremiere === true;
}

// The original object never crosses the provider boundary. Render only declared controls;
// full-object saves must retain unknown siblings, missing optional properties and wire types.
/** @param {WireObject} container @param {boolean} canSave @param {boolean} premiere @param {boolean} allowCommands @param {Translate} [tr] @returns {EditForm} */
export function translateEditor(container, canSave, premiere, allowCommands, tr = (key, values) => key.replace('{count}', String(values?.count))) {
  if (!record(container.Object) || !record(container.EditorRoot) || container.EditorRoot.EditorType !== 'Group') throw new Error('response');
  const object = container.Object;
  const { editors, conditions, postbacks } = collect(container.EditorRoot);
  const dynamic = /** @type {Set<string>} */ (new Set());
  const locked = /** @type {Set<string>} */ (new Set());
  const hidden = /** @type {Set<string>} */ (new Set());
  const fields = /** @type {UiSchemaField[]} */ ([]), values = /** @type {WireObject} */ ({}), editable = /** @type {Set<string>} */ (new Set());
  const commands = /** @type {EditForm['commands']} */ (new Map());
  const candidates = editors.map(({ item, id, parents }) => {
    const raw = lookup(object, id);
    const protectedValue = item.IsPassword === true || sensitive.test(id) || (typeof raw === 'string' && credentialUrl.test(raw));
    const label = display(item.DisplayName, id);
    const description = [item.IsAdvanced ? tr('Advanced setting.') : '', display(item.Description)].filter(Boolean).join(' ');
    const base = /** @type {UiSchemaField} */ ({ id, kind: 'status-card', label, ...(description ? { description } : {}) });
    const field = protectedValue ? { ...base, kind: /** @type {const} */ ('secret') } : input(item, base, object, tr);
    const premium = item.FeatureRequiresPremiere === true || (record(raw) && raw.FeatureRequiresPremiere === true)
      || item === container.EditorRoot && object.FeatureRequiresPremiere === true;
    if (protectedValue || item.IsReadOnly === true || item.IsEnabled === false || premium && !premiere ||
      postbacks.has(id) || /(?:^|\.)colitem\d+(?:\.|$)/.test(id)) locked.add(id);
    if (item.IsVisible === false || (record(raw) && raw.IsVisible === false)) hidden.add(id);
    if (field && !protectedValue && (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string') &&
      field.kind !== 'multiselect') dynamic.add(id);
    return { item, id, parents, raw, base, field, protectedValue };
  });
  // Missing or masked credentials have no documented full-object round trip. Unsafe integers
  // would also change merely by decoding and encoding the body as a JS number.
  /** @param {unknown} value @param {number} depth @returns {boolean} */
  function lossless(value, depth) {
    if (depth > 64) return false;
    if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
    if (Array.isArray(value)) return value.every(v => lossless(v, depth + 1));
    return !record(value) || Object.entries(value).every(([k, v]) =>
      !(sensitive.test(k) && typeof v === 'string' && /^[*•]+$/.test(v)) && lossless(v, depth + 1));
  }
  const roundTrip = lossless(object, 0) && !candidates.some(c => c.protectedValue &&
    (c.raw == null || typeof c.raw === 'string' && /^[*•]+$/.test(c.raw)));
  for (const { item, id, parents, raw, base, field, protectedValue } of candidates) {
    const lineage = [...parents, id];
    if (lineage.some(k => hidden.has(k)) || item.EditorType === 'SpacerItem' || item.EditorType === 'ButtonGroup') continue;
    let enabled = !lineage.some(k => locked.has(k)) && roundTrip;
    let visible = true;
    const rules = /** @type {UiFieldCondition[]} */ ([]);
    for (const key of lineage) for (const wire of conditions.get(key) ?? []) {
      const rule = condition(wire);
      if (!rule) { visible = false; continue; }
      if (dynamic.has(rule.fieldId)) rules.push(rule);
      else if (!matchesUiCondition(rule, lookup(object, rule.fieldId))) {
        if (rule.effect === 'visible') visible = false;
        else enabled = false;
      }
    }
    if (!visible) continue;
    if (rules.length > 128) throw new Error('response');
    const result = field ?? base;
    if (rules.length) result.conditions = rules;
    if (field) {
      if (!protectedValue) {
        const value = formValue(field, raw);
        // Unknown/changed representations belong to the server. Never project a raw object.
        if (typeof value === 'object' && !(field.kind === 'multiselect' && Array.isArray(value) && value.every(v => typeof v === 'string'))) {
          fields.push({ ...base, conditions: result.conditions }); values[id] = tr('Unsupported value.'); continue;
        }
        values[id] = value;
        if (record(container.DefaultObject)) {
          const def = lookup(container.DefaultObject, id);
          if (def != null && typeof def !== 'object' && !(typeof def === 'string' && credentialUrl.test(def))) {
            const proposed = formValue(field, def);
            if (!fieldValueError(field, proposed)) field.defaultValue = proposed;
          }
        }
        const keys = segments(id);
        const parent = keys.slice(0, -1).reduce(member, object);
        if (enabled && canSave && record(parent)) editable.add(id);
      }
    } else if (item.EditorType === 'Group') {
      if (item === container.EditorRoot || !display(item.DisplayName)) continue;
      values[id] = display(item.Description);
    } else if (item.EditorType === 'ButtonItem' && record(raw) && raw.Data1 === 'Settings' &&
      raw.CommandId === raw.Data1 && raw.IsEnabled === true && raw.IsVisible === true && raw.Data2 == null &&
      allowCommands && enabled) {
      result.kind = 'danger-action';
      result.label = display(raw.Caption, base.label);
      result.confirmMessage = display(raw.ConfirmationPrompt, tr('Open these server settings?'));
      commands.set(id, { id: 'Settings', itemId: null });
    } else values[id] = notice(item, raw, tr);
    fields.push(result);
  }
  // Conditions may reference a control from a statically hidden group. Fold its server
  // value locally instead of exposing that group's data just to drive another control.
  for (const field of fields) if (field.conditions) {
    field.conditions = field.conditions.filter(rule => Object.prototype.hasOwnProperty.call(values, rule.fieldId) ||
      !matchesUiCondition(rule, lookup(object, rule.fieldId)));
    if (field.conditions.some(rule => !Object.prototype.hasOwnProperty.call(values, rule.fieldId) && rule.effect === 'visible')) hidden.add(field.id);
    if (field.conditions.some(rule => !Object.prototype.hasOwnProperty.call(values, rule.fieldId) && rule.effect === 'enabled')) {
      editable.delete(field.id); commands.delete(field.id);
    }
  }
  for (const id of hidden) { delete values[id]; editable.delete(id); commands.delete(id); }
  return { object, fields: fields.filter(f => !hidden.has(f.id)), values, editable, commands };
}

/** @param {EditForm} original @param {EditForm} latest @param {Readonly<WireObject>} changes */
export function applyEdits(original, latest, changes) {
  const draft = { ...latest.values, ...changes }, before = { ...original.values, ...changes };
  for (const [id, value] of Object.entries(changes)) {
    const field = latest.fields.find(f => f.id === id), prior = original.fields.find(f => f.id === id);
    if (!field || !prior || !latest.editable.has(id) || !original.editable.has(id) ||
      !isUiFieldVisible(prior, before) || !isUiFieldEnabled(prior, before) ||
      !isUiFieldVisible(field, draft) || !isUiFieldEnabled(field, draft)) throw new Error('forbidden');
    if (field.kind !== prior.kind || JSON.stringify(lookup(original.object, id)) !== JSON.stringify(lookup(latest.object, id))) {
      throw new Error('configuration-changed');
    }
    if (value === undefined || fieldValueError(field, value) || fieldValueError(prior, value)) throw new Error('invalid-setting');
    const keys = segments(id), key = /** @type {string} */ (keys.pop());
    const parent = keys.reduce(member, latest.object);
    if (!record(parent) || !isInputField(field)) throw new Error('configuration-changed');
    parent[key] = field.kind === 'multiselect' ? (/** @type {string[]} */ (value)).join(',') : field.kind === 'number' && value === '' ? null : value;
  }
}
